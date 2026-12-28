"""M2.5 versioned answer generation, reference checks, support checks, and retries."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from collections.abc import Callable
from dataclasses import replace
from functools import wraps
from typing import Any

import httpx
import pytest
from pdf_fixtures import native_text_pdf
from test_import_expiry import publish_import
from test_replacement_safety import original as original
from test_replacement_safety import upload

from core.jobs.runner import PaidCallOutcomeUnknown
from core.persistence.database import Database, DatabaseConfig
from core.persistence.models import ChunkPassage, new_id, validate_id
from core.persistence.store import PersistenceStore
from core.providers.credentials import InMemoryCredentialStore
from core.providers.errors import ProviderFailure
from core.providers.gemini import GeminiClient
from core.providers.protocol import ProviderModelInfo
from core.providers.service import (
    DEFAULT_CHECKER_MODEL,
    DEFAULT_GENERATION_MODEL,
    ProviderService,
    ProviderSettingsUpdate,
)
from core.questions.answering import (
    ANSWER_INSTRUCTIONS,
    ANSWER_RENDERING_VERSION,
    ANSWER_SCHEMA_VERSION,
    CANDIDATE_ANSWER_JSON_SCHEMA,
    CAVEATS,
    CITATION_RETRY_INSTRUCTIONS,
    FORMAT_REPAIR_INSTRUCTIONS,
    NO_ANSWER_TEXT,
    REASON_CITATION_NOT_IN_EVIDENCE,
    REASON_INVALID_CITATION_RANGE,
    REASON_MALFORMED_CITATION,
    REASON_PARTIALLY_SUPPORTED_CLAIM,
    REASON_PASSAGE_NOT_FOUND,
    REASON_RANGE_OUTSIDE_EVIDENCE,
    REASON_SOURCE_NOT_SELECTED,
    REASON_SUPPORT_CHECK_FAILED,
    REASON_SUPPORT_CHECK_INVALID,
    REASON_UNSUPPORTED_CITATION,
    REASON_WRONG_SOURCE_VERSION,
    SUPPORT_CHECK_INSTRUCTIONS,
    SUPPORT_CHECK_JSON_SCHEMA,
    SUPPORT_LABELS,
    AnswerPayload,
    AnswerPayloadError,
    CandidateAnswerError,
    QuestionAnswerError,
    QuestionAnswerService,
    SupportCheckError,
    parse_answer_payload,
    parse_candidate_answer,
    parse_support_check,
)
from core.questions.budget import QuestionBudgetError
from core.questions.citations import SavedPassageRef
from core.questions.context import QuestionContextService
from core.questions.conversations import ConversationStore, QuestionNotRetrievable
from core.questions.execution import RunningQuestion
from core.questions.retrieval import RetrievalCandidate, RetrievalResult, RetrievalSettings
from core.questions.selection import SelectedPdf


def async_test(function):
    @wraps(function)
    def wrapper(*args, **kwargs):
        return asyncio.run(function(*args, **kwargs))

    return wrapper


@pytest.fixture
def store(tmp_path):
    database = Database(DatabaseConfig(tmp_path / "m2-5-answer"))
    database.initialize()
    return PersistenceStore(database)


def start_question(store, original):
    notebook, _, pdf = original
    questions = ConversationStore(store)
    conversation = questions.create_conversation(notebook, "Answer")
    conversation = questions.update_picker(
        notebook,
        conversation.id,
        expected_revision=conversation.picker_revision,
        source_ids=[pdf.item.source_id],
    )
    selected = SelectedPdf(pdf.item.source_id, pdf.item.source_version_id)
    owner = f"core-{new_id()}"
    attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="What does the PDF say?",
        picker_revision=conversation.picker_revision,
        selected=[selected],
    ).attempt
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    saved, selection = questions.load_attempt(notebook, conversation.id, attempt.id)
    report = store.load_extraction_report(pdf.extraction)
    passage = report.passages[0]
    running = RunningQuestion(
        saved,
        notebook,
        "What does the PDF say?",
        selection,
        questions,
    )
    return questions, notebook, conversation, attempt, running, pdf, passage


def passage_ref(pdf, passage, start=None, end=None):
    return SavedPassageRef(
        pdf.item.source_id,
        pdf.item.source_version_id,
        passage.id,
        (start, end) if start is not None and end is not None else None,
    )


def citation_json(reference: SavedPassageRef) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "source_id": reference.source_id,
        "source_version_id": reference.source_version_id,
        "passage_id": reference.passage_id,
    }
    if reference.text_range is not None:
        payload["text_range"] = list(reference.text_range)
    return payload


def claim_json(claim_id: str, text: str, *references: SavedPassageRef) -> dict[str, Any]:
    return {
        "claim_id": claim_id,
        "text": text,
        "citations": [citation_json(reference) for reference in references],
    }


def candidate_json(coverage: str, *claims: dict[str, Any]) -> str:
    return json.dumps(
        {
            "schema_version": ANSWER_SCHEMA_VERSION,
            "answer_coverage": coverage,
            "claims": list(claims),
        }
    )


def support_json(label: str) -> str:
    return json.dumps({"schema_version": 1, "support": label})


def retrieval_result(
    pdf,
    passage,
    *,
    mappings: tuple[tuple[int | None, int | None], ...] = ((None, None),),
    chunk_ids: tuple[str, ...] | None = None,
    text: str | None = None,
    source_id: str | None = None,
    source_version_id: str | None = None,
) -> RetrievalResult:
    source_id = source_id or pdf.item.source_id
    source_version_id = source_version_id or pdf.item.source_version_id
    if not mappings:
        candidate = RetrievalCandidate(
            source_id,
            source_version_id,
            pdf.index,
            new_id(),
            "manifest-1",
            passage.text if text is None else text,
            (),
            1,
            None,
            1.0,
        )
        candidates = (candidate,)
    else:
        ids = tuple(new_id() for _ in mappings) if chunk_ids is None else chunk_ids
        assert len(ids) == len(mappings)
        built: list[RetrievalCandidate] = []
        for chunk_id, (start, end) in zip(ids, mappings, strict=True):
            mapping = ChunkPassage(
                chunk_id,
                passage.id,
                pdf.index,
                source_id,
                source_version_id,
                pdf.extraction,
                0,
                start,
                end,
            )
            if start is None or end is None:
                candidate_text = passage.text
            else:
                candidate_text = passage.text[start:end]
            if text is not None and len(mappings) == 1:
                candidate_text = text
            built.append(
                RetrievalCandidate(
                    source_id,
                    source_version_id,
                    pdf.index,
                    chunk_id,
                    "manifest-1",
                    candidate_text,
                    (mapping,),
                    1,
                    None,
                    1.0,
                )
            )
        candidates = tuple(built)
    settings = RetrievalSettings(
        policy_version=1,
        keyword_limit=50,
        meaning_limit=50,
        rrf_k=60,
        keyword_weight=0.5,
        meaning_weight=0.5,
        result_limit=10,
        representations=(),
        manifest_id="manifest-1",
        source_ids=(pdf.item.source_id,),
        source_version_ids=(pdf.item.source_version_id,),
        index_version_ids=(pdf.index,),
    )
    return RetrievalResult(settings, candidates)


def multi_source_retrieval(*sources: tuple[Any, Any]) -> RetrievalResult:
    candidates: list[RetrievalCandidate] = []
    for pdf, passage in sources:
        chunk_id = new_id()
        mapping = ChunkPassage(
            chunk_id,
            passage.id,
            pdf.index,
            pdf.item.source_id,
            pdf.item.source_version_id,
            pdf.extraction,
            0,
            None,
            None,
        )
        candidates.append(
            RetrievalCandidate(
                pdf.item.source_id,
                pdf.item.source_version_id,
                pdf.index,
                chunk_id,
                "manifest-1",
                passage.text,
                (mapping,),
                1,
                None,
                1.0,
            )
        )
    settings = RetrievalSettings(
        policy_version=1,
        keyword_limit=50,
        meaning_limit=50,
        rrf_k=60,
        keyword_weight=0.5,
        meaning_weight=0.5,
        result_limit=10,
        representations=(),
        manifest_id="manifest-1",
        source_ids=tuple(pdf.item.source_id for pdf, _ in sources),
        source_version_ids=tuple(pdf.item.source_version_id for pdf, _ in sources),
        index_version_ids=tuple(pdf.index for pdf, _ in sources),
    )
    return RetrievalResult(settings, tuple(candidates))


def request_kind(instructions: str) -> str:
    if instructions.startswith("Format repair schema"):
        return "format_repair"
    if instructions.startswith("Claim support schema"):
        return "support_check"
    if "Citation retry schema" in instructions:
        return "citation_retry"
    if instructions.startswith("Answer schema"):
        return "generation"
    if instructions.startswith("Summarize older messages"):
        return "summary"
    return "other"


def interaction_response(text: str) -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "id": f"provider-{new_id()}",
            "status": "completed",
            "steps": [{"type": "model_output", "content": [{"type": "text", "text": text}]}],
            "usage": {
                "total_input_tokens": 11,
                "total_output_tokens": 7,
                "total_tokens": 18,
            },
        },
    )


def configured_provider(
    store: PersistenceStore,
    responder: Callable[[str, dict[str, Any], int], str | httpx.Response],
    *,
    context_limit: int = 10_000,
    token_counter: Callable[[str], int] | None = None,
    on_count: Callable[[dict[str, Any]], None] | None = None,
) -> tuple[ProviderService, list[dict[str, Any]]]:
    credentials = InMemoryCredentialStore()
    requests: list[dict[str, Any]] = []
    interactions = {"count": 0}
    counter = token_counter or (lambda text: len(text.split()))

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path.endswith("/models"):
            return httpx.Response(
                200,
                json={
                    "models": [
                        {
                            "name": f"models/{DEFAULT_GENERATION_MODEL}",
                            "supportedGenerationMethods": ["generateContent"],
                            "inputTokenLimit": context_limit,
                            "outputTokenLimit": 65_536,
                        },
                        {
                            "name": f"models/{DEFAULT_CHECKER_MODEL}",
                            "supportedGenerationMethods": ["generateContent"],
                            "inputTokenLimit": context_limit,
                            "outputTokenLimit": 32_768,
                        },
                    ]
                },
            )
        if request.url.path.endswith(":countTokens"):
            body = json.loads(request.content)["generateContentRequest"]
            if on_count is not None:
                on_count(body)
            sections = [part["text"] for part in body["contents"][0]["parts"]]
            instruction = body.get("systemInstruction")
            if instruction is not None:
                sections.insert(0, instruction["parts"][0]["text"])
            return httpx.Response(200, json={"totalTokens": counter("\n\n".join(sections))})
        if request.url.path.endswith("/interactions"):
            body = json.loads(request.content)
            instructions = body["system_instruction"]
            kind = request_kind(instructions)
            interactions["count"] += 1
            requests.append(
                {
                    "kind": kind,
                    "instructions": instructions,
                    "input": body["input"],
                    "model": body["model"],
                    "max_output_tokens": body["generation_config"]["max_output_tokens"],
                    "schema": body.get("response_format", {}).get("schema"),
                }
            )
            outcome = responder(kind, body, interactions["count"])
            if isinstance(outcome, httpx.Response):
                return outcome
            return interaction_response(outcome)
        raise AssertionError(request.url.path)

    service = ProviderService(
        store,
        credentials,
        client_factory=lambda key: GeminiClient(key, transport=httpx.MockTransport(handler)),
    )
    service.save(
        ProviderSettingsUpdate(
            generation_model=DEFAULT_GENERATION_MODEL,
            checker_model=DEFAULT_CHECKER_MODEL,
            free_tier_acknowledged=True,
        ),
        api_key="fixture-key",
    )
    store.replace_provider_model_catalog_info(
        "google-gemini",
        (
            ProviderModelInfo(DEFAULT_GENERATION_MODEL, context_limit, 65_536),
            ProviderModelInfo(DEFAULT_CHECKER_MODEL, context_limit, 32_768),
        ),
    )
    return service, requests


def update_provider_policy(store: PersistenceStore, call_type: str, *, attempts: int) -> None:
    settings = store.load_provider_settings("google-gemini")
    assert settings is not None
    policies = dict(settings.call_policies)
    existing = policies.get(call_type)
    policy = dict(existing) if isinstance(existing, dict) else {}
    policy["attempts"] = attempts
    policies[call_type] = policy
    store.save_provider_settings(replace(settings, call_policies=policies))


def failure_rows(store: PersistenceStore) -> list[dict[str, Any]]:
    with store.database.connect() as connection:
        rows = connection.execute(
            """SELECT attempt_id,candidate_answer_id,claim_id,check_number,reason_code,
                      references_json,created_at
               FROM qa_citation_check_failures
               ORDER BY check_number,candidate_answer_id,claim_id"""
        ).fetchall()
    return [dict(row) for row in rows]


def answer_count(store: PersistenceStore) -> int:
    with store.database.connect() as connection:
        return connection.execute("SELECT count(*) FROM qa_answers").fetchone()[0]


def test_candidate_answer_schema_is_strict_and_versioned():
    reference = SavedPassageRef("source-1", "version-1", "passage-1", (2, 5))
    valid = parse_candidate_answer(
        candidate_json("full", claim_json("c1", "A factual claim.", reference))
    )
    assert valid.schema_version == ANSWER_SCHEMA_VERSION
    assert valid.answer_coverage == "full"
    assert valid.claims[0].claim_id == "c1"
    assert valid.claims[0].citations == (reference,)
    assert valid.to_payload()["claims"][0]["citations"][0]["text_range"] == [2, 5]
    assert parse_candidate_answer(candidate_json("no_answer")).claims == ()

    invalid = (
        "not json",
        "[]",
        json.dumps({"schema_version": 1, "answer_coverage": "no_answer"}),
        json.dumps(
            {
                "schema_version": 1,
                "answer_coverage": "no_answer",
                "claims": [],
                "answer": "Unchecked prose",
            }
        ),
        json.dumps({"schema_version": 2, "answer_coverage": "no_answer", "claims": []}),
        json.dumps({"schema_version": True, "answer_coverage": "no_answer", "claims": []}),
        json.dumps({"schema_version": 1, "answer_coverage": "none", "claims": []}),
        candidate_json("full"),
        candidate_json("partial"),
        candidate_json("no_answer", claim_json("c1", "Claim.", reference)),
        candidate_json("full", claim_json("", "Claim.", reference)),
        candidate_json(
            "full",
            claim_json("c1", "Claim one.", reference),
            claim_json("c1", "Claim two.", reference),
        ),
        candidate_json(
            "full",
            claim_json("c1", "", reference),
        ),
        json.dumps(
            {
                "schema_version": 1,
                "answer_coverage": "full",
                "claims": [{"claim_id": "c1", "text": "Claim.", "citations": []}],
            }
        ),
        json.dumps(
            {
                "schema_version": 1,
                "answer_coverage": "full",
                "claims": [
                    {
                        "claim_id": "c1",
                        "text": "Claim.",
                        "citations": [
                            {
                                "source_id": "source-1",
                                "source_version_id": "version-1",
                                "passage_id": "passage-1",
                                "text_range": [1],
                            }
                        ],
                    }
                ],
            }
        ),
        json.dumps(
            {
                "schema_version": 1,
                "answer_coverage": "full",
                "claims": [
                    {
                        "claim_id": "c1",
                        "text": "Claim.",
                        "citations": [
                            {
                                "source_id": "source-1",
                                "source_version_id": "version-1",
                                "passage_id": "passage-1",
                                "text_range": None,
                            }
                        ],
                    }
                ],
            }
        ),
        candidate_json(
            "full",
            {
                "claim_id": "c1",
                "text": "Claim.",
                "citations": [
                    {
                        "source_id": "source-1",
                        "source_version_id": "version-1",
                        "passage_id": "passage-1",
                        "extra": True,
                    }
                ],
            },
        ),
    )
    for payload in invalid:
        with pytest.raises(CandidateAnswerError):
            parse_candidate_answer(payload)
    assert CANDIDATE_ANSWER_JSON_SCHEMA["additionalProperties"] is False
    claim_schema = CANDIDATE_ANSWER_JSON_SCHEMA["properties"]["claims"]["items"]
    assert claim_schema["additionalProperties"] is False
    assert "answer" not in CANDIDATE_ANSWER_JSON_SCHEMA["properties"]


def test_answer_payload_round_trip_rejects_unsupported_versions_and_corruption():
    references = (SavedPassageRef("source-1", "version-1", "passage-1", (0, 4)),)
    claims = (
        {
            "claim_id": "c1",
            "text": "First claim.",
            "support": "fully_supported",
            "citations": [citation_json(references[0])],
        },
        {
            "claim_id": "c2",
            "text": "Second claim.",
            "support": "conflicting",
            "citations": [citation_json(references[0])],
        },
    )
    raw = {
        "schema_version": 1,
        "rendering_version": 1,
        "answer_coverage": "full",
        "answer": "First claim. Second claim.",
        "claims": claims,
        "caveats": [CAVEATS["source_conflicts"]],
        "source_conflicts": [
            {
                "claim_id": "c2",
                "text": "Second claim.",
                "citations": [citation_json(references[0])],
            }
        ],
    }
    payload = parse_answer_payload(json.dumps(raw))
    assert AnswerPayload.from_json(payload.to_json()) == payload
    assert payload.claims[0].support == "fully_supported"
    assert payload.source_conflicts[0].claim_id == "c2"

    claim_citation_extra = json.loads(json.dumps(raw))
    claim_citation_extra["claims"][0]["citations"][0]["extra"] = True
    conflict_citation_extra = json.loads(json.dumps(raw))
    conflict_citation_extra["source_conflicts"][0]["citations"][0]["extra"] = True
    missing_conflict = {
        "schema_version": 1,
        "rendering_version": 1,
        "answer_coverage": "full",
        "answer": "First claim.",
        "claims": [{**claims[0], "support": "conflicting"}],
        "caveats": [],
        "source_conflicts": [],
    }
    invalid = (
        {**raw, "schema_version": 2},
        {**raw, "rendering_version": 2},
        {**raw, "answer": "Copied unchecked prose."},
        {**raw, "claims": [{**claims[0], "support": "unsupported"}, claims[1]]},
        {**raw, "claims": [claims[0]], "source_conflicts": raw["source_conflicts"]},
        {**raw, "extra": True},
        {**raw, "answer_coverage": "no_answer"},
        claim_citation_extra,
        conflict_citation_extra,
        missing_conflict,
    )
    for index, value in enumerate(invalid):
        with pytest.raises(AnswerPayloadError) as error:
            AnswerPayload.from_payload(value)
        if index == 0:
            assert error.value.code == "unsupported_answer_schema"
        elif index == 1:
            assert error.value.code == "unsupported_rendering_version"
        else:
            assert error.value.code == "answer_payload_invalid"


def test_support_check_schema_accepts_only_the_four_labels():
    for label in SUPPORT_LABELS:
        assert parse_support_check(support_json(label)) == label
    for invalid in (
        "not json",
        json.dumps({"schema_version": 1, "support": "fully_supported", "explanation": "x"}),
        json.dumps({"schema_version": 2, "support": "fully_supported"}),
        json.dumps({"schema_version": 1, "support": "maybe"}),
    ):
        with pytest.raises(SupportCheckError):
            parse_support_check(invalid)
    assert SUPPORT_CHECK_JSON_SCHEMA["additionalProperties"] is False


@async_test
async def test_generation_budget_failure_prevents_provider_call_and_save(store, original):
    questions, _, _, _, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)

    def responder(kind, _body, _number):
        raise AssertionError(kind)

    provider, requests = configured_provider(
        store, responder, context_limit=100, token_counter=lambda _text: 1000
    )
    with pytest.raises(QuestionBudgetError) as failure:
        await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    assert failure.value.code == "budget_exceeded"
    assert requests == []
    assert provider.usage() == ()
    assert answer_count(store) == 0


@async_test
async def test_answer_packed_rechecks_request_budget_for_candidate_schema(store, original):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)

    def token_counter(text: str) -> int:
        return 10_000 if "additionalProperties" in text else 10

    def fail_responder(kind, _body, _number):
        raise AssertionError(kind)

    provider, requests = configured_provider(
        store,
        fail_responder,
        context_limit=3_000,
        token_counter=token_counter,
    )
    context = QuestionContextService(questions, provider)
    packed = await context.assemble(
        running.notebook_id,
        running.attempt.conversation_id,
        running.attempt.id,
        owner_instance_id=running.attempt.owner_instance_id,
        question_text=running.text,
        retrieval=retrieval,
        instructions=ANSWER_INSTRUCTIONS,
        schema=None,
        call_type="generation",
    )
    assert packed.budget.fits is True
    service = QuestionAnswerService(questions, provider, context=context)
    with pytest.raises(QuestionBudgetError) as failure:
        await service.answer_packed(running, packed)
    assert failure.value.code == "budget_exceeded"
    assert requests == []
    assert provider.usage() == ()
    assert answer_count(store) == 0
    assert not questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    ).generation_started

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("no_answer")
        raise AssertionError(kind)

    normal_provider, normal_requests = configured_provider(store, responder)
    normal_context = QuestionContextService(questions, normal_provider)
    exact = await normal_context.assemble(
        running.notebook_id,
        running.attempt.conversation_id,
        running.attempt.id,
        owner_instance_id=running.attempt.owner_instance_id,
        question_text=running.text,
        retrieval=retrieval,
        instructions=ANSWER_INSTRUCTIONS,
        schema=CANDIDATE_ANSWER_JSON_SCHEMA,
        call_type="generation",
    )
    checked = await QuestionAnswerService(
        questions, normal_provider, context=normal_context
    ).answer_packed(running, exact)
    assert AnswerPayload.from_json(checked.payload_json).answer_coverage == "no_answer"
    assert [request["kind"] for request in normal_requests] == ["generation"]


@pytest.mark.parametrize("invalidation", ["stop", "source_trash", "callback"])
@async_test
async def test_answer_packed_blocks_budget_preflight_after_invalidation(
    store, original, invalidation
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    count_requests: list[dict[str, Any]] = []

    def responder(kind, _body, _number):
        raise AssertionError(kind)

    provider, interactions = configured_provider(
        store,
        responder,
        on_count=lambda body: count_requests.append(body),
    )
    context = QuestionContextService(questions, provider)
    packed = await context.assemble(
        running.notebook_id,
        running.attempt.conversation_id,
        running.attempt.id,
        owner_instance_id=running.attempt.owner_instance_id,
        question_text=running.text,
        retrieval=retrieval,
        instructions=ANSWER_INSTRUCTIONS,
        schema=CANDIDATE_ANSWER_JSON_SCHEMA,
        call_type="generation",
    )
    baseline = len(count_requests)
    stopped = {"value": False}
    if invalidation == "stop":
        assert (
            questions.stop_attempt(
                running.notebook_id,
                running.attempt.conversation_id,
                attempt.id,
            ).status
            == "stopped"
        )
    elif invalidation == "source_trash":
        store.trash_source(pdf.item.source_id, "2099-01-01T00:00:00.000000Z")
    else:
        stopped["value"] = True
    service = QuestionAnswerService(questions, provider, context=context)
    if invalidation == "callback":
        with pytest.raises(asyncio.CancelledError):
            await service.answer_packed(
                running,
                packed,
                should_stop=lambda: stopped["value"],
            )
    else:
        with pytest.raises(QuestionNotRetrievable):
            await service.answer_packed(running, packed)
    assert len(count_requests) == baseline
    assert interactions == []
    assert provider.usage() == ()
    assert not questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    ).generation_started
    assert answer_count(store) == 0


@async_test
async def test_full_answer_checks_support_and_handoff_records_exact_dependencies(store, original):
    questions, notebook, conversation, attempt, running, pdf, passage = start_question(
        store, original
    )
    start, split = 0, min(20, len(passage.text))
    end = min(len(passage.text), split + 20)
    cited = passage_ref(pdf, passage, start, split)
    retrieval = retrieval_result(
        pdf,
        passage,
        mappings=((start, split), (split, end)),
    )
    uncited_text = passage.text[split:end]
    claim_text = "The original rainfall evidence survives."

    def responder(kind, body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", claim_text, cited))
        if kind == "support_check":
            return support_json("fully_supported")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    checked = await service.answer_question(running, retrieval)

    assert [request["kind"] for request in requests] == ["generation", "support_check"]
    generation, support = requests
    assert generation["model"] == DEFAULT_GENERATION_MODEL
    assert generation["max_output_tokens"] == 1024
    assert generation["schema"] == CANDIDATE_ANSWER_JSON_SCHEMA
    assert pdf.item.source_id in generation["input"]
    assert pdf.item.source_version_id in generation["input"]
    assert support["model"] == DEFAULT_CHECKER_MODEL
    assert support["max_output_tokens"] == 512
    assert claim_text in support["input"]
    assert passage.text[start:split] in support["input"]
    assert uncited_text not in support["input"]

    assert checked.attempt_id == attempt.id
    assert checked.schema_version == ANSWER_SCHEMA_VERSION
    assert checked.rendering_version == ANSWER_RENDERING_VERSION
    assert checked.citations == (cited,)
    assert checked.retrieval_settings_json == retrieval.settings.to_json()
    payload = AnswerPayload.from_json(checked.payload_json)
    assert payload.answer_coverage == "full"
    assert payload.answer == claim_text
    assert payload.claims[0].support == "fully_supported"
    assert payload.claims[0].citations == (cited,)
    assert payload.caveats == ()
    assert payload.source_conflicts == ()
    assert answer_count(store) == 0

    usage = provider.usage()
    assert {row.call_type for row in usage} == {"generation", "support_check"}
    assert {row.parent_request_id for row in usage} == {attempt.id}
    assert {row.outcome for row in usage} == {"completed"}
    support_usage = next(row for row in usage if row.call_type == "support_check")
    assert support_usage.model == DEFAULT_CHECKER_MODEL

    saved = questions.complete_checked_answer(
        notebook,
        conversation.id,
        owner_instance_id=attempt.owner_instance_id,
        answer=checked,
    )
    assert saved is not None
    assert answer_count(store) == 1
    with store.database.connect() as connection:
        used = connection.execute(
            "SELECT source_id,source_version_id FROM qa_used_versions WHERE attempt_id=?",
            (attempt.id,),
        ).fetchall()
        assert {(row[0], row[1]) for row in used} == {
            (pdf.item.source_id, pdf.item.source_version_id)
        }
        checked_passages = connection.execute(
            """SELECT passage_id,ranges_json FROM qa_checked_passages WHERE attempt_id=?""",
            (attempt.id,),
        ).fetchall()
        assert len(checked_passages) == 1
        assert checked_passages[0]["passage_id"] == passage.id
        assert json.loads(checked_passages[0]["ranges_json"]) == [
            [start, split],
            [split, end],
        ]
        citation_rows = connection.execute(
            """SELECT source_id,source_version_id,passage_id,start_offset,end_offset
               FROM qa_answer_citations ORDER BY ordinal"""
        ).fetchall()
        assert [tuple(row) for row in citation_rows] == [
            (
                pdf.item.source_id,
                pdf.item.source_version_id,
                passage.id,
                start,
                split,
            )
        ]


@async_test
async def test_valid_no_answer_saves_without_support_calls(store, original):
    questions, notebook, conversation, attempt, running, pdf, passage = start_question(
        store, original
    )
    retrieval = retrieval_result(pdf, passage)

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("no_answer")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    checked = await service.answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == ["generation"]
    payload = AnswerPayload.from_json(checked.payload_json)
    assert payload.answer_coverage == "no_answer"
    assert NO_ANSWER_TEXT == "I couldn't find enough evidence to give a checked answer."
    assert payload.answer == NO_ANSWER_TEXT
    assert payload.claims == ()
    assert payload.caveats == (CAVEATS["no_answer"],)
    assert checked.citations == ()
    assert questions.load_attempt_status(notebook, conversation.id, attempt.id).checking_started
    saved = questions.complete_checked_answer(
        notebook,
        conversation.id,
        owner_instance_id=attempt.owner_instance_id,
        answer=checked,
    )
    assert saved is not None
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_answer_citations").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_checked_passages").fetchone()[0] == 1


@async_test
async def test_one_format_repair_call_repairs_malformed_generation(store, original):
    questions, notebook, conversation, attempt, running, pdf, passage = start_question(
        store, original
    )
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)
    claim_text = "Format repair preserves the claim."

    def responder(kind, _body, _number):
        if kind == "generation":
            return "not json"
        if kind == "format_repair":
            return candidate_json("full", claim_json("c1", claim_text, cited))
        if kind == "support_check":
            return support_json("fully_supported")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    checked = await service.answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == [
        "generation",
        "format_repair",
        "support_check",
    ]
    repair = requests[1]
    assert "not json" in repair["input"]
    assert "validation errors" in repair["input"].lower()
    assert passage.text not in repair["input"]
    assert repair["model"] == DEFAULT_GENERATION_MODEL
    assert repair["max_output_tokens"] == 1024
    assert AnswerPayload.from_json(checked.payload_json).claims[0].text == claim_text
    assert {row.call_type for row in provider.usage()} == {
        "generation",
        "format_repair",
        "support_check",
    }
    saved = questions.complete_checked_answer(
        notebook,
        conversation.id,
        owner_instance_id=attempt.owner_instance_id,
        answer=checked,
    )
    assert saved is not None


@async_test
async def test_still_malformed_repaired_answer_fails_clearly_without_checks_or_save(
    store, original
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    repair_calls = {"count": 0}

    def responder(kind, _body, _number):
        if kind == "generation":
            return "not json"
        if kind == "format_repair":
            repair_calls["count"] += 1
            return "still not json"
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    with pytest.raises(QuestionAnswerError) as failure:
        await service.answer_question(running, retrieval)
    assert failure.value.code == "answer_format_invalid"
    assert [request["kind"] for request in requests] == ["generation", "format_repair"]
    assert repair_calls["count"] == 1
    assert not questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    ).checking_started
    assert failure_rows(store) == []
    assert answer_count(store) == 0
    assert {row.call_type for row in provider.usage()} == {"generation", "format_repair"}


@pytest.mark.parametrize(
    ("citation_mode", "expected_reason"),
    [
        ("missing_passage", REASON_PASSAGE_NOT_FOUND),
        ("wrong_version", REASON_WRONG_SOURCE_VERSION),
        ("missing_source", REASON_SOURCE_NOT_SELECTED),
        ("outside_evidence", REASON_CITATION_NOT_IN_EVIDENCE),
        ("range_outside_mapping", REASON_RANGE_OUTSIDE_EVIDENCE),
        ("missing_range", REASON_RANGE_OUTSIDE_EVIDENCE),
        ("reversed_range", REASON_INVALID_CITATION_RANGE),
        ("range_past_quote", REASON_INVALID_CITATION_RANGE),
        ("malformed_id", REASON_MALFORMED_CITATION),
        ("chunk_as_passage", REASON_PASSAGE_NOT_FOUND),
    ],
)
@async_test
async def test_invalid_reference_fails_deterministic_check_without_support_call(
    store, original, citation_mode, expected_reason
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    chunk_id = new_id()
    mapping = (0, min(10, len(passage.text)))
    retrieval = retrieval_result(pdf, passage, mappings=(mapping,), chunk_ids=(chunk_id,))
    citation = passage_ref(pdf, passage, *mapping)
    if citation_mode == "missing_passage":
        citation = replace(citation, passage_id=new_id())
    elif citation_mode == "wrong_version":
        citation = replace(citation, source_version_id=new_id())
    elif citation_mode == "missing_source":
        citation = SavedPassageRef(new_id(), new_id(), passage.id)
    elif citation_mode == "outside_evidence":
        retrieval = retrieval_result(pdf, passage, mappings=(), chunk_ids=())
        citation = passage_ref(pdf, passage)
    elif citation_mode == "range_outside_mapping":
        citation = passage_ref(pdf, passage, 5, min(15, len(passage.text)))
    elif citation_mode == "missing_range":
        citation = passage_ref(pdf, passage)
    elif citation_mode == "reversed_range":
        citation = passage_ref(pdf, passage, 8, 3)
    elif citation_mode == "range_past_quote":
        citation = passage_ref(pdf, passage, 0, len(passage.text) + 1)
    elif citation_mode == "malformed_id":
        citation = replace(citation, source_id="not-a-uuid")
    elif citation_mode == "chunk_as_passage":
        citation = replace(citation, passage_id=chunk_id)

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Failed claim.", citation))
        if kind == "citation_retry":
            return candidate_json("no_answer")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    checked = await service.answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == ["generation", "citation_retry"]
    assert not any(request["kind"] == "support_check" for request in requests)
    rows = failure_rows(store)
    assert len(rows) == 1
    row = rows[0]
    assert row["attempt_id"] == attempt.id
    assert row["claim_id"] == "c1"
    assert row["check_number"] == 1
    assert row["reason_code"] == expected_reason
    assert validate_id(row["candidate_answer_id"]) == row["candidate_answer_id"]
    assert json.loads(row["references_json"]) == [
        {
            "source_id": citation.source_id,
            "source_version_id": citation.source_version_id,
            "passage_id": citation.passage_id,
        }
    ]
    assert AnswerPayload.from_json(checked.payload_json).answer_coverage == "no_answer"
    assert answer_count(store) == 0


@async_test
async def test_known_reference_failures_are_recorded_before_malformed_checker(
    store,
    original,
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    valid_citation = passage_ref(pdf, passage)
    missing_citation = replace(valid_citation, passage_id=new_id())

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json(
                "full",
                claim_json("c1", "Valid reference.", valid_citation),
                claim_json("c2", "Missing reference.", missing_citation),
            )
        if kind == "support_check":
            return "not json"
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    with pytest.raises(SupportCheckError):
        await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == ["generation", "support_check"]
    assert "citation_retry" not in {row.call_type for row in provider.usage()}
    rows = failure_rows(store)
    assert {(row["claim_id"], row["reason_code"]) for row in rows} == {
        ("c1", REASON_SUPPORT_CHECK_INVALID),
        ("c2", REASON_PASSAGE_NOT_FOUND),
    }
    assert {row["check_number"] for row in rows} == {1}
    assert {row["attempt_id"] for row in rows} == {attempt.id}
    assert answer_count(store) == 0


@async_test
async def test_support_check_preserves_conflicting_sources_and_uses_only_cited_text(
    store, original
):
    questions, _, _, _, running, pdf, passage = start_question(store, original)
    cited_range = (0, min(6, len(passage.text)))
    cited = passage_ref(pdf, passage, *cited_range)
    uncited_range = (min(10, len(passage.text) - 1), min(16, len(passage.text)))
    retrieval = retrieval_result(pdf, passage, mappings=(cited_range, uncited_range))
    uncited_text = passage.text[uncited_range[0] : uncited_range[1]]

    def responder(kind, body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "A conflicting claim.", cited))
        if kind == "support_check":
            assert "Claim:\nA conflicting claim." in body["input"]
            assert passage.text[cited_range[0] : cited_range[1]] in body["input"]
            assert uncited_text not in body["input"]
            return support_json("conflicting")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    checked = await service.answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == ["generation", "support_check"]
    payload = AnswerPayload.from_json(checked.payload_json)
    assert payload.answer_coverage == "full"
    assert payload.claims[0].support == "conflicting"
    assert len(payload.source_conflicts) == 1
    assert payload.source_conflicts[0].claim_id == "c1"
    assert payload.source_conflicts[0].text == "A conflicting claim."
    assert CAVEATS["source_conflicts"] in payload.caveats
    assert "Conversation state" not in requests[1]["input"]


@async_test
async def test_two_pdfs_conflicting_claim_preserves_both_citations(store, original):
    notebook, client, first_pdf = original
    second_content = native_text_pdf("A second source says the opposite about the result.")
    second_pdf = publish_import(store, upload(client, notebook, second_content), second_content)
    questions = ConversationStore(store)
    conversation = questions.create_conversation(notebook, "Two PDFs")
    conversation = questions.update_picker(
        notebook,
        conversation.id,
        expected_revision=conversation.picker_revision,
        source_ids=[first_pdf.item.source_id, second_pdf.item.source_id],
    )
    owner = f"core-{new_id()}"
    selected = [
        SelectedPdf(first_pdf.item.source_id, first_pdf.item.source_version_id),
        SelectedPdf(second_pdf.item.source_id, second_pdf.item.source_version_id),
    ]
    attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="Do the two PDFs agree?",
        picker_revision=conversation.picker_revision,
        selected=selected,
    ).attempt
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    saved, selection = questions.load_attempt(notebook, conversation.id, attempt.id)
    running = RunningQuestion(saved, notebook, "Do the two PDFs agree?", selection, questions)
    first_passage = store.load_extraction_report(first_pdf.extraction).passages[0]
    second_passage = store.load_extraction_report(second_pdf.extraction).passages[0]
    first_ref = SavedPassageRef(
        first_pdf.item.source_id,
        first_pdf.item.source_version_id,
        first_passage.id,
    )
    second_ref = SavedPassageRef(
        second_pdf.item.source_id,
        second_pdf.item.source_version_id,
        second_passage.id,
    )
    retrieval = multi_source_retrieval(
        (first_pdf, first_passage),
        (second_pdf, second_passage),
    )

    def responder(kind, body, _number):
        if kind == "generation":
            assert first_passage.text in body["input"]
            assert second_passage.text in body["input"]
            return candidate_json(
                "full",
                claim_json("c1", "The two sources disagree.", first_ref, second_ref),
            )
        if kind == "support_check":
            assert first_passage.text in body["input"]
            assert second_passage.text in body["input"]
            return support_json("conflicting")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    checked = await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == ["generation", "support_check"]
    payload = AnswerPayload.from_json(checked.payload_json)
    assert payload.claims[0].support == "conflicting"
    assert payload.claims[0].citations == (first_ref, second_ref)
    assert len(payload.source_conflicts) == 1
    assert payload.source_conflicts[0].citations == (first_ref, second_ref)
    assert checked.citations == (first_ref, second_ref)
    saved_answer = questions.complete_checked_answer(
        notebook,
        conversation.id,
        owner_instance_id=owner,
        answer=checked,
    )
    assert saved_answer is not None
    with store.database.connect() as connection:
        citation_rows = connection.execute(
            """SELECT source_id,source_version_id,passage_id,start_offset,end_offset
               FROM qa_answer_citations ORDER BY ordinal"""
        ).fetchall()
        assert [tuple(row) for row in citation_rows] == [
            (first_ref.source_id, first_ref.source_version_id, first_ref.passage_id, None, None),
            (
                second_ref.source_id,
                second_ref.source_version_id,
                second_ref.passage_id,
                None,
                None,
            ),
        ]
        used = connection.execute(
            "SELECT source_id,source_version_id FROM qa_used_versions WHERE attempt_id=?",
            (attempt.id,),
        ).fetchall()
        assert {(row[0], row[1]) for row in used} == {
            (first_ref.source_id, first_ref.source_version_id),
            (second_ref.source_id, second_ref.source_version_id),
        }


@async_test
async def test_support_check_binds_checked_checker_model_after_settings_switch(store, original):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)
    switched = {"value": False}
    provider_ref: dict[str, ProviderService] = {}
    model = "gemini-3.6-flash"

    def on_count(body):
        instruction = body.get("systemInstruction", {})
        parts = instruction.get("parts", [])
        if switched["value"] or not parts:
            return
        if not parts[0].get("text", "").startswith("Claim support schema"):
            return
        switched["value"] = True
        provider_ref["service"].save(
            ProviderSettingsUpdate(
                generation_model=DEFAULT_GENERATION_MODEL,
                checker_model=model,
                free_tier_acknowledged=True,
                output_token_allowance=256,
            )
        )

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Checked claim.", cited))
        if kind == "support_check":
            return support_json("fully_supported")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder, on_count=on_count)
    provider_ref["service"] = provider
    store.replace_provider_model_catalog_info(
        "google-gemini",
        (
            ProviderModelInfo(DEFAULT_GENERATION_MODEL, 10_000, 65_536),
            ProviderModelInfo(DEFAULT_CHECKER_MODEL, 10_000, 32_768),
            ProviderModelInfo(model, 10_000, 32_768),
        ),
    )
    service = QuestionAnswerService(questions, provider)
    checked = await service.answer_question(running, retrieval)
    assert switched["value"] is True
    support_request = next(request for request in requests if request["kind"] == "support_check")
    assert support_request["model"] == DEFAULT_CHECKER_MODEL
    assert support_request["max_output_tokens"] == 512
    support_usage = next(row for row in provider.usage() if row.call_type == "support_check")
    assert support_usage.model == DEFAULT_CHECKER_MODEL
    assert AnswerPayload.from_json(checked.payload_json).claims[0].support == "fully_supported"
    assert attempt.id


@async_test
async def test_all_stage_calls_bind_checked_models_and_allowances_after_settings_switch(
    store, original
):
    questions, _, _, _, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)
    switched = {"generation": False, "checker": False}
    provider_ref: dict[str, ProviderService] = {}
    new_generation = "gemini-4-hydrogen"
    new_checker = "gemini-3.6-flash"

    def on_count(body):
        instruction = body.get("systemInstruction", {})
        parts = instruction.get("parts", [])
        if not parts:
            return
        text = parts[0].get("text", "")
        if text.startswith("Answer schema") and not switched["generation"]:
            switched["generation"] = True
            provider_ref["service"].save(
                ProviderSettingsUpdate(
                    generation_model=new_generation,
                    checker_model=DEFAULT_CHECKER_MODEL,
                    free_tier_acknowledged=True,
                    output_token_allowance=256,
                )
            )
        elif text.startswith("Claim support schema") and not switched["checker"]:
            switched["checker"] = True
            provider_ref["service"].save(
                ProviderSettingsUpdate(
                    generation_model=new_generation,
                    checker_model=new_checker,
                    free_tier_acknowledged=True,
                    output_token_allowance=256,
                )
            )

    def responder(kind, _body, _number):
        if kind == "generation":
            return "malformed"
        if kind == "format_repair":
            return candidate_json("full", claim_json("c1", "Repaired claim.", cited))
        if kind == "support_check":
            return support_json("fully_supported")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder, on_count=on_count)
    provider_ref["service"] = provider
    store.replace_provider_model_catalog_info(
        "google-gemini",
        (
            ProviderModelInfo(DEFAULT_GENERATION_MODEL, 10_000, 65_536),
            ProviderModelInfo(DEFAULT_CHECKER_MODEL, 10_000, 32_768),
            ProviderModelInfo(new_generation, 10_000, 65_536),
            ProviderModelInfo(new_checker, 10_000, 32_768),
        ),
    )
    service = QuestionAnswerService(questions, provider)
    await service.answer_question(running, retrieval)
    by_kind = {request["kind"]: request for request in requests}
    assert by_kind["generation"]["model"] == DEFAULT_GENERATION_MODEL
    assert by_kind["generation"]["max_output_tokens"] == 1024
    assert by_kind["format_repair"]["model"] == new_generation
    assert by_kind["format_repair"]["max_output_tokens"] == 256
    assert by_kind["support_check"]["model"] == DEFAULT_CHECKER_MODEL
    assert by_kind["support_check"]["max_output_tokens"] == 256
    assert switched == {"generation": True, "checker": True}
    usage = {row.call_type: row for row in provider.usage()}
    assert usage["generation"].model == DEFAULT_GENERATION_MODEL
    assert usage["format_repair"].model == new_generation
    assert usage["support_check"].model == DEFAULT_CHECKER_MODEL


@pytest.mark.parametrize("mode", ["malformed", "provider_failure", "unknown"])
@async_test
async def test_checker_failure_fails_closed_and_records_attempted_failure(
    store, original, caplog, mode
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Checked claim.", cited))
        if kind == "support_check":
            if mode == "malformed":
                return "not json"
            if mode == "provider_failure":
                return httpx.Response(400, json={"error": {"message": "bad request"}})
            raise httpx.ReadTimeout("controlled timeout")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    caplog.set_level(logging.DEBUG)
    if mode == "malformed":
        with pytest.raises(SupportCheckError) as failure:
            await service.answer_question(running, retrieval)
        assert failure.value.code == "support_check_invalid"
        expected_reason = REASON_SUPPORT_CHECK_INVALID
        expected_usage_outcome = "completed"
    elif mode == "provider_failure":
        with pytest.raises(ProviderFailure):
            await service.answer_question(running, retrieval)
        expected_reason = REASON_SUPPORT_CHECK_FAILED
        expected_usage_outcome = "failed"
    else:
        with pytest.raises(PaidCallOutcomeUnknown):
            await service.answer_question(running, retrieval)
        expected_reason = REASON_SUPPORT_CHECK_FAILED
        expected_usage_outcome = "unknown"
    assert [request["kind"] for request in requests] == ["generation", "support_check"]
    rows = failure_rows(store)
    assert len(rows) == 1
    assert rows[0]["claim_id"] == "c1"
    assert rows[0]["check_number"] == 1
    assert rows[0]["reason_code"] == expected_reason
    assert rows[0]["attempt_id"] == attempt.id
    support_usage = next(row for row in provider.usage() if row.call_type == "support_check")
    assert support_usage.outcome == expected_usage_outcome
    assert answer_count(store) == 0
    assert "Original rainfall evidence" not in caplog.text
    assert "fixture-key" not in caplog.text


@async_test
async def test_support_check_retries_only_after_initial_failure_and_preserves_partial_and_conflict(
    store, original
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited_a = passage_ref(pdf, passage, 0, min(10, len(passage.text)))
    cited_b = passage_ref(pdf, passage, min(10, len(passage.text)), len(passage.text))
    initial_citation = passage_ref(pdf, passage, 0, min(5, len(passage.text)))
    initial_text = "Initial unsupported claim."
    retry_texts = {
        "Kept full claim.": "fully_supported",
        "Kept partial claim.": "partially_supported",
        "Removed unsupported claim.": "unsupported",
        "Kept conflicting claim.": "conflicting",
    }
    invalid_retry = replace(cited_b, passage_id=new_id())

    def candidate_for_retry():
        return candidate_json(
            "full",
            claim_json("r1", "Kept full claim.", cited_a),
            claim_json("r2", "Kept partial claim.", cited_a),
            claim_json("r3", "Removed unsupported claim.", cited_a),
            claim_json("r4", "Kept conflicting claim.", cited_b),
            claim_json("r5", "Removed invalid claim.", invalid_retry),
        )

    def responder(kind, body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", initial_text, initial_citation))
        if kind == "support_check":
            if initial_text in body["input"]:
                return support_json("unsupported")
            for text, label in retry_texts.items():
                if f"Claim:\n{text}" in body["input"]:
                    return support_json(label)
            raise AssertionError(body["input"])
        if kind == "citation_retry":
            assert initial_text in body["input"]
            assert "unsupported_citation" in body["input"]
            return candidate_for_retry()
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    checked = await service.answer_question(running, retrieval)

    kinds = [request["kind"] for request in requests]
    assert kinds.count("generation") == 1
    assert kinds.count("citation_retry") == 1
    assert kinds.count("format_repair") == 0
    assert kinds.count("support_check") == 5
    assert kinds.index("citation_retry") == 2

    payload = AnswerPayload.from_json(checked.payload_json)
    assert payload.answer_coverage == "partial"
    assert payload.answer == "Kept full claim. Kept partial claim. Kept conflicting claim."
    assert [claim.claim_id for claim in payload.claims] == ["r1", "r2", "r4"]
    assert [claim.support for claim in payload.claims] == [
        "fully_supported",
        "partially_supported",
        "conflicting",
    ]
    assert len(payload.source_conflicts) == 1
    assert payload.source_conflicts[0].claim_id == "r4"
    assert CAVEATS["partial_coverage"] in payload.caveats
    assert CAVEATS["partial_support"] in payload.caveats
    assert CAVEATS["removed_claims"] in payload.caveats
    assert CAVEATS["source_conflicts"] in payload.caveats
    assert checked.citations == (cited_a, cited_b)

    rows = failure_rows(store)
    assert {row["check_number"] for row in rows} == {1, 2}
    initial_rows = [row for row in rows if row["check_number"] == 1]
    retry_rows = [row for row in rows if row["check_number"] == 2]
    assert len(initial_rows) == 1
    assert (initial_rows[0]["claim_id"], initial_rows[0]["reason_code"]) == (
        "c1",
        REASON_UNSUPPORTED_CITATION,
    )
    assert {(row["claim_id"], row["reason_code"]) for row in retry_rows} == {
        ("r2", REASON_PARTIALLY_SUPPORTED_CLAIM),
        ("r3", REASON_UNSUPPORTED_CITATION),
        ("r5", REASON_PASSAGE_NOT_FOUND),
    }
    assert len({row["candidate_answer_id"] for row in rows}) == 2
    assert answer_count(store) == 0
    saved = questions.complete_checked_answer(
        running.notebook_id,
        running.attempt.conversation_id,
        owner_instance_id=attempt.owner_instance_id,
        answer=checked,
    )
    assert saved is not None
    assert payload.claims[0].citations == (cited_a,)
    assert payload.claims[1].citations == (cited_a,)
    assert payload.claims[2].citations == (cited_b,)


@async_test
async def test_citation_retry_can_fix_failures_and_saves_the_retried_candidate(store, original):
    questions, notebook, conversation, attempt, running, pdf, passage = start_question(
        store, original
    )
    retrieval = retrieval_result(pdf, passage)
    initial_citation = replace(passage_ref(pdf, passage), passage_id=new_id())
    corrected = passage_ref(pdf, passage)
    retry_text = "The retried claim is now supported."

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json(
                "full", claim_json("c1", "The first claim was bad.", initial_citation)
            )
        if kind == "citation_retry":
            return candidate_json("full", claim_json("r1", retry_text, corrected))
        if kind == "support_check":
            return support_json("fully_supported")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    service = QuestionAnswerService(questions, provider)
    checked = await service.answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == [
        "generation",
        "citation_retry",
        "support_check",
    ]
    retry_request = requests[1]
    assert retry_request["model"] == DEFAULT_GENERATION_MODEL
    assert retry_request["max_output_tokens"] == 1024
    assert retry_request["schema"] == CANDIDATE_ANSWER_JSON_SCHEMA
    payload = AnswerPayload.from_json(checked.payload_json)
    assert payload.answer_coverage == "full"
    assert payload.answer == retry_text
    assert payload.claims[0].claim_id == "r1"
    assert checked.citations == (corrected,)
    rows = failure_rows(store)
    assert len(rows) == 1
    assert rows[0]["check_number"] == 1
    assert rows[0]["reason_code"] == REASON_PASSAGE_NOT_FOUND
    saved = questions.complete_checked_answer(
        notebook,
        conversation.id,
        owner_instance_id=attempt.owner_instance_id,
        answer=checked,
    )
    assert saved is not None
    assert saved.checked == checked


@async_test
async def test_fallback_to_no_answer_removes_all_unsupported_claims(store, original):
    questions, _, _, _, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Bad claim.", cited))
        if kind == "support_check":
            return support_json("unsupported")
        if kind == "citation_retry":
            return candidate_json("full", claim_json("r1", "Still bad claim.", cited))
        raise AssertionError(kind)

    provider, _requests = configured_provider(store, responder)
    checked = await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    payload = AnswerPayload.from_json(checked.payload_json)
    assert payload.answer_coverage == "no_answer"
    assert payload.answer == NO_ANSWER_TEXT
    assert payload.claims == ()
    assert payload.source_conflicts == ()
    assert checked.citations == ()
    assert CAVEATS["no_answer"] in payload.caveats
    rows = failure_rows(store)
    assert [row["check_number"] for row in rows] == [1, 2]
    assert {row["reason_code"] for row in rows} == {REASON_UNSUPPORTED_CITATION}


@async_test
async def test_malformed_citation_retry_fails_closed_without_second_retry(store, original):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    invalid = replace(passage_ref(pdf, passage), passage_id=new_id())

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Claim.", invalid))
        if kind == "citation_retry":
            return "malformed retry"
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    with pytest.raises(QuestionAnswerError) as failure:
        await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    assert failure.value.code == "answer_format_invalid"
    assert [request["kind"] for request in requests] == ["generation", "citation_retry"]
    rows = failure_rows(store)
    assert [row["check_number"] for row in rows] == [1, 2]
    assert {row["reason_code"] for row in rows} == {
        REASON_PASSAGE_NOT_FOUND,
        "citation_retry_invalid",
    }
    assert answer_count(store) == 0
    assert questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    ).checking_started


@pytest.mark.parametrize("target", ["format_repair", "support_check", "citation_retry"])
@async_test
async def test_stage_requests_fail_clearly_when_budget_is_exceeded(store, original, target):
    questions, _, _, _, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)

    def token_counter(text: str) -> int:
        if target == "format_repair" and text.startswith(FORMAT_REPAIR_INSTRUCTIONS):
            return 20_000
        if target == "support_check" and text.startswith(SUPPORT_CHECK_INSTRUCTIONS):
            return 20_000
        if target == "citation_retry" and CITATION_RETRY_INSTRUCTIONS in text:
            return 20_000
        return len(text.split())

    def responder(kind, _body, _number):
        if kind == "generation":
            if target == "format_repair":
                return "malformed"
            if target == "citation_retry":
                return candidate_json(
                    "full", claim_json("c1", "Bad claim.", replace(cited, passage_id=new_id()))
                )
            return candidate_json("full", claim_json("c1", "Checked claim.", cited))
        if kind == "format_repair":
            return candidate_json("full", claim_json("c1", "Repaired claim.", cited))
        if kind == "support_check":
            return support_json("fully_supported")
        if kind == "citation_retry":
            return candidate_json("full", claim_json("r1", "Retry claim.", cited))
        raise AssertionError(kind)

    provider, requests = configured_provider(
        store, responder, context_limit=4_000, token_counter=token_counter
    )
    with pytest.raises(QuestionBudgetError) as failure:
        await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    assert failure.value.code == "budget_exceeded"
    assert target not in {request["kind"] for request in requests}
    assert target not in {row.call_type for row in provider.usage()}
    assert answer_count(store) == 0


@pytest.mark.parametrize("invalidation", ["stop", "source_trash"])
@async_test
async def test_invalidation_before_support_send_blocks_late_call_and_save(
    store, original, invalidation
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)

    def on_count(body):
        instruction = body.get("systemInstruction", {})
        parts = instruction.get("parts", [])
        if not parts or not parts[0].get("text", "").startswith("Claim support schema"):
            return
        if invalidation == "stop":
            assert (
                questions.stop_attempt(
                    running.notebook_id,
                    running.attempt.conversation_id,
                    attempt.id,
                ).status
                == "stopped"
            )
        else:
            store.trash_source(pdf.item.source_id, "2099-01-01T00:00:00.000000Z")

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Checked claim.", cited))
        if kind == "support_check":
            return support_json("fully_supported")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder, on_count=on_count)
    with pytest.raises(QuestionNotRetrievable):
        await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == ["generation"]
    assert failure_rows(store) == []
    assert answer_count(store) == 0
    expected = "stopped" if invalidation == "stop" else "interrupted"
    assert (
        questions.load_attempt_status(
            running.notebook_id, running.attempt.conversation_id, attempt.id
        ).status
        == expected
    )


@pytest.mark.parametrize("invalidation", ["stop", "source_trash"])
@async_test
async def test_support_retry_rechecks_admission_after_backoff(
    store, original, monkeypatch, invalidation
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)
    backoff_started = asyncio.Event()
    backoff_release = asyncio.Event()

    async def paused_wait(_delay, _deadline):
        backoff_started.set()
        await backoff_release.wait()

    monkeypatch.setattr("core.providers.gemini._wait_before_retry", paused_wait)
    support_attempts = {"count": 0}

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Checked claim.", cited))
        if kind == "support_check":
            support_attempts["count"] += 1
            return httpx.Response(
                503,
                headers={"retry-after": "0"},
                json={"error": {"message": "controlled unavailable"}},
            )
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    update_provider_policy(store, "support_check", attempts=2)
    service = QuestionAnswerService(questions, provider)
    task = asyncio.create_task(service.answer_question(running, retrieval))
    await asyncio.wait_for(backoff_started.wait(), 5)
    if invalidation == "stop":
        assert (
            questions.stop_attempt(
                running.notebook_id,
                running.attempt.conversation_id,
                attempt.id,
            ).status
            == "stopped"
        )
    else:
        store.trash_source(pdf.item.source_id, "2099-01-01T00:00:00.000000Z")
    backoff_release.set()
    with pytest.raises(QuestionNotRetrievable):
        await asyncio.wait_for(task, 5)
    assert [request["kind"] for request in requests] == ["generation", "support_check"]
    assert support_attempts["count"] == 1
    usage = next(row for row in provider.usage() if row.call_type == "support_check")
    assert usage.outcome == "failed"
    assert usage.error_code == "question_call_not_admitted"
    assert failure_rows(store) == []
    assert answer_count(store) == 0


@async_test
async def test_stop_signal_during_candidate_lifecycle_check_prevents_answer_return(
    store, original, monkeypatch
):
    questions, _, _, _, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    stopped = {"value": False}
    armed = {"value": False}
    original_load = questions.load_retrieval_selection

    def load_and_stop(*args, **kwargs):
        result = original_load(*args, **kwargs)
        if armed["value"]:
            stopped["value"] = True
        return result

    monkeypatch.setattr(questions, "load_retrieval_selection", load_and_stop)

    def responder(kind, _body, _number):
        if kind == "generation":
            armed["value"] = True
            return candidate_json("no_answer")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    with pytest.raises(asyncio.CancelledError):
        await QuestionAnswerService(questions, provider).answer_question(
            running, retrieval, should_stop=lambda: stopped["value"]
        )
    assert [request["kind"] for request in requests] == ["generation"]
    assert failure_rows(store) == []
    assert answer_count(store) == 0


@async_test
async def test_stop_signal_after_failure_record_prevents_retry_preflight(
    store, original, monkeypatch
):
    questions, _, _, _, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)
    stopped = {"value": False}
    count_instructions: list[str] = []
    original_record = questions.record_citation_check_failure

    def record_and_stop(*args, **kwargs):
        recorded = original_record(*args, **kwargs)
        stopped["value"] = True
        return recorded

    monkeypatch.setattr(questions, "record_citation_check_failure", record_and_stop)

    def on_count(body):
        parts = body.get("systemInstruction", {}).get("parts", [])
        if parts:
            count_instructions.append(parts[0].get("text", ""))

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Checked claim.", cited))
        if kind == "support_check":
            return support_json("unsupported")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder, on_count=on_count)
    with pytest.raises(asyncio.CancelledError):
        await QuestionAnswerService(questions, provider).answer_question(
            running, retrieval, should_stop=lambda: stopped["value"]
        )
    assert [request["kind"] for request in requests] == ["generation", "support_check"]
    assert all("Citation retry schema" not in text for text in count_instructions)
    rows = failure_rows(store)
    assert len(rows) == 1 and rows[0]["check_number"] == 1
    assert answer_count(store) == 0


@async_test
async def test_service_stop_callback_prevents_late_checks_and_failures(store, original):
    questions, _, _, _, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)
    stopped = {"value": False}

    def responder(kind, _body, _number):
        if kind == "generation":
            stopped["value"] = True
            return candidate_json("full", claim_json("c1", "Checked claim.", cited))
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    with pytest.raises(asyncio.CancelledError):
        await QuestionAnswerService(questions, provider).answer_question(
            running, retrieval, should_stop=lambda: stopped["value"]
        )
    assert [request["kind"] for request in requests] == ["generation"]
    assert failure_rows(store) == []
    assert answer_count(store) == 0


@async_test
async def test_stage_admission_guards_require_owner_stage_and_current_sources(store, original):
    questions, notebook, conversation, attempt, running, pdf, passage = start_question(
        store, original
    )
    owner = attempt.owner_instance_id
    reference = passage_ref(pdf, passage)
    with store._transaction() as connection:
        assert not questions.admit_generation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_format_repair(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_support_check(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_citation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
    assert questions.begin_generation(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=owner,
        passages=(reference,),
    )
    with store._transaction() as connection:
        assert questions.admit_generation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_generation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id="wrong"
        )
        assert questions.admit_format_repair(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_format_repair(
            connection, notebook, conversation.id, attempt.id, owner_instance_id="wrong"
        )
        assert not questions.admit_support_check(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
    assert questions.begin_checking(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    with store._transaction() as connection:
        assert not questions.admit_generation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_format_repair(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert questions.admit_support_check(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert questions.admit_citation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_citation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id="wrong"
        )
    store.trash_source(pdf.item.source_id, "2099-01-01T00:00:00.000000Z")
    with store._transaction() as connection:
        assert not questions.admit_generation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_support_check(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        assert not questions.admit_citation_retry(
            connection, notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
    assert running.attempt.id == attempt.id


@async_test
async def test_generation_retry_after_503_rechecks_admission_and_succeeds(store, original):
    questions, notebook, conversation, attempt, running, pdf, passage = start_question(
        store, original
    )
    retrieval = retrieval_result(pdf, passage)
    generation_attempts = {"count": 0}

    def responder(kind, _body, _number):
        if kind == "generation":
            generation_attempts["count"] += 1
            if generation_attempts["count"] == 1:
                return httpx.Response(
                    503,
                    headers={"retry-after": "0"},
                    json={"error": {"message": "controlled unavailable"}},
                )
            return candidate_json("no_answer")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    update_provider_policy(store, "generation", attempts=2)
    checked = await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == ["generation", "generation"]
    assert generation_attempts["count"] == 2
    usage = provider.usage()
    assert len(usage) == 1
    assert (usage[0].call_type, usage[0].outcome, usage[0].parent_request_id) == (
        "generation",
        "completed",
        attempt.id,
    )
    assert AnswerPayload.from_json(checked.payload_json).answer_coverage == "no_answer"
    saved = questions.complete_checked_answer(
        notebook,
        conversation.id,
        owner_instance_id=attempt.owner_instance_id,
        answer=checked,
    )
    assert saved is not None
    assert failure_rows(store) == []


@pytest.mark.parametrize("invalidation", ["stop", "source_trash", "callback"])
@async_test
async def test_generation_retry_rechecks_admission_after_backoff(
    store, original, monkeypatch, invalidation
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    backoff_started = asyncio.Event()
    backoff_release = asyncio.Event()
    stopped = {"value": False}

    async def paused_wait(_delay, _deadline):
        backoff_started.set()
        await backoff_release.wait()

    monkeypatch.setattr("core.providers.gemini._wait_before_retry", paused_wait)
    generation_attempts = {"count": 0}

    def responder(kind, _body, _number):
        if kind == "generation":
            generation_attempts["count"] += 1
            return httpx.Response(
                503,
                headers={"retry-after": "0"},
                json={"error": {"message": "controlled unavailable"}},
            )
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    update_provider_policy(store, "generation", attempts=2)
    task = asyncio.create_task(
        QuestionAnswerService(questions, provider).answer_question(
            running,
            retrieval,
            should_stop=lambda: stopped["value"],
        )
    )
    await asyncio.wait_for(backoff_started.wait(), 5)
    if invalidation == "stop":
        assert (
            questions.stop_attempt(
                running.notebook_id,
                running.attempt.conversation_id,
                attempt.id,
            ).status
            == "stopped"
        )
    elif invalidation == "source_trash":
        store.trash_source(pdf.item.source_id, "2099-01-01T00:00:00.000000Z")
    else:
        stopped["value"] = True
    backoff_release.set()
    if invalidation == "callback":
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)
    else:
        with pytest.raises(QuestionNotRetrievable):
            await asyncio.wait_for(task, 5)
    assert [request["kind"] for request in requests] == ["generation"]
    assert generation_attempts["count"] == 1
    usage = provider.usage()
    assert len(usage) == 1
    if invalidation == "callback":
        assert (usage[0].call_type, usage[0].outcome, usage[0].error_code) == (
            "generation",
            "cancelled",
            "cancelled",
        )
    else:
        assert (usage[0].call_type, usage[0].outcome, usage[0].error_code) == (
            "generation",
            "failed",
            "question_call_not_admitted",
        )
    assert not questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    ).checking_started
    assert failure_rows(store) == []
    assert answer_count(store) == 0


@async_test
async def test_generation_retry_blocks_cancellation_during_admission_check(
    store, original, monkeypatch
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    stopped = {"value": False}
    admission_started = threading.Event()
    admission_release = threading.Event()
    original_retry_admit = questions.admit_generation_retry
    generation_attempts = {"count": 0}

    def paused_retry_admit(*args, **kwargs):
        admitted = original_retry_admit(*args, **kwargs)
        admission_started.set()
        assert admission_release.wait(10)
        return admitted

    monkeypatch.setattr(questions, "admit_generation_retry", paused_retry_admit)

    def responder(kind, _body, _number):
        if kind == "generation":
            generation_attempts["count"] += 1
            return httpx.Response(
                503,
                headers={"retry-after": "0"},
                json={"error": {"message": "controlled unavailable"}},
            )
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    update_provider_policy(store, "generation", attempts=2)
    task = asyncio.create_task(
        QuestionAnswerService(questions, provider).answer_question(
            running,
            retrieval,
            should_stop=lambda: stopped["value"],
        )
    )
    try:
        await asyncio.wait_for(asyncio.to_thread(admission_started.wait, 5), 5)
        stopped["value"] = True
    finally:
        admission_release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 5)
    assert [request["kind"] for request in requests] == ["generation"]
    assert generation_attempts["count"] == 1
    usage = provider.usage()
    assert len(usage) == 1
    assert (usage[0].call_type, usage[0].outcome, usage[0].error_code) == (
        "generation",
        "cancelled",
        "cancelled",
    )
    assert usage[0].parent_request_id == attempt.id
    assert not questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    ).checking_started
    assert failure_rows(store) == []
    assert answer_count(store) == 0


@async_test
async def test_initial_generation_blocks_cancellation_after_admission_check(
    store, original, monkeypatch
):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    stopped = {"value": False}
    admission_started = threading.Event()
    admission_release = threading.Event()
    original_admit = questions.admit_generation

    def paused_admit(*args, **kwargs):
        admitted = original_admit(*args, **kwargs)
        admission_started.set()
        assert admission_release.wait(10)
        return admitted

    monkeypatch.setattr(questions, "admit_generation", paused_admit)

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("no_answer")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    task = asyncio.create_task(
        QuestionAnswerService(questions, provider).answer_question(
            running,
            retrieval,
            should_stop=lambda: stopped["value"],
        )
    )
    try:
        await asyncio.wait_for(asyncio.to_thread(admission_started.wait, 5), 5)
        stopped["value"] = True
    finally:
        admission_release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 5)
    assert requests == []
    usage = provider.usage()
    assert len(usage) == 1
    assert (usage[0].call_type, usage[0].outcome, usage[0].error_code) == (
        "generation",
        "cancelled",
        "cancelled",
    )
    assert usage[0].parent_request_id == attempt.id
    attempt_status = questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    )
    assert attempt_status.generation_started
    assert not attempt_status.checking_started
    assert failure_rows(store) == []
    assert answer_count(store) == 0


@async_test
async def test_generation_read_timeout_outcome_unknown_is_not_replayed(store, original):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    generation_attempts = {"count": 0}

    def responder(kind, _body, _number):
        if kind == "generation":
            generation_attempts["count"] += 1
            raise httpx.ReadTimeout("controlled read timeout")
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    update_provider_policy(store, "generation", attempts=2)
    with pytest.raises(PaidCallOutcomeUnknown):
        await QuestionAnswerService(questions, provider).answer_question(running, retrieval)
    assert [request["kind"] for request in requests] == ["generation"]
    assert generation_attempts["count"] == 1
    usage = provider.usage()
    assert len(usage) == 1
    assert (usage[0].call_type, usage[0].outcome, usage[0].error_code) == (
        "generation",
        "unknown",
        "paid_outcome_unknown",
    )
    assert questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    ).generation_started
    assert failure_rows(store) == []
    assert answer_count(store) == 0


@async_test
async def test_format_repair_rechecks_admission_after_backoff(store, original, monkeypatch):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    backoff_started = asyncio.Event()
    backoff_release = asyncio.Event()

    async def paused_wait(_delay, _deadline):
        backoff_started.set()
        await backoff_release.wait()

    monkeypatch.setattr("core.providers.gemini._wait_before_retry", paused_wait)
    repair_attempts = {"count": 0}

    def responder(kind, _body, _number):
        if kind == "generation":
            return "malformed"
        if kind == "format_repair":
            repair_attempts["count"] += 1
            return httpx.Response(
                503,
                headers={"retry-after": "0"},
                json={"error": {"message": "controlled unavailable"}},
            )
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    update_provider_policy(store, "format_repair", attempts=2)
    service = QuestionAnswerService(questions, provider)
    task = asyncio.create_task(service.answer_question(running, retrieval))
    await asyncio.wait_for(backoff_started.wait(), 5)
    assert (
        questions.stop_attempt(
            running.notebook_id, running.attempt.conversation_id, attempt.id
        ).status
        == "stopped"
    )
    backoff_release.set()
    with pytest.raises(QuestionNotRetrievable):
        await asyncio.wait_for(task, 5)
    assert [request["kind"] for request in requests] == ["generation", "format_repair"]
    assert repair_attempts["count"] == 1
    usage = next(row for row in provider.usage() if row.call_type == "format_repair")
    assert usage.outcome == "failed"
    assert usage.error_code == "question_call_not_admitted"
    assert failure_rows(store) == []
    assert answer_count(store) == 0
    assert not questions.load_attempt_status(
        running.notebook_id, running.attempt.conversation_id, attempt.id
    ).checking_started


@async_test
async def test_answer_retry_rechecks_admission_after_backoff(store, original, monkeypatch):
    questions, _, _, attempt, running, pdf, passage = start_question(store, original)
    retrieval = retrieval_result(pdf, passage)
    cited = passage_ref(pdf, passage)
    invalid = replace(cited, passage_id=new_id())
    backoff_started = asyncio.Event()
    backoff_release = asyncio.Event()

    async def paused_wait(_delay, _deadline):
        backoff_started.set()
        await backoff_release.wait()

    monkeypatch.setattr("core.providers.gemini._wait_before_retry", paused_wait)
    retry_attempts = {"count": 0}

    def responder(kind, _body, _number):
        if kind == "generation":
            return candidate_json("full", claim_json("c1", "Claim.", invalid))
        if kind == "citation_retry":
            retry_attempts["count"] += 1
            return httpx.Response(
                503,
                headers={"retry-after": "0"},
                json={"error": {"message": "controlled unavailable"}},
            )
        raise AssertionError(kind)

    provider, requests = configured_provider(store, responder)
    update_provider_policy(store, "citation_retry", attempts=2)
    service = QuestionAnswerService(questions, provider)
    task = asyncio.create_task(service.answer_question(running, retrieval))
    await asyncio.wait_for(backoff_started.wait(), 5)
    assert (
        questions.stop_attempt(
            running.notebook_id, running.attempt.conversation_id, attempt.id
        ).status
        == "stopped"
    )
    backoff_release.set()
    with pytest.raises(QuestionNotRetrievable):
        await asyncio.wait_for(task, 5)
    assert [request["kind"] for request in requests] == ["generation", "citation_retry"]
    assert retry_attempts["count"] == 1
    usage = next(row for row in provider.usage() if row.call_type == "citation_retry")
    assert usage.outcome == "failed"
    assert usage.error_code == "question_call_not_admitted"
    rows = failure_rows(store)
    assert len(rows) == 1 and rows[0]["check_number"] == 1
    assert answer_count(store) == 0
