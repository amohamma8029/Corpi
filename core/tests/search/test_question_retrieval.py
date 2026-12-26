"""Request-scoped question retrieval over recorded search generations."""

import asyncio
import json
import threading
import time
from dataclasses import dataclass, field, replace
from typing import Any, cast

import anyio
import pytest
from pdf_fixtures import native_text_pdf
from test_import_expiry import VECTOR, publish_import
from test_question_conversations import new_conversation_with_selection
from test_replacement_safety import original as original
from test_replacement_safety import upload
from test_storage import seed

from core.jobs.runner import JobRunner
from core.jobs.steps import build_pdf_extract_steps
from core.persistence.database import Database, DatabaseConfig
from core.persistence.errors import ConflictingWriteError
from core.persistence.models import new_id, utc_timestamp
from core.persistence.store import PersistenceStore
from core.questions.conversations import ConversationStore, QuestionNotRetrievable
from core.questions.retrieval import (
    GenerationGroup,
    QuestionRetrieval,
    RetrievalRepresentation,
    RetrievalResult,
    RetrievalSettings,
    _retrieval_limiter,
    _retrieval_slots,
    _retrieval_waiters,
    _run_retrieval,
    _validation_slots,
    _validation_waiters,
    fuse_question_hits,
)
from core.questions.selection import ReadyQuestionPdf, SelectedPdf
from core.search.profiles import profiles
from core.search.query import QueryService, SearchFailure
from core.search.representation import ARABIC, CANONICAL, EncodedQuery, settings_for
from core.search.runtime import vector_bytes
from core.search.storage import SearchHit
from core.search.supervisor import EmbeddingFailure


@pytest.fixture
def store(tmp_path):
    database = Database(DatabaseConfig(tmp_path / "retrieval-library"))
    database.initialize()
    return PersistenceStore(database)


@dataclass
class FakeQueries:
    store: PersistenceStore
    calls: list[tuple[str, str, str, dict[str, Any]]] = field(default_factory=list)

    def encode_query_for_generation(
        self,
        *,
        manifest_id: str,
        representation: str,
        query: str,
        settings: dict[str, Any],
        should_stop=lambda: False,
        timeout_seconds: float = 120,
    ) -> EncodedQuery:
        self.calls.append((manifest_id, representation, query, settings))
        return EncodedQuery(
            VECTOR,
            manifest_id,
            representation,
            settings_for(representation).get("search_rule_sha256"),
        )


def start_question(store, original):
    notebook, _, pdf = original
    questions = ConversationStore(store)
    conversation, selected = new_conversation_with_selection(
        questions, notebook, pdf.item, "Retrieval conversation"
    )
    owner = f"core-{new_id()}"
    attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="What does the rainfall evidence say?",
        picker_revision=conversation.picker_revision,
        selected=(selected,),
    ).attempt
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    saved = questions.load_attempt(notebook, conversation.id, attempt.id)[1][0]
    return questions, conversation, attempt, saved, owner


def start_question_with_sources(store, notebook_id, title="Retrieval conversation"):
    questions = ConversationStore(store)
    ready = questions.ready_question_pdfs(notebook_id)
    conversation = questions.create_conversation(notebook_id, title)
    conversation = questions.update_picker(
        notebook_id,
        conversation.id,
        expected_revision=conversation.picker_revision,
        source_ids=[pdf.source_id for pdf in ready],
    )
    owner = f"core-{new_id()}"
    attempt = questions.submit_question(
        notebook_id,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="Which sources answer the evaluation question?",
        picker_revision=conversation.picker_revision,
        selected=ready,
    ).attempt
    assert questions.begin_attempt(
        notebook_id, conversation.id, attempt.id, owner_instance_id=owner
    )
    return questions, conversation, attempt, ready, owner


def retrieve(service, notebook, conversation_id, attempt_id, owner, query="rainfall"):
    return asyncio.run(
        service.retrieve(
            notebook,
            conversation_id,
            attempt_id,
            owner_instance_id=owner,
            query=query,
        )
    )


def hit(
    *,
    source_version_id: str,
    chunk_id: str,
    text: str,
    index_version_id: str = "index-1",
    mappings: tuple = (),
) -> SearchHit:
    return SearchHit(
        "source-1",
        source_version_id,
        index_version_id,
        chunk_id,
        "manifest-1",
        text,
        1.0,
        mappings,
    )


def test_fusion_uses_equal_weight_rrf_and_merges_by_source_version_and_chunk():
    first = hit(source_version_id="version-1", chunk_id="chunk-a", text="alpha")
    shared = hit(source_version_id="version-1", chunk_id="chunk-b", text="beta")
    meaning_only = hit(source_version_id="version-1", chunk_id="chunk-c", text="gamma")
    candidates = fuse_question_hits(
        (first, shared, shared),
        (shared, meaning_only),
        result_limit=3,
    )
    by_chunk = {candidate.chunk_id: candidate for candidate in candidates}
    assert [candidate.chunk_id for candidate in candidates] == ["chunk-b", "chunk-a", "chunk-c"]
    assert by_chunk["chunk-a"].keyword_rank == 1
    assert by_chunk["chunk-a"].meaning_rank is None
    assert by_chunk["chunk-b"].keyword_rank == 2
    assert by_chunk["chunk-b"].meaning_rank == 1
    assert by_chunk["chunk-b"].score == pytest.approx(0.5 / 62 + 0.5 / 61)
    assert by_chunk["chunk-a"].score == pytest.approx(0.5 / 61)
    assert by_chunk["chunk-c"].keyword_rank is None
    assert by_chunk["chunk-c"].meaning_rank == 2
    assert by_chunk["chunk-c"].score == pytest.approx(0.5 / 62)


def test_fusion_keeps_the_same_chunk_id_from_different_source_versions():
    first = hit(source_version_id="version-1", chunk_id="chunk-x", text="first version")
    second = hit(source_version_id="version-2", chunk_id="chunk-x", text="second version")
    candidates = fuse_question_hits((first, second), ())
    assert {candidate.source_version_id for candidate in candidates} == {
        "version-1",
        "version-2",
    }


def test_fusion_caps_each_method_at_fifty_before_fusion():
    shared = hit(source_version_id="version-1", chunk_id="shared", text="shared")
    keyword = tuple(
        hit(source_version_id="version-1", chunk_id=f"keyword-{index}", text=f"keyword-{index}")
        for index in range(50)
    ) + (shared,)
    meaning = tuple(
        hit(source_version_id="version-1", chunk_id=f"meaning-{index}", text=f"meaning-{index}")
        for index in range(50)
    ) + (shared,)

    candidates = fuse_question_hits(keyword, meaning)

    assert all(candidate.chunk_id != "shared" for candidate in candidates)


def test_fusion_returns_at_most_ten_candidates():
    hits = tuple(
        hit(source_version_id="version-1", chunk_id=f"chunk-{index}", text=f"text-{index}")
        for index in range(12)
    )
    candidates = fuse_question_hits(hits, ())
    assert len(candidates) == 10
    assert [candidate.chunk_id for candidate in candidates] == [
        f"chunk-{index}" for index in range(10)
    ]


def test_fusion_rejects_disagreeing_text_and_applies_the_result_limit():
    keyword = hit(source_version_id="version-1", chunk_id="chunk-a", text="alpha")
    meaning = hit(source_version_id="version-1", chunk_id="chunk-a", text="different")
    with pytest.raises(ConflictingWriteError):
        fuse_question_hits((keyword,), (meaning,))
    assert len(fuse_question_hits((keyword,), (), result_limit=1)) == 1


def test_retrieval_uses_only_the_recorded_selection_and_returns_settings(store, original):
    questions, conversation, attempt, selected, owner = start_question(store, original)
    queries = FakeQueries(store)
    service = QuestionRetrieval(questions, queries)

    result = retrieve(service, conversation.notebook_id, conversation.id, attempt.id, owner)

    expected = questions.load_attempt(conversation.notebook_id, conversation.id, attempt.id)[1]
    assert result.candidates
    assert {candidate.source_version_id for candidate in result.candidates} == {
        selected.source_version_id
    }
    assert all(candidate.mappings for candidate in result.candidates)
    assert result.settings.manifest_id == expected[0].manifest_id
    assert result.settings.source_ids == (selected.source_id,)
    assert result.settings.source_version_ids == (selected.source_version_id,)
    assert result.settings.index_version_ids == expected[0].index_version_ids
    assert len(result.settings.representations) == 1
    representation = result.settings.representations[0]
    assert representation.representation == CANONICAL
    assert representation.search_unicode_version == settings_for(CANONICAL).get(
        "search_unicode_version"
    )
    assert representation.search_rule_sha256 == settings_for(CANONICAL).get("search_rule_sha256")
    assert result.settings.keyword_limit == 50
    assert result.settings.meaning_limit == 50
    assert result.settings.rrf_k == 60
    assert result.settings.keyword_weight == result.settings.meaning_weight == 0.5
    assert result.settings.result_limit == 10
    assert result.settings.policy_version == 1
    assert len(queries.calls) == 1


def test_retrieval_returns_both_sides_of_conflicting_sources(store):
    notebook, source_a, version_a, _, _, _ = seed(
        store, "The maximum payload is ten megabytes.", [1.0] + [0.0] * 383
    )
    _, source_b, version_b, _, _, _ = seed(
        store,
        "The maximum payload is twenty megabytes.",
        [0.0, 1.0] + [0.0] * 382,
        notebook_id=notebook,
    )
    attach_ready_import(store, source_a, version_a)
    attach_ready_import(store, source_b, version_b)
    questions, conversation, attempt, ready, owner = start_question_with_sources(
        store, notebook, "Conflicting evidence"
    )

    assert {pdf.source_id for pdf in ready} == {source_a, source_b}
    service = QuestionRetrieval(questions, FakeQueries(store))
    result = retrieve(
        service,
        notebook,
        conversation.id,
        attempt.id,
        owner,
        query="maximum payload",
    )

    by_source = {candidate.source_version_id: candidate.text for candidate in result.candidates}
    assert version_a in by_source and version_b in by_source
    assert "ten" in by_source[version_a]
    assert "twenty" in by_source[version_b]


def test_retrieval_excludes_unselected_trashed_and_other_notebook_decoys(store, original):
    notebook, client, pdf = original
    questions = ConversationStore(store)
    decoy_content = native_text_pdf("rainfall unselected decoy")
    decoy = publish_import(store, upload(client, notebook, decoy_content), decoy_content)
    trashed_content = native_text_pdf("rainfall trashed decoy")
    trashed = publish_import(store, upload(client, notebook, trashed_content), trashed_content)
    store.trash_source(trashed.item.source_id, "2099-01-01T00:00:00.000000Z")

    other_notebook = store.create_notebook(new_id(), "Other notebook")
    with store._transaction() as connection:
        connection.execute(
            "INSERT INTO notebook_profiles(notebook_id,active_manifest_id,updated_at)"
            " VALUES(?,?,?)",
            (other_notebook.id, profiles()["minilm-en"].identity, utc_timestamp()),
        )
    other_content = native_text_pdf("rainfall other notebook decoy")
    other = publish_import(store, upload(client, other_notebook.id, other_content), other_content)

    conversation, selected = new_conversation_with_selection(
        questions, notebook, pdf.item, "Decoy-safe retrieval"
    )
    owner = f"core-{new_id()}"
    attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="rainfall",
        picker_revision=conversation.picker_revision,
        selected=(selected,),
    ).attempt
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    service = QuestionRetrieval(questions, FakeQueries(store))

    result = retrieve(service, notebook, conversation.id, attempt.id, owner)

    assert result.candidates
    assert {candidate.source_id for candidate in result.candidates} == {pdf.item.source_id}
    assert decoy.item.source_id not in {candidate.source_id for candidate in result.candidates}
    assert trashed.item.source_id not in {candidate.source_id for candidate in result.candidates}
    assert other.item.source_id not in {candidate.source_id for candidate in result.candidates}


def attach_ready_import(store, source_id, source_version_id):
    import_id = new_id()
    now = utc_timestamp()
    with store._transaction() as connection:
        connection.execute(
            "INSERT INTO pdf_imports(id,source_id,source_version_id,display_filename,"
            "state,created_at,updated_at) VALUES(?,?,?,?, 'ready',?,?)",
            (import_id, source_id, source_version_id, "language.pdf", now, now),
        )
        connection.execute(
            "INSERT INTO source_pdf_state(source_id,current_import_id,pending_import_id,"
            "revision,updated_at) VALUES(?,?,NULL,1,?)",
            (source_id, import_id, now),
        )


@pytest.mark.parametrize(
    ("text", "query", "representation"),
    [
        ("rainfall evidence", "rainfall", CANONICAL),
        ("pluie abondante", "pluie", CANONICAL),
        ("مطر غزير", "مطر", ARABIC),
    ],
    ids=["english", "french", "arabic"],
)
def test_retrieval_uses_the_saved_language_representation(store, text, query, representation):
    notebook, source, version, _, _, _ = seed(
        store, text, [1.0] + [0.0] * 383, representation=representation
    )
    attach_ready_import(store, source, version)
    questions = ConversationStore(store)
    conversation = questions.create_conversation(notebook, "Language evidence")
    selected = SelectedPdf(source, version)
    updated = questions.update_picker(
        notebook,
        conversation.id,
        expected_revision=conversation.picker_revision,
        source_ids=[source],
    )
    owner = f"core-{new_id()}"
    attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text=query,
        picker_revision=updated.picker_revision,
        selected=(selected,),
    ).attempt
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    service = QuestionRetrieval(questions, FakeQueries(store))

    with store.database.connect() as connection:
        expected_passage = connection.execute(
            "SELECT id FROM passages WHERE source_id=?", (source,)
        ).fetchone()[0]
    result = retrieve(service, notebook, conversation.id, attempt.id, owner, query=query)

    assert {candidate.source_id for candidate in result.candidates} == {source}
    assert result.settings.representations[0].representation == representation
    assert any(candidate.keyword_rank is not None for candidate in result.candidates)
    assert any(
        expected_passage in {mapping.passage_id for mapping in candidate.mappings}
        for candidate in result.candidates
    )


def test_retrieval_keeps_the_ready_import_while_a_replacement_is_pending(store, original):
    notebook, client, pdf = original
    questions, conversation, attempt, selected, owner = start_question(store, original)
    replacement = native_text_pdf("The pending replacement is not ready yet.")
    upload(client, notebook, replacement, pdf.item.source_id)
    service = QuestionRetrieval(questions, FakeQueries(store))

    result = retrieve(service, notebook, conversation.id, attempt.id, owner)

    assert result.candidates
    assert {candidate.source_version_id for candidate in result.candidates} == {
        selected.source_version_id
    }


def test_fixed_retrieval_evaluation_cases_reach_the_expected_passage(store, original):
    _, _, pdf = original
    expected = store.load_extraction_report(pdf.extraction).passages[0].id
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))

    for query in ("rainfall", "replacement", "evidence"):
        result = retrieve(
            service,
            conversation.notebook_id,
            conversation.id,
            attempt.id,
            owner,
            query=query,
        )
        assert 0 < len(result.candidates) <= 10
        assert any(
            expected in {mapping.passage_id for mapping in candidate.mappings}
            for candidate in result.candidates
        ), query


def test_retrieval_rejects_stopped_and_owner_mismatched_attempts(store, original):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    notebook = conversation.notebook_id

    assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
    with pytest.raises(QuestionNotRetrievable) as stopped:
        retrieve(service, notebook, conversation.id, attempt.id, owner)
    assert stopped.value.reason_code == "question_not_running"

    questions_again, conversation_again, attempt_again, _, _ = start_question(store, original)
    service_again = QuestionRetrieval(questions_again, FakeQueries(store))
    with pytest.raises(QuestionNotRetrievable) as owner_error:
        retrieve(
            service_again,
            conversation_again.notebook_id,
            conversation_again.id,
            attempt_again.id,
            "core-not-the-owner",
        )
    assert owner_error.value.reason_code == "owner_mismatch"


def test_retrieval_reports_source_changed(store, original):
    questions, conversation, attempt, selected, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    notebook = conversation.notebook_id

    with store._transaction() as connection:
        connection.execute("DELETE FROM source_pdf_state WHERE source_id=?", (selected.source_id,))
    with pytest.raises(QuestionNotRetrievable) as source_changed:
        retrieve(service, notebook, conversation.id, attempt.id, owner)
    assert source_changed.value.reason_code == "source_changed"


def test_retrieval_rejects_removed_readiness(store, original):
    questions, conversation, attempt, selected, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))

    with store._transaction() as connection:
        connection.execute(
            "DELETE FROM source_readiness_indexes WHERE source_id=?",
            (selected.source_id,),
        )
        connection.execute("DELETE FROM source_readiness WHERE source_id=?", (selected.source_id,))
    with pytest.raises(QuestionNotRetrievable) as source_changed:
        retrieve(service, conversation.notebook_id, conversation.id, attempt.id, owner)
    assert source_changed.value.reason_code == "source_changed"


@pytest.mark.parametrize("outcome", ["pending", "failed"])
def test_retrieval_keeps_published_index_when_current_pdf_is_retried(store, original, outcome):
    questions, conversation, attempt, _, owner = start_question(store, original)
    pdf = original[2]
    retry = store.retry_pdf_import_processing(pdf.item.id)
    if outcome == "failed":
        store.finish_job(retry, "failed", "controlled failure before extraction")
    assert store.load_pdf_import(pdf.item.id).state == outcome
    service = QuestionRetrieval(questions, FakeQueries(store))

    result = retrieve(service, conversation.notebook_id, conversation.id, attempt.id, owner)

    assert result.candidates


def test_retrieval_reports_saved_index_unavailable(store, original):
    questions, conversation, attempt, selected, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    notebook = conversation.notebook_id

    with store._transaction() as connection:
        rows = connection.execute(
            """SELECT row_id FROM search_rows
               WHERE index_version_id IN (SELECT value FROM json_each(?))""",
            (json.dumps(list(selected.index_version_ids)),),
        ).fetchall()
        for row in rows:
            connection.execute("DELETE FROM search_words WHERE rowid=?", (row["row_id"],))
            connection.execute("DELETE FROM search_vectors WHERE rowid=?", (row["row_id"],))
        connection.execute(
            "DELETE FROM search_rows WHERE index_version_id IN (SELECT value FROM json_each(?))",
            (json.dumps(list(selected.index_version_ids)),),
        )
    with pytest.raises(QuestionNotRetrievable) as index_missing:
        retrieve(service, notebook, conversation.id, attempt.id, owner)
    assert index_missing.value.reason_code == "saved_index_unavailable"


def test_retrieval_returns_no_candidates_after_a_late_stop(store, original, monkeypatch):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    notebook = conversation.notebook_id
    search = service.storage.search_frozen_question

    def stop_after_search(*args, **kwargs):
        hits = search(*args, **kwargs)
        questions.stop_attempt(notebook, conversation.id, attempt.id)
        return hits

    monkeypatch.setattr(service.storage, "search_frozen_question", stop_after_search)
    with pytest.raises(QuestionNotRetrievable) as stopped:
        retrieve(service, notebook, conversation.id, attempt.id, owner)
    assert stopped.value.reason_code == "question_not_running"


def test_retrieval_runs_while_pdf_extraction_has_its_worker(store, original):
    notebook, client, _ = original
    upload(
        client,
        notebook,
        native_text_pdf("An unrelated import is still being extracted."),
    )
    import_running, release_import = threading.Event(), threading.Event()
    extract, *remaining = build_pdf_extract_steps(store)

    def delayed_extract(context):
        import_running.set()
        assert release_import.wait(timeout=15)
        return extract.run(context)

    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))

    async def scenario():
        runner = JobRunner(
            store, {"pdf-extract": (replace(extract, run=delayed_extract), *remaining)}
        )
        await runner.start()
        try:
            assert await asyncio.to_thread(import_running.wait, 5)
            result = await service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
            assert result.candidates
            assert not release_import.is_set()
        finally:
            release_import.set()
            await runner.stop()

    asyncio.run(scenario())


def test_cancelling_retrieval_runs_while_pdf_extraction_has_its_worker(
    store, original, monkeypatch
):
    notebook, client, _ = original
    upload(
        client,
        notebook,
        native_text_pdf("An unrelated import is still being extracted."),
    )
    import_running, release_import = threading.Event(), threading.Event()
    extract, *remaining = build_pdf_extract_steps(store)

    def delayed_extract(context):
        import_running.set()
        assert release_import.wait(timeout=15)
        return extract.run(context)

    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    search_started, release_search = threading.Event(), threading.Event()

    def blocking_search(*args, **kwargs):
        search_started.set()
        release_search.wait(timeout=5)
        return ()

    monkeypatch.setattr(service.storage, "search_frozen_question", blocking_search)

    async def scenario():
        runner = JobRunner(
            store, {"pdf-extract": (replace(extract, run=delayed_extract), *remaining)}
        )
        await runner.start()
        try:
            assert await asyncio.to_thread(import_running.wait, 5)
            task = asyncio.create_task(
                service.retrieve(
                    conversation.notebook_id,
                    conversation.id,
                    attempt.id,
                    owner_instance_id=owner,
                    query="rainfall",
                )
            )
            assert await asyncio.to_thread(search_started.wait, 2)
            questions.stop_attempt(conversation.notebook_id, conversation.id, attempt.id)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 1)
            assert not release_import.is_set()
        finally:
            release_search.set()
            release_import.set()
            await runner.stop()

    asyncio.run(scenario())


def test_cancelling_retrieval_does_not_wait_for_blocked_searches(store, original, monkeypatch):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    started = threading.Event()
    release = threading.Event()

    def blocking_search(*args, **kwargs):
        started.set()
        release.wait(timeout=5)
        return ()

    monkeypatch.setattr(service.storage, "search_frozen_question", blocking_search)

    async def scenario():
        task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )
        assert await asyncio.to_thread(started.wait, 2)
        questions.stop_attempt(conversation.notebook_id, conversation.id, attempt.id)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        release.set()

    asyncio.run(scenario())


def test_cancelled_retrieval_holds_slots_until_workers_exit(store, original, monkeypatch):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    started = threading.Event()
    release = threading.Event()
    lock = threading.Lock()
    calls = 0

    def blocking_search(*args, **kwargs):
        nonlocal calls
        with lock:
            calls += 1
        started.set()
        release.wait(timeout=5)
        return ()

    monkeypatch.setattr(service.storage, "search_frozen_question", blocking_search)

    async def scenario():
        _retrieval_slots.set(threading.BoundedSemaphore(1))
        task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )
        assert await asyncio.to_thread(started.wait, 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        retry = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )
        await asyncio.sleep(0.2)
        with lock:
            assert calls == 1
        release.set()
        result = await asyncio.wait_for(retry, 2)
        assert result.candidates == ()

    asyncio.run(scenario())


def test_immediate_retry_waits_for_stopped_meaning_worker(store, original):
    questions, conversation, attempt, selected, owner = start_question(store, original)
    profile = next(p for p in profiles().values() if p.identity == selected.manifest_id)
    with store._transaction() as connection:
        connection.execute(
            "INSERT INTO model_installations(manifest_id,profile_id,state,updated_at)"
            " VALUES(?,?,'installed',?) ON CONFLICT(manifest_id) DO UPDATE SET state='installed'",
            (profile.identity, profile.id, utc_timestamp()),
        )
    encoder_started = threading.Event()
    encoder_release = threading.Event()
    lock = threading.Lock()
    calls = 0

    class BlockingSession:
        def __init__(self, path, selected_profile, **options):
            self.profile = selected_profile

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def embed(self, texts, *, query=False, timeout=120):
            nonlocal calls
            with lock:
                calls += 1
                call = calls
            if call == 1:
                encoder_started.set()
                assert encoder_release.wait(5)
            return [VECTOR]

    service = QuestionRetrieval(
        questions,
        QueryService(
            store,
            store.database.config.data_dir / "unused-models",
            session_factory=BlockingSession,
        ),
    )

    def start_retry_attempt():
        retry_owner = f"core-{new_id()}"
        retry = questions.submit_question(
            conversation.notebook_id,
            conversation.id,
            submission_id=new_id(),
            owner_instance_id=retry_owner,
            text="Try the question again",
            picker_revision=conversation.picker_revision,
            selected=(SelectedPdf(selected.source_id, selected.source_version_id),),
        ).attempt
        assert questions.begin_attempt(
            conversation.notebook_id,
            conversation.id,
            retry.id,
            owner_instance_id=retry_owner,
        )
        return retry, retry_owner

    async def scenario():
        task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )
        assert await asyncio.to_thread(encoder_started.wait, 2)
        questions.stop_attempt(conversation.notebook_id, conversation.id, attempt.id)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        retry, retry_owner = start_retry_attempt()
        retry_task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                retry.id,
                owner_instance_id=retry_owner,
                query="rainfall",
            )
        )
        await asyncio.sleep(0.2)
        assert not retry_task.done()
        encoder_release.set()
        result = await asyncio.wait_for(retry_task, 5)
        assert result.candidates

    asyncio.run(scenario())


def test_stopped_waiting_search_never_starts_after_capacity_returns(store, original, monkeypatch):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    started = threading.Event()
    release = threading.Event()
    lock = threading.Lock()
    calls = 0

    def blocking_search(*args, **kwargs):
        nonlocal calls
        with lock:
            calls += 1
        started.set()
        release.wait(timeout=5)
        return ()

    monkeypatch.setattr(service.storage, "search_frozen_question", blocking_search)

    async def scenario():
        _retrieval_slots.set(threading.BoundedSemaphore(1))
        task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )
        assert await asyncio.to_thread(started.wait, 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        release.set()
        await asyncio.sleep(0.2)
        with lock:
            assert calls == 1

    asyncio.run(scenario())


def test_cancelled_waiting_retry_does_not_start_meaning_session(store, original):
    questions, conversation, attempt, selected, owner = start_question(store, original)
    profile = next(p for p in profiles().values() if p.identity == selected.manifest_id)
    with store._transaction() as connection:
        connection.execute(
            "INSERT INTO model_installations(manifest_id,profile_id,state,updated_at)"
            " VALUES(?,?,'installed',?) ON CONFLICT(manifest_id) DO UPDATE SET state='installed'",
            (profile.identity, profile.id, utc_timestamp()),
        )
    encoder_started = threading.Event()
    encoder_release = threading.Event()
    lock = threading.Lock()
    calls = 0

    class BlockingSession:
        def __init__(self, path, selected_profile, **options):
            self.profile = selected_profile

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def embed(self, texts, *, query=False, timeout=120):
            nonlocal calls
            with lock:
                calls += 1
                call = calls
            if call == 1:
                encoder_started.set()
                assert encoder_release.wait(5)
            return [VECTOR]

    service = QuestionRetrieval(
        questions,
        QueryService(
            store,
            store.database.config.data_dir / "unused-models",
            session_factory=BlockingSession,
        ),
    )

    def start_retry_attempt():
        retry_owner = f"core-{new_id()}"
        retry = questions.submit_question(
            conversation.notebook_id,
            conversation.id,
            submission_id=new_id(),
            owner_instance_id=retry_owner,
            text="Try the question again",
            picker_revision=conversation.picker_revision,
            selected=(SelectedPdf(selected.source_id, selected.source_version_id),),
        ).attempt
        assert questions.begin_attempt(
            conversation.notebook_id,
            conversation.id,
            retry.id,
            owner_instance_id=retry_owner,
        )
        return retry, retry_owner

    async def scenario():
        task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )
        assert await asyncio.to_thread(encoder_started.wait, 2)
        questions.stop_attempt(conversation.notebook_id, conversation.id, attempt.id)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        retry, retry_owner = start_retry_attempt()
        retry_task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                retry.id,
                owner_instance_id=retry_owner,
                query="rainfall",
            )
        )
        await asyncio.sleep(0.2)
        questions.stop_attempt(conversation.notebook_id, conversation.id, retry.id)
        retry_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(retry_task, 1)
        encoder_release.set()
        await asyncio.sleep(0.2)
        with lock:
            assert calls == 1

    asyncio.run(scenario())


def test_repeated_cancellation_bounds_waiting_retrieval_workers():
    async def scenario():
        slots = threading.BoundedSemaphore(2)
        slots.acquire()
        slots.acquire()
        _retrieval_slots.set(slots)
        _retrieval_waiters.set(threading.BoundedSemaphore(4))
        _retrieval_limiter.set(anyio.CapacityLimiter(8))
        cancelled = [asyncio.create_task(_run_retrieval(lambda: None)) for _ in range(2)]
        await asyncio.sleep(0.2)
        for task in cancelled:
            task.cancel()
        rest = [asyncio.create_task(_run_retrieval(lambda: None)) for _ in range(5)]
        await asyncio.sleep(0.2)
        busy = []
        for task in rest:
            if not task.done():
                continue
            error = task.exception()
            if isinstance(error, SearchFailure) and error.code == "search_busy":
                busy.append(task)
        assert len(busy) == 3
        slots.release()
        slots.release()
        results = await asyncio.gather(*cancelled, *rest, return_exceptions=True)
        assert sum(result is None for result in results) == 2

    asyncio.run(scenario())


@pytest.mark.parametrize("phase", [1, 2])
def test_stop_is_not_blocked_by_selection_validation(store, original, monkeypatch, phase):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    original_load = questions.load_retrieval_selection
    blocked = threading.Event()
    release = threading.Event()
    calls = 0
    lock = threading.Lock()

    def wrapped(*args, **kwargs):
        nonlocal calls
        with lock:
            calls += 1
            call = calls
        if call == phase:
            blocked.set()
            assert release.wait(5)
        return original_load(*args, **kwargs)

    monkeypatch.setattr(questions, "load_retrieval_selection", wrapped)

    async def scenario():
        task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )
        try:
            assert await asyncio.to_thread(blocked.wait, 2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 1)
        finally:
            release.set()

    asyncio.run(scenario())


def test_stop_is_not_blocked_by_generation_metadata(store, original, monkeypatch):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    original_metadata = service._generation_metadata
    blocked = threading.Event()
    release = threading.Event()

    def wrapped(*args, **kwargs):
        blocked.set()
        assert release.wait(5)
        return original_metadata(*args, **kwargs)

    monkeypatch.setattr(service, "_generation_metadata", wrapped)

    async def scenario():
        task = asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )
        try:
            assert await asyncio.to_thread(blocked.wait, 2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 1)
        finally:
            release.set()

    asyncio.run(scenario())


def test_repeated_cancellation_bounds_initial_validation_workers(store, original, monkeypatch):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    original_load = questions.load_retrieval_selection
    blocked = [threading.Event(), threading.Event()]
    release = threading.Event()
    lock = threading.Lock()
    calls = 0

    def wrapped(*args, **kwargs):
        nonlocal calls
        with lock:
            calls += 1
            call = calls
        if call <= len(blocked):
            blocked[call - 1].set()
            assert release.wait(5), "test did not release a blocked initial validation"
        return original_load(*args, **kwargs)

    monkeypatch.setattr(questions, "load_retrieval_selection", wrapped)

    def new_task():
        return asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )

    async def scenario():
        _validation_slots.set(threading.BoundedSemaphore(2))
        _validation_waiters.set(threading.BoundedSemaphore(4))
        first = [new_task() for _ in range(2)]
        rest: list[asyncio.Task[RetrievalResult]] = []
        try:
            for event in blocked:
                assert await asyncio.to_thread(event.wait, 2)
            for task in first:
                task.cancel()
            cancelled = await asyncio.wait_for(asyncio.gather(*first, return_exceptions=True), 1)
            assert all(isinstance(result, asyncio.CancelledError) for result in cancelled)
            rest = [new_task() for _ in range(5)]
            done, pending = await asyncio.wait(rest, timeout=5, return_when=asyncio.FIRST_COMPLETED)
            assert len(done) == 1 and len(pending) == 4, (done, pending)
            busy = next(iter(done))
            error = busy.exception()
            assert isinstance(error, SearchFailure) and error.code == "search_busy"
            with lock:
                assert calls == 2, calls
            release.set()
            resumed = [task for task in rest if task is not busy]
            results = await asyncio.wait_for(asyncio.gather(*resumed, return_exceptions=True), 10)
            assert all(isinstance(result, RetrievalResult) for result in results), results
        finally:
            release.set()
            for task in [*first, *rest]:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*first, *rest, return_exceptions=True)

    asyncio.run(scenario())


def test_repeated_cancellation_bounds_final_validation_workers(store, original, monkeypatch):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    original_load = questions.load_retrieval_selection
    first_blocked = threading.Event()
    second_blocked = threading.Event()
    release = threading.Event()
    lock = threading.Lock()
    calls = 0

    def wrapped(*args, **kwargs):
        nonlocal calls
        with lock:
            calls += 1
            call = calls
        if call == 2:
            first_blocked.set()
            assert release.wait(5), "test did not release the first blocked final validation"
        elif call == 4:
            second_blocked.set()
            assert release.wait(5), "test did not release the second blocked final validation"
        return original_load(*args, **kwargs)

    monkeypatch.setattr(questions, "load_retrieval_selection", wrapped)

    def new_task():
        return asyncio.create_task(
            service.retrieve(
                conversation.notebook_id,
                conversation.id,
                attempt.id,
                owner_instance_id=owner,
                query="rainfall",
            )
        )

    async def scenario():
        _validation_slots.set(threading.BoundedSemaphore(2))
        _validation_waiters.set(threading.BoundedSemaphore(4))
        first = new_task()
        second: asyncio.Task[RetrievalResult] | None = None
        rest: list[asyncio.Task[RetrievalResult]] = []
        try:
            assert await asyncio.to_thread(first_blocked.wait, 2)
            second = new_task()
            assert await asyncio.to_thread(second_blocked.wait, 2)
            first.cancel()
            second.cancel()
            cancelled = await asyncio.wait_for(
                asyncio.gather(first, second, return_exceptions=True), 1
            )
            assert all(isinstance(result, asyncio.CancelledError) for result in cancelled)
            rest = [new_task() for _ in range(5)]
            done, pending = await asyncio.wait(rest, timeout=5, return_when=asyncio.FIRST_COMPLETED)
            assert len(done) == 1 and len(pending) == 4, (done, pending)
            busy = next(iter(done))
            error = busy.exception()
            assert isinstance(error, SearchFailure) and error.code == "search_busy"
            with lock:
                assert calls == 4, calls
            release.set()
            resumed = [task for task in rest if task is not busy]
            results = await asyncio.wait_for(asyncio.gather(*resumed, return_exceptions=True), 10)
            assert all(isinstance(result, RetrievalResult) for result in results), results
        finally:
            release.set()
            for task in [first, second, *rest]:
                if task is not None and not task.done():
                    task.cancel()
            await asyncio.gather(
                *(task for task in [first, second, *rest] if task is not None),
                return_exceptions=True,
            )

    asyncio.run(scenario())


def test_meaning_starts_before_slow_word_groups(store):
    words_started = threading.Event()
    words_release = threading.Event()
    meaning_started = threading.Event()

    class SlowWords:
        def search_frozen_question(
            self,
            notebook_id,
            attempt_id,
            owner_instance_id,
            index_ids,
            *,
            query,
            representation=None,
            limit=50,
        ):
            if isinstance(query, str):
                words_started.set()
                words_release.wait(timeout=5)
            else:
                meaning_started.set()
            return ()

    service = QuestionRetrieval(
        ConversationStore(store),
        FakeQueries(store),
        storage=cast(Any, SlowWords()),
    )
    groups = (
        GenerationGroup("manifest-1", CANONICAL, {}, ("index-1",)),
        GenerationGroup("manifest-1", CANONICAL, {}, ("index-2",)),
    )

    async def scenario():
        task = asyncio.create_task(
            service._search_both(
                notebook_id="notebook-1",
                attempt_id="attempt-1",
                owner_instance_id="owner-1",
                groups=groups,
                query="rainfall",
                stop_event=threading.Event(),
            )
        )
        try:
            assert await asyncio.to_thread(words_started.wait, 2)
            assert await asyncio.to_thread(meaning_started.wait, 1)
        finally:
            words_release.set()
        await asyncio.wait_for(task, 2)

    asyncio.run(scenario())


def test_generation_metadata_groups_indexes_with_different_runtime_settings(store):
    _, source_a, version_a, index_a, _, _ = seed(store, "rainfall", [1.0] + [0.0] * 383)
    _, source_b, version_b, index_b, _, _ = seed(
        store,
        "rainfall",
        [1.0] + [0.0] * 383,
        runtime_settings={"openblas_threads": 1},
    )
    manifest = profiles()["bge-small-en"].identity
    selection = (
        ReadyQuestionPdf(source_a, version_a, "import-a", "extract-a", None, manifest, (index_a,)),
        ReadyQuestionPdf(source_b, version_b, "import-b", "extract-b", None, manifest, (index_b,)),
    )
    service = QuestionRetrieval(ConversationStore(store), FakeQueries(store))

    returned_manifest, groups = service._generation_metadata(selection)

    assert returned_manifest == manifest
    assert all(group.representation == CANONICAL for group in groups)
    assert len(groups) == 2
    assert {group.index_ids for group in groups} == {(index_a,), (index_b,)}


def test_generation_metadata_allows_mixed_saved_representations(store):
    notebook, source_a, version_a, index_a, _, _ = seed(store, "rainfall", [1.0] + [0.0] * 383)
    _, source_b, version_b, index_b, _, _ = seed(
        store,
        "rainfall",
        [1.0] + [0.0] * 383,
        notebook_id=notebook,
        representation=ARABIC,
    )
    manifest = profiles()["bge-small-en"].identity
    selection = (
        ReadyQuestionPdf(source_a, version_a, "import-a", "extract-a", None, manifest, (index_a,)),
        ReadyQuestionPdf(source_b, version_b, "import-b", "extract-b", None, manifest, (index_b,)),
    )
    service = QuestionRetrieval(ConversationStore(store), FakeQueries(store))

    returned_manifest, groups = service._generation_metadata(selection)

    assert returned_manifest == manifest
    assert {group.representation for group in groups} == {CANONICAL, ARABIC}
    assert {group.index_ids for group in groups} == {(index_a,), (index_b,)}


def test_search_groups_saved_indexes_by_runtime_and_representation(store):
    class RecordingStorage:
        def __init__(self):
            self.calls = []

        def search_frozen_question(
            self,
            notebook_id,
            attempt_id,
            owner_instance_id,
            index_ids,
            *,
            query,
            representation=None,
            limit,
        ):
            self.calls.append((index_ids, representation, query))
            return ()

    class SerialQueries:
        def __init__(self):
            self.calls = []
            self.active = 0
            self.max_active = 0

        def encode_query_for_generation(
            self,
            *,
            manifest_id,
            representation,
            query,
            settings,
            should_stop=lambda: False,
            timeout_seconds=120,
        ):
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            try:
                time.sleep(0.02)
                self.calls.append((manifest_id, representation, settings))
                return EncodedQuery(
                    VECTOR,
                    manifest_id,
                    representation,
                    settings_for(representation).get("search_rule_sha256"),
                )
            finally:
                self.active -= 1

    queries = SerialQueries()
    storage = RecordingStorage()
    service = QuestionRetrieval(
        ConversationStore(store), cast(Any, queries), storage=cast(Any, storage)
    )
    groups = (
        GenerationGroup("manifest-1", CANONICAL, {"cpu_memory_arena": False}, ("index-1",)),
        GenerationGroup("manifest-1", ARABIC, {"cpu_memory_arena": True}, ("index-2",)),
    )
    asyncio.run(
        service._search_both(
            notebook_id="notebook-1",
            attempt_id="attempt-1",
            owner_instance_id="owner-1",
            groups=groups,
            query="rainfall",
            stop_event=threading.Event(),
        )
    )

    assert len(storage.calls) == 4
    assert {call[0] for call in storage.calls} == {("index-1",), ("index-2",)}
    assert len(queries.calls) == 2
    assert {call[1] for call in queries.calls} == {CANONICAL, ARABIC}
    assert queries.max_active == 1


def test_word_and_meaning_search_start_concurrently(store, original, monkeypatch):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    barrier = threading.Barrier(2)

    def both_start(*args, **kwargs):
        barrier.wait(timeout=5)
        return ()

    monkeypatch.setattr(service.storage, "search_frozen_question", both_start)
    result = retrieve(service, conversation.notebook_id, conversation.id, attempt.id, owner)
    assert result.candidates == ()


@pytest.mark.parametrize("failed_method", ["words", "meaning"])
def test_one_search_failure_fails_the_whole_retrieval(store, original, monkeypatch, failed_method):
    questions, conversation, attempt, _, owner = start_question(store, original)
    service = QuestionRetrieval(questions, FakeQueries(store))
    notebook = conversation.notebook_id
    search = service.storage.search_frozen_question

    def fail_one(*args, **kwargs):
        query = kwargs["query"]
        is_words = isinstance(query, str)
        if (failed_method == "words") == is_words:
            raise SearchFailure("controlled_search_failure", "controlled", 503)
        return search(*args, **kwargs)

    monkeypatch.setattr(service.storage, "search_frozen_question", fail_one)
    with pytest.raises(SearchFailure) as failure:
        retrieve(service, notebook, conversation.id, attempt.id, owner)
    assert failure.value.code == "controlled_search_failure"


def test_retrieval_uses_the_saved_generation_after_a_model_switch(store, original):
    questions, conversation, attempt, selected, owner = start_question(store, original)
    with store._transaction() as connection:
        connection.execute(
            "UPDATE notebook_profiles SET active_manifest_id=? WHERE notebook_id=?",
            (profiles()["bge-small-en"].identity, conversation.notebook_id),
        )
    assert questions.begin_generation(
        conversation.notebook_id,
        conversation.id,
        attempt.id,
        owner_instance_id=owner,
        passages=(),
    )
    service = QuestionRetrieval(questions, FakeQueries(store))

    result = retrieve(service, conversation.notebook_id, conversation.id, attempt.id, owner)

    assert result.candidates
    assert result.settings.manifest_id == selected.manifest_id


def test_settings_payload_is_stable_and_complete():
    rules = settings_for(CANONICAL)
    representation = RetrievalRepresentation(
        CANONICAL,
        rules.get("search_unicode_version"),
        rules.get("search_rule_sha256"),
    )
    settings = RetrievalSettings(
        policy_version=1,
        keyword_limit=50,
        meaning_limit=50,
        rrf_k=60,
        keyword_weight=0.5,
        meaning_weight=0.5,
        result_limit=10,
        representations=(representation,),
        manifest_id="manifest-1",
        source_ids=("source-1",),
        source_version_ids=("version-1",),
        index_version_ids=("index-1",),
    )
    payload = settings.payload()
    assert payload["keyword_weight"] == payload["meaning_weight"] == 0.5
    assert payload["source_ids"] == ["source-1"]
    assert payload["representations"] == [
        {
            "representation": CANONICAL,
            "search_unicode_version": rules.get("search_unicode_version"),
            "search_rule_sha256": rules.get("search_rule_sha256"),
        }
    ]
    assert json.loads(settings.to_json()) == payload
    assert set(payload) == {
        "policy_version",
        "keyword_limit",
        "meaning_limit",
        "rrf_k",
        "keyword_weight",
        "meaning_weight",
        "result_limit",
        "representations",
        "manifest_id",
        "source_ids",
        "source_version_ids",
        "index_version_ids",
    }


def test_saved_generation_encoder_uses_recorded_runtime_settings(store):
    notebook, _, _, _, _, _ = seed(store, "rainfall", [1.0] + [0.0] * 383)
    profile = profiles()["bge-small-en"]
    with store._transaction() as connection:
        connection.execute(
            "INSERT INTO model_installations(manifest_id,profile_id,state,updated_at)"
            " VALUES(?,?,'installed',?)",
            (profile.identity, profile.id, utc_timestamp()),
        )
    calls = []

    class Session:
        def __init__(self, path, selected_profile, **options):
            assert path.name == profile.identity
            assert selected_profile.identity == profile.identity
            assert options["memory_arena"] is True
            assert options["stop_spinning"] is True
            assert options["openblas_threads"] == 1
            self.profile = selected_profile

        def __enter__(self):
            return self

        def embed(self, texts, **options):
            calls.append((texts, options))
            return [vector_bytes([1.0] + [0.0] * 383, profile.dimensions)]

        def __exit__(self, *_):
            calls.append("closed")

    service = QueryService(store, store.database.config.data_dir, session_factory=Session)
    encoded = service.encode_query_for_generation(
        manifest_id=profile.identity,
        representation=CANONICAL,
        query="rainfall",
        settings={
            "cpu_memory_arena": True,
            "idle_worker_policy": "stop-spinning-after-run-v1",
            "openblas_threads": 1,
        },
    )
    assert encoded.manifest_id == profile.identity
    assert encoded.vector == VECTOR
    assert calls[-1] == "closed"
    assert calls[0][0] == ["rainfall"]
    assert calls[0][1] == {"query": True, "timeout": 120}


def test_saved_generation_encoder_reports_embedding_failure(store):
    seed(store, "rainfall", [1.0] + [0.0] * 383)
    profile = profiles()["bge-small-en"]
    with store._transaction() as connection:
        connection.execute(
            "INSERT INTO model_installations(manifest_id,profile_id,state,updated_at)"
            " VALUES(?,?,'installed',?)",
            (profile.identity, profile.id, utc_timestamp()),
        )

    class Session:
        def __init__(self, *args, **kwargs):
            self.profile = profile

        def __enter__(self):
            return self

        def embed(self, texts, **options):
            raise EmbeddingFailure("embedding_worker_failed")

        def __exit__(self, *_):
            return None

    service = QueryService(store, store.database.config.data_dir, session_factory=Session)
    with pytest.raises(SearchFailure) as failure:
        service.encode_query_for_generation(
            manifest_id=profile.identity,
            representation=CANONICAL,
            query="rainfall",
            settings={},
        )
    assert failure.value.code == "embedding_worker_failed"


def test_saved_generation_encoder_requires_an_installed_model(store):
    seed(store, "rainfall", [1.0] + [0.0] * 383)
    profile = profiles()["bge-small-en"]
    service = QueryService(store, store.database.config.data_dir)
    with pytest.raises(SearchFailure) as failure:
        service.encode_query_for_generation(
            manifest_id=profile.identity,
            representation=CANONICAL,
            query="rainfall",
            settings={},
        )
    assert failure.value.code == "model_not_installed"
