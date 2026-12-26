"""Request-scoped evidence retrieval over a question's recorded source versions."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

import anyio
from anyio.lowlevel import RunVar

from core.persistence.errors import ConflictingWriteError
from core.persistence.models import ChunkPassage
from core.persistence.store import PersistenceStore
from core.questions.conversations import (
    ConversationStore,
    QuestionNotRetrievable,
    ReadyQuestionPdf,
)
from core.search.query import SearchFailure
from core.search.representation import EncodedQuery, selected, settings_for
from core.search.storage import SearchHit, SearchStorage
from core.search.supervisor import openblas_options

POLICY_VERSION = 1
DEFAULT_METHOD_LIMIT = 50
DEFAULT_RRF_K = 60
DEFAULT_RESULT_LIMIT = 10
_RRF_WEIGHT = 0.5
_retrieval_limiter = RunVar[anyio.CapacityLimiter | None](
    "question_retrieval_limiter", default=None
)
_retrieval_slots = RunVar[threading.BoundedSemaphore | None](
    "question_retrieval_slots", default=None
)
_retrieval_waiters = RunVar[threading.BoundedSemaphore | None](
    "question_retrieval_waiters", default=None
)
_validation_slots = RunVar[threading.BoundedSemaphore | None](
    "question_validation_slots", default=None
)
_validation_waiters = RunVar[threading.BoundedSemaphore | None](
    "question_validation_waiters", default=None
)


class _RetrievalStopped(Exception):
    pass


async def _run_retrieval[Result](
    operation: Callable[[], Result], *, should_stop: Callable[[], bool] = lambda: False
) -> Result:
    """Use a small limiter separate from ordinary thread-pool work."""
    slots = _retrieval_slots.get()
    if slots is None:
        slots = threading.BoundedSemaphore(2)
        _retrieval_slots.set(slots)
    limiter = _retrieval_limiter.get()
    if limiter is None:
        limiter = anyio.CapacityLimiter(2)
        _retrieval_limiter.set(limiter)
    waiters = _retrieval_waiters.get()
    if waiters is None:
        waiters = threading.BoundedSemaphore(4)
        _retrieval_waiters.set(waiters)

    def run_limited() -> Result:
        # Hold the slot in the worker itself. Cancelling the async task must not
        # release capacity while the abandoned search is still running. Bound the
        # workers waiting for a slot so repeated Stop/retry cannot accumulate them.
        if not waiters.acquire(blocking=False):
            raise SearchFailure(
                "search_busy", "Too many retrieval searches are queued. Please retry.", 503
            )
        waiting = True
        try:
            with slots:
                waiters.release()
                waiting = False
                if should_stop():
                    raise _RetrievalStopped
                return operation()
        finally:
            if waiting:
                waiters.release()

    return await anyio.to_thread.run_sync(run_limited, limiter=limiter, abandon_on_cancel=True)


async def _run_validation[Result](operation: Callable[[], Result]) -> Result:
    """Run a read-only validation off the event loop under a bounded gate."""
    slots = _validation_slots.get()
    if slots is None:
        slots = threading.BoundedSemaphore(2)
        _validation_slots.set(slots)
    waiters = _validation_waiters.get()
    if waiters is None:
        waiters = threading.BoundedSemaphore(4)
        _validation_waiters.set(waiters)

    def run_limited() -> Result:
        if not waiters.acquire(blocking=False):
            raise SearchFailure(
                "search_busy", "Too many validation reads are queued. Please retry.", 503
            )
        waiting = True
        try:
            with slots:
                waiters.release()
                waiting = False
                return operation()
        finally:
            if waiting:
                waiters.release()

    return await anyio.to_thread.run_sync(run_limited, abandon_on_cancel=True)


@dataclass(frozen=True, slots=True)
class RetrievalRepresentation:
    representation: str
    search_unicode_version: str | None
    search_rule_sha256: str | None


@dataclass(frozen=True, slots=True)
class RetrievalSettings:
    policy_version: int
    keyword_limit: int
    meaning_limit: int
    rrf_k: int
    keyword_weight: float
    meaning_weight: float
    result_limit: int
    representations: tuple[RetrievalRepresentation, ...]
    manifest_id: str
    source_ids: tuple[str, ...]
    source_version_ids: tuple[str, ...]
    index_version_ids: tuple[str, ...]

    def payload(self) -> dict[str, Any]:
        return {
            "policy_version": self.policy_version,
            "keyword_limit": self.keyword_limit,
            "meaning_limit": self.meaning_limit,
            "rrf_k": self.rrf_k,
            "keyword_weight": self.keyword_weight,
            "meaning_weight": self.meaning_weight,
            "result_limit": self.result_limit,
            "representations": [
                {
                    "representation": item.representation,
                    "search_unicode_version": item.search_unicode_version,
                    "search_rule_sha256": item.search_rule_sha256,
                }
                for item in self.representations
            ],
            "manifest_id": self.manifest_id,
            "source_ids": list(self.source_ids),
            "source_version_ids": list(self.source_version_ids),
            "index_version_ids": list(self.index_version_ids),
        }

    def to_json(self) -> str:
        return json.dumps(self.payload(), sort_keys=True, separators=(",", ":"))


@dataclass(frozen=True, slots=True)
class RetrievalCandidate:
    source_id: str
    source_version_id: str
    index_version_id: str
    chunk_id: str
    manifest_id: str
    text: str
    mappings: tuple[ChunkPassage, ...]
    keyword_rank: int | None
    meaning_rank: int | None
    score: float


@dataclass(frozen=True, slots=True)
class RetrievalResult:
    settings: RetrievalSettings
    candidates: tuple[RetrievalCandidate, ...]


@dataclass(frozen=True, slots=True)
class GenerationGroup:
    manifest_id: str
    representation: str
    settings: dict[str, Any]
    index_ids: tuple[str, ...]


class QueryBackend(Protocol):
    store: PersistenceStore

    def encode_query_for_generation(
        self,
        *,
        manifest_id: str,
        representation: str,
        query: str,
        settings: dict[str, Any],
        should_stop: Callable[[], bool] = lambda: False,
        timeout_seconds: float = 120,
    ) -> EncodedQuery: ...


class QuestionRetrieval:
    """Retrieve candidates without consulting the notebook's current selection."""

    def __init__(
        self,
        questions: ConversationStore,
        queries: QueryBackend,
        *,
        storage: SearchStorage | None = None,
    ) -> None:
        self.questions = questions
        self.queries = queries
        self.storage = storage or SearchStorage(queries.store)

    async def retrieve(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
        query: str,
    ) -> RetrievalResult:
        """Return fused candidates for one running attempt, or no result if invalidated."""
        if not query.strip() or len(query) > 8192:
            raise ValueError("invalid_search_query")
        attempt, selection = await _run_validation(
            lambda: self.questions.load_retrieval_selection(
                notebook_id,
                conversation_id,
                attempt_id,
                owner_instance_id=owner_instance_id,
            )
        )
        manifest_id, groups = await _run_validation(lambda: self._generation_metadata(selection))
        stop_event = threading.Event()
        try:
            keyword_hits, meaning_hits = await self._search_both(
                notebook_id=notebook_id,
                attempt_id=attempt.id,
                owner_instance_id=owner_instance_id,
                groups=groups,
                query=query,
                stop_event=stop_event,
            )
        except BaseException:
            stop_event.set()
            raise
        candidates = fuse_question_hits(keyword_hits, meaning_hits)
        current, current_selection = await _run_validation(
            lambda: self.questions.load_retrieval_selection(
                notebook_id,
                conversation_id,
                attempt_id,
                owner_instance_id=owner_instance_id,
            )
        )
        same_selection = _selection_identity(current_selection) == _selection_identity(selection)
        if current.id != attempt.id or not same_selection:
            raise ConflictingWriteError("The question selection changed during retrieval.")
        return RetrievalResult(
            settings=self._settings(
                selection,
                manifest_id=manifest_id,
                groups=groups,
            ),
            candidates=candidates,
        )

    def _generation_metadata(
        self, selection: tuple[ReadyQuestionPdf, ...]
    ) -> tuple[str, tuple[GenerationGroup, ...]]:
        if not selection:
            raise QuestionNotRetrievable("no_sources")
        manifests = {pdf.manifest_id for pdf in selection}
        if len(manifests) != 1:
            raise QuestionNotRetrievable("mixed_search_generation")
        index_ids = tuple(index_id for pdf in selection for index_id in pdf.index_version_ids)
        unique_ids = tuple(dict.fromkeys(index_ids))
        with self.queries.store._transaction(write=False) as connection:
            rows = connection.execute(
                """SELECT index_version_id,manifest_id,settings_json
                   FROM search_generations
                   WHERE index_version_id IN (SELECT value FROM json_each(?))
                   ORDER BY index_version_id""",
                (json.dumps(list(unique_ids)),),
            ).fetchall()
        if len(rows) != len(unique_ids):
            raise QuestionNotRetrievable("saved_index_unavailable")
        manifest_id = next(iter(manifests))
        grouped: dict[
            tuple[str, bool, bool, int | None],
            tuple[dict[str, Any], list[str]],
        ] = {}
        for row in rows:
            if row["manifest_id"] != manifest_id:
                raise QuestionNotRetrievable("mixed_search_generation")
            try:
                parsed = json.loads(row["settings_json"])
                if not isinstance(parsed, dict):
                    raise ValueError("search settings must be an object")
                representation = selected(parsed)
                runtime = (
                    bool(parsed.get("cpu_memory_arena", False)),
                    parsed.get("idle_worker_policy") == "stop-spinning-after-run-v1",
                    openblas_options(parsed).get("openblas_threads"),
                )
            except (TypeError, ValueError):
                raise QuestionNotRetrievable("unsupported_search_settings") from None
            settings, group_indexes = grouped.setdefault((representation, *runtime), (parsed, []))
            group_indexes.append(row["index_version_id"])
        groups = tuple(
            GenerationGroup(manifest_id, key[0], settings, tuple(group_indexes))
            for key, (settings, group_indexes) in sorted(
                grouped.items(),
                key=lambda item: (
                    item[0][0],
                    item[0][1],
                    item[0][2],
                    -1 if item[0][3] is None else item[0][3],
                ),
            )
        )
        return manifest_id, groups

    async def _search_both(
        self,
        *,
        notebook_id: str,
        attempt_id: str,
        owner_instance_id: str,
        groups: tuple[GenerationGroup, ...],
        query: str,
        stop_event: threading.Event,
    ) -> tuple[tuple[SearchHit, ...], tuple[SearchHit, ...]]:
        keyword_hits: list[SearchHit] = []
        meaning_hits: list[SearchHit] = []
        failures: dict[str, Exception] = {}

        async def run_keyword(group: GenerationGroup) -> None:
            try:
                hits = await _run_retrieval(
                    lambda: self.storage.search_frozen_question(
                        notebook_id,
                        attempt_id,
                        owner_instance_id,
                        group.index_ids,
                        query=query,
                        representation=group.representation,
                        limit=DEFAULT_METHOD_LIMIT,
                    ),
                    should_stop=stop_event.is_set,
                )
                keyword_hits.extend(hits)
            except Exception as error:
                failures.setdefault("words", error)
                raise

        async def run_meaning(group: GenerationGroup) -> None:
            def search() -> tuple[SearchHit, ...]:
                encoded = self.queries.encode_query_for_generation(
                    manifest_id=group.manifest_id,
                    representation=group.representation,
                    query=query,
                    settings=group.settings,
                    should_stop=stop_event.is_set,
                )
                return self.storage.search_frozen_question(
                    notebook_id,
                    attempt_id,
                    owner_instance_id,
                    group.index_ids,
                    query=encoded,
                    limit=DEFAULT_METHOD_LIMIT,
                )

            try:
                hits = await _run_retrieval(search, should_stop=stop_event.is_set)
                meaning_hits.extend(hits)
            except Exception as error:
                failures.setdefault("meaning", error)
                raise

        async def run_meanings() -> None:
            # The saved-generation encoder shares one meaning slot. Sequential
            # groups keep a question from rejecting its own second group.
            for generation in groups:
                await run_meaning(generation)

        try:
            async with anyio.create_task_group() as group:
                group.start_soon(run_meanings)
                for generation in groups:
                    group.start_soon(run_keyword, generation)
        except ExceptionGroup:
            for name in ("words", "meaning"):
                if name in failures:
                    raise failures[name] from None
            raise
        return (
            _order_hits(keyword_hits)[:DEFAULT_METHOD_LIMIT],
            _order_hits(meaning_hits)[:DEFAULT_METHOD_LIMIT],
        )

    def _settings(
        self,
        selection: tuple[ReadyQuestionPdf, ...],
        *,
        manifest_id: str,
        groups: tuple[GenerationGroup, ...],
    ) -> RetrievalSettings:
        representations = tuple(
            RetrievalRepresentation(
                representation=name,
                search_unicode_version=settings_for(name).get("search_unicode_version"),
                search_rule_sha256=settings_for(name).get("search_rule_sha256"),
            )
            for name in sorted({group.representation for group in groups})
        )
        return RetrievalSettings(
            policy_version=POLICY_VERSION,
            keyword_limit=DEFAULT_METHOD_LIMIT,
            meaning_limit=DEFAULT_METHOD_LIMIT,
            rrf_k=DEFAULT_RRF_K,
            keyword_weight=_RRF_WEIGHT,
            meaning_weight=_RRF_WEIGHT,
            result_limit=DEFAULT_RESULT_LIMIT,
            representations=representations,
            manifest_id=manifest_id,
            source_ids=tuple(pdf.source_id for pdf in selection),
            source_version_ids=tuple(pdf.source_version_id for pdf in selection),
            index_version_ids=tuple(
                index_id for pdf in selection for index_id in pdf.index_version_ids
            ),
        )


def _order_hits(hits: list[SearchHit]) -> tuple[SearchHit, ...]:
    return tuple(
        sorted(
            hits,
            key=lambda hit: (
                hit.score,
                hit.index_version_id,
                hit.source_version_id,
                hit.chunk_id,
            ),
        )
    )


def fuse_question_hits(
    keyword_hits: tuple[SearchHit, ...],
    meaning_hits: tuple[SearchHit, ...],
    *,
    rrf_k: int = DEFAULT_RRF_K,
    result_limit: int = DEFAULT_RESULT_LIMIT,
) -> tuple[RetrievalCandidate, ...]:
    """Fuse two ranked lists with the fixed equal-weight RRF policy."""
    keyword_hits = keyword_hits[:DEFAULT_METHOD_LIMIT]
    meaning_hits = meaning_hits[:DEFAULT_METHOD_LIMIT]
    keyword_ranks = _ranked_hits(keyword_hits)
    meaning_ranks = _ranked_hits(meaning_hits)
    fused: dict[tuple[str, str], tuple[SearchHit, int | None, int | None, float]] = {}
    for key in set(keyword_ranks) | set(meaning_ranks):
        keyword = keyword_ranks.get(key)
        meaning = meaning_ranks.get(key)
        keyword_rank = None if keyword is None else keyword[1]
        meaning_rank = None if meaning is None else meaning[1]
        if keyword is not None and meaning is not None:
            if (
                keyword[0].index_version_id != meaning[0].index_version_id
                or keyword[0].manifest_id != meaning[0].manifest_id
                or keyword[0].text != meaning[0].text
                or keyword[0].mappings != meaning[0].mappings
            ):
                raise ConflictingWriteError("Retrieval methods disagree about one evidence chunk.")
        if keyword is not None:
            hit = keyword[0]
        elif meaning is not None:
            hit = meaning[0]
        else:
            raise AssertionError("ranked hit is missing from both retrieval methods")
        score = 0.0
        if keyword_rank is not None:
            score += _RRF_WEIGHT / (rrf_k + keyword_rank)
        if meaning_rank is not None:
            score += _RRF_WEIGHT / (rrf_k + meaning_rank)
        fused[key] = (hit, keyword_rank, meaning_rank, score)

    ordered = sorted(
        fused.items(),
        key=lambda item: (
            -item[1][3],
            min(rank for rank in (item[1][1], item[1][2]) if rank is not None),
            item[1][1] if item[1][1] is not None else 10**9,
            item[1][2] if item[1][2] is not None else 10**9,
            item[0][0],
            item[0][1],
        ),
    )
    return tuple(
        RetrievalCandidate(
            source_id=hit.source_id,
            source_version_id=hit.source_version_id,
            index_version_id=hit.index_version_id,
            chunk_id=hit.chunk_id,
            manifest_id=hit.manifest_id,
            text=hit.text,
            mappings=hit.mappings,
            keyword_rank=keyword_rank,
            meaning_rank=meaning_rank,
            score=score,
        )
        for _, (hit, keyword_rank, meaning_rank, score) in ordered[:result_limit]
    )


def _ranked_hits(hits: tuple[SearchHit, ...]) -> dict[tuple[str, str], tuple[SearchHit, int]]:
    ranked: dict[tuple[str, str], tuple[SearchHit, int]] = {}
    for rank, hit in enumerate(hits, start=1):
        key = (hit.source_version_id, hit.chunk_id)
        previous = ranked.get(key)
        if previous is not None:
            if (
                previous[0].index_version_id != hit.index_version_id
                or previous[0].manifest_id != hit.manifest_id
                or previous[0].text != hit.text
                or previous[0].mappings != hit.mappings
            ):
                raise ConflictingWriteError("One retrieval method returned conflicting evidence.")
            continue
        ranked[key] = (hit, rank)
    return ranked


def _selection_identity(
    selection: tuple[ReadyQuestionPdf, ...],
) -> tuple[tuple[str, str, str, str, str, tuple[str, ...]], ...]:
    return tuple(
        (
            pdf.source_id,
            pdf.source_version_id,
            pdf.import_id,
            pdf.extraction_version_id,
            pdf.manifest_id,
            pdf.index_version_ids,
        )
        for pdf in selection
    )
