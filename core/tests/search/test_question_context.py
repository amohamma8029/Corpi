"""M2.4 context packing, history summaries and shared request budgets."""

from __future__ import annotations

import asyncio
import json
import logging
import re
from dataclasses import replace
from functools import wraps
from typing import Any, cast

import httpx
import pytest
from test_question_conversations import (
    accept_for_checking,
    admit_checking,
)
from test_replacement_safety import original as original

from core.jobs.runner import PaidCallOutcomeUnknown
from core.persistence.database import Database, DatabaseConfig
from core.persistence.models import ChunkPassage, new_id
from core.persistence.store import PersistenceStore
from core.providers.credentials import InMemoryCredentialStore
from core.providers.errors import ProviderCancelled, ProviderFailure
from core.providers.gemini import GeminiClient
from core.providers.protocol import ProviderModelInfo
from core.providers.service import (
    DEFAULT_CHECKER_MODEL,
    DEFAULT_GENERATION_MODEL,
    ProviderService,
    ProviderSettingsUpdate,
)
from core.questions.answers import CheckedAnswer
from core.questions.budget import QuestionBudgetError, RequestBudget
from core.questions.context import (
    CONVERSATION_STATE_SCHEMA_VERSION,
    RECENT_HISTORY_TOKEN_LIMIT,
    SOURCE_CONTEXT_TOKEN_LIMIT,
    ConversationState,
    QuestionContextError,
    QuestionContextService,
    format_evidence_block,
    format_request_input,
    history_message_item,
    pack_evidence,
)
from core.questions.conversations import QuestionNotRetrievable
from core.questions.history import HistoryMessage
from core.questions.retrieval import (
    RetrievalCandidate,
    RetrievalResult,
    RetrievalSettings,
)
from core.questions.selection import SelectedPdf


def async_test(function):
    @wraps(function)
    def wrapper(*args, **kwargs):
        return asyncio.run(function(*args, **kwargs))

    return wrapper


@pytest.fixture
def store(tmp_path):
    database = Database(DatabaseConfig(tmp_path / "m2-4-context"))
    database.initialize()
    return PersistenceStore(database)


def candidate(
    text: str,
    *,
    chunk_id: str,
    source_id: str = "source-1",
    source_version_id: str = "version-1",
    passage_id: str = "passage-1",
    index_version_id: str = "index-1",
    start_offset: int | None = None,
    end_offset: int | None = None,
) -> RetrievalCandidate:
    mapping = ChunkPassage(
        chunk_id,
        passage_id,
        index_version_id,
        source_id,
        source_version_id,
        "extraction-1",
        0,
        start_offset,
        end_offset,
    )
    return RetrievalCandidate(
        source_id,
        source_version_id,
        index_version_id,
        chunk_id,
        "manifest-1",
        text,
        (mapping,),
        1,
        None,
        1.0,
    )


def retrieval_result(candidates: tuple[RetrievalCandidate, ...]) -> RetrievalResult:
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
        source_ids=("source-1",),
        source_version_ids=("version-1",),
        index_version_ids=("index-1",),
    )
    return RetrievalResult(settings, candidates)


def summary_from_request(body: dict[str, Any], number: int) -> str:
    input_text = body["input"]
    lines = input_text.split("Messages to summarize:\n", 1)[1].splitlines()
    ordinals = [int(match.group(1)) for line in lines if (match := re.match(r"(\d+) \(", line))]
    assert ordinals
    return json.dumps(
        {
            "schema_version": 1,
            "summary": f"Summary {number}",
            "facts": [{"text": "Prior question", "message_ordinals": [ordinals[0]]}],
            "decisions": [{"text": "Use saved evidence", "message_ordinals": [ordinals[-1]]}],
            "open_questions": ["What happens next?"],
        }
    )


def configured_provider(
    store: PersistenceStore,
    *,
    context_limit: int = 10_000,
    token_counter=lambda text: len(text.split()),
    summary_builder=summary_from_request,
    on_summary=None,
    on_summary_attempt=None,
    on_count=None,
    fail_count: bool = False,
    summary_failures: int = 0,
    summary_connect_failures: int = 0,
    summary_timeout: bool = False,
) -> ProviderService:
    credentials = InMemoryCredentialStore()
    calls = {"summary": 0, "summary_http": 0}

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
            if fail_count:
                return httpx.Response(503, json={"error": {"message": "controlled unavailable"}})
            body = json.loads(request.content)["generateContentRequest"]
            if on_count is not None:
                on_count(body)
            sections = [part["text"] for part in body["contents"][0]["parts"]]
            instruction = body.get("systemInstruction")
            if instruction is not None:
                sections.insert(0, instruction["parts"][0]["text"])
            text = "\n\n".join(sections)
            return httpx.Response(200, json={"totalTokens": token_counter(text)})
        if request.url.path.endswith("/interactions"):
            body = json.loads(request.content)
            if body["system_instruction"].startswith("Summarize older messages"):
                calls["summary_http"] += 1
                if on_summary_attempt is not None:
                    on_summary_attempt(calls["summary_http"], body)
                if calls["summary_http"] <= summary_connect_failures:
                    raise httpx.ConnectError("controlled connect failure", request=request)
                if summary_timeout:
                    raise httpx.ReadTimeout("controlled summary timeout", request=request)
                if calls["summary_http"] <= summary_failures:
                    return httpx.Response(
                        503,
                        headers={"retry-after": "0"},
                        json={"error": {"message": "controlled unavailable"}},
                    )
                calls["summary"] += 1
                if on_summary is not None:
                    on_summary(calls["summary"], body)
                text = summary_builder(body, calls["summary"])
            else:
                text = "{}"
            return httpx.Response(
                200,
                json={
                    "id": "provider-result",
                    "status": "completed",
                    "steps": [
                        {"type": "model_output", "content": [{"type": "text", "text": text}]}
                    ],
                    "usage": {
                        "total_input_tokens": 11,
                        "total_output_tokens": 7,
                        "total_tokens": 18,
                    },
                },
            )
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
        api_key="test-key",
    )
    store.replace_provider_model_catalog_info(
        "google-gemini",
        (
            ProviderModelInfo(DEFAULT_GENERATION_MODEL, context_limit, 65_536),
            ProviderModelInfo(DEFAULT_CHECKER_MODEL, context_limit, 32_768),
        ),
    )
    return service


def history_attempt(store: PersistenceStore, original):
    questions, notebook, conversation, first_attempt, result = accept_for_checking(store, original)
    owner = first_attempt.owner_instance_id
    assert questions.begin_attempt(
        notebook, conversation.id, first_attempt.id, owner_instance_id=owner
    )
    admit_checking(questions, notebook, conversation.id, first_attempt, result.citations)
    first = questions.complete_checked_answer(
        notebook, conversation.id, owner_instance_id=owner, answer=result
    )
    assert first is not None
    pdf = original[2]
    selected = SelectedPdf(pdf.item.source_id, pdf.item.source_version_id)
    second_attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=f"core-{new_id()}",
        text="How much rainfall?",
        picker_revision=conversation.picker_revision,
        selected=[selected],
    ).attempt
    second_owner = second_attempt.owner_instance_id
    assert questions.begin_attempt(
        notebook, conversation.id, second_attempt.id, owner_instance_id=second_owner
    )
    second_answer = CheckedAnswer(
        second_attempt.id,
        2,
        3,
        json.dumps({"text": "Two centimetres"}),
        '{"limit":10}',
        result.citations,
    )
    admit_checking(questions, notebook, conversation.id, second_attempt, second_answer.citations)
    second = questions.complete_checked_answer(
        notebook, conversation.id, owner_instance_id=second_owner, answer=second_answer
    )
    assert second is not None
    final_owner = f"core-{new_id()}"
    final = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=final_owner,
        text="And the next day?",
        picker_revision=conversation.picker_revision,
        selected=[selected],
    ).attempt
    assert questions.begin_attempt(
        notebook, conversation.id, final.id, owner_instance_id=final_owner
    )
    return questions, notebook, conversation, final, result, first, second


def submit_followup(questions, original, conversation, text: str):
    pdf = original[2]
    selected = SelectedPdf(pdf.item.source_id, pdf.item.source_version_id)
    owner = f"core-{new_id()}"
    attempt = questions.submit_question(
        conversation.notebook_id,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text=text,
        picker_revision=conversation.picker_revision,
        selected=[selected],
    ).attempt
    assert questions.begin_attempt(
        conversation.notebook_id,
        conversation.id,
        attempt.id,
        owner_instance_id=owner,
    )
    return attempt


def test_pack_evidence_skips_nonfitting_candidates_and_preserves_mappings():
    first = candidate("one two three", chunk_id="c1", passage_id="p1")
    second = candidate("four five six", chunk_id="c2", passage_id="p2")
    third = candidate("small", chunk_id="c3", passage_id="p3")

    def word_tokens(text: str) -> int:
        return len(text.split())

    first_cost = word_tokens(format_evidence_block(1, first))
    second_cost = word_tokens(format_evidence_block(2, second))
    third_cost = word_tokens(format_evidence_block(2, third))
    token_limit = first_cost + third_cost
    assert token_limit < first_cost + second_cost

    selected, omitted, reason = pack_evidence(
        (first, second, third),
        token_limit=token_limit,
        token_estimator=word_tokens,
    )

    assert [item.chunk_id for item in selected] == ["c1", "c3"]
    assert omitted == ("c2",)
    assert reason is None
    assert selected[0].mappings == first.mappings


def test_pack_evidence_counts_formatted_evidence_headers_against_the_cap():
    only = candidate("tiny", chunk_id="c1", passage_id="p1")

    def word_tokens(text: str) -> int:
        return len(text.split())

    text_cost = word_tokens(only.text)
    block_cost = word_tokens(format_evidence_block(1, only))
    assert block_cost > text_cost

    selected, omitted, reason = pack_evidence(
        (only,),
        token_limit=text_cost,
        token_estimator=word_tokens,
    )

    assert selected == ()
    assert omitted == ("c1",)
    assert reason == "no_evidence_fit_budget"


def test_pack_evidence_deduplicates_only_within_a_source_version():
    duplicate_passage = candidate("first text", chunk_id="c1", passage_id="p1")
    same_passage = candidate("different text", chunk_id="c2", passage_id="p1")
    normalized_duplicate = candidate("  FIRST   text ", chunk_id="c3", passage_id="p2")
    overlap_duplicate = candidate("text", chunk_id="c4", passage_id="p4")
    independent_source = candidate(
        "first text",
        chunk_id="c5",
        source_id="source-2",
        source_version_id="version-2",
        passage_id="p1",
    )

    selected, omitted, reason = pack_evidence(
        (
            duplicate_passage,
            same_passage,
            normalized_duplicate,
            overlap_duplicate,
            independent_source,
        ),
        token_estimator=lambda text: 1,
    )

    assert [item.chunk_id for item in selected] == ["c1", "c5"]
    assert [mapping.retrieval_chunk_id for mapping in selected[0].mappings] == [
        "c1",
        "c2",
        "c3",
        "c4",
    ]
    assert [mapping.passage_id for mapping in selected[0].mappings] == ["p1", "p1", "p2", "p4"]
    assert omitted == ("c2", "c3", "c4")
    assert reason is None


def test_pack_evidence_preserves_new_passage_range_coverage():
    disjoint_first = candidate(
        "alpha",
        chunk_id="c1",
        passage_id="p1",
        start_offset=0,
        end_offset=100,
    )
    disjoint_second = candidate(
        "beta",
        chunk_id="c2",
        passage_id="p1",
        start_offset=100,
        end_offset=180,
    )
    overlap_first = candidate(
        "gamma",
        chunk_id="c3",
        passage_id="p2",
        start_offset=0,
        end_offset=100,
    )
    overlap_second = candidate(
        "delta",
        chunk_id="c4",
        passage_id="p2",
        start_offset=80,
        end_offset=180,
    )
    covered_by_union = candidate(
        "epsilon",
        chunk_id="c5",
        passage_id="p2",
        start_offset=90,
        end_offset=150,
    )
    duplicate_range = candidate(
        "zeta",
        chunk_id="c6",
        passage_id="p1",
        start_offset=100,
        end_offset=180,
    )

    selected, omitted, reason = pack_evidence(
        (
            disjoint_first,
            disjoint_second,
            overlap_first,
            overlap_second,
            covered_by_union,
            duplicate_range,
        ),
        token_estimator=lambda text: 1,
    )

    assert [item.chunk_id for item in selected] == ["c1", "c2", "c3", "c4"]
    assert [mapping.retrieval_chunk_id for mapping in selected[0].mappings] == ["c1", "c6"]
    assert selected[1].mappings == disjoint_second.mappings
    assert [mapping.retrieval_chunk_id for mapping in selected[2].mappings] == ["c3", "c5"]
    assert selected[3].mappings == overlap_second.mappings
    assert omitted == ("c5", "c6")
    assert reason is None


def test_pack_evidence_recalculates_cap_after_merging_mappings():
    def word_tokens(text: str) -> int:
        return len(text.split())

    first = candidate(
        "alpha beta",
        chunk_id="c1",
        passage_id="p1",
        start_offset=0,
        end_offset=20,
    )
    duplicate = candidate(
        "alpha beta",
        chunk_id="c2",
        passage_id="p2",
        start_offset=0,
        end_offset=20,
    )
    exact_limit = word_tokens(format_evidence_block(1, first))
    selected, omitted, reason = pack_evidence(
        (first, duplicate),
        token_limit=exact_limit,
        token_estimator=word_tokens,
    )
    assert selected == (first,)
    assert omitted == ("c2",)
    assert reason is None
    assert (
        sum(word_tokens(format_evidence_block(i, item)) for i, item in enumerate(selected, 1))
        <= exact_limit
    )

    first = candidate(
        "alpha beta gamma",
        chunk_id="c1",
        passage_id="p1",
        start_offset=0,
        end_offset=30,
    )
    duplicate = candidate(
        "alpha beta gamma",
        chunk_id="c2",
        passage_id="p2",
        start_offset=0,
        end_offset=30,
    )
    lower = candidate(
        "tail",
        chunk_id="c3",
        passage_id="p3",
        start_offset=0,
        end_offset=4,
    )
    first_cost = word_tokens(format_evidence_block(1, first))
    merged = replace(first, mappings=(*first.mappings, *duplicate.mappings))
    merged_cost = word_tokens(format_evidence_block(1, merged))
    lower_cost = word_tokens(format_evidence_block(2, lower))
    delta = merged_cost - first_cost
    assert delta >= 1
    near_limit = merged_cost + lower_cost - 1
    assert first_cost + lower_cost <= near_limit
    selected, omitted, reason = pack_evidence(
        (first, duplicate, lower),
        token_limit=near_limit,
        token_estimator=word_tokens,
    )
    assert selected == (merged,)
    assert omitted == ("c2", "c3")
    assert reason is None
    assert (
        sum(word_tokens(format_evidence_block(i, item)) for i, item in enumerate(selected, 1))
        <= near_limit
    )


def test_pack_evidence_uses_starting_8000_cap_and_skips_continue():
    assert SOURCE_CONTEXT_TOKEN_LIMIT == 8_000
    assert RECENT_HISTORY_TOKEN_LIMIT == 2_000
    first = candidate(" ".join(["one"] * 5_000), chunk_id="c1", passage_id="p1")
    second = candidate(" ".join(["two"] * 4_000), chunk_id="c2", passage_id="p2")
    third = candidate(" ".join(["three"] * 2_000), chunk_id="c3", passage_id="p3")

    selected, omitted, reason = pack_evidence(
        (first, second, third),
        token_estimator=lambda text: len(text.split()),
    )
    repeated = pack_evidence(
        (first, second, third),
        token_estimator=lambda text: len(text.split()),
    )

    assert [item.chunk_id for item in selected] == ["c1", "c3"]
    assert repeated == (selected, omitted, reason)
    assert omitted == ("c2",)
    assert reason is None


def test_pack_evidence_preserves_conflicting_sources_and_all_mappings():
    first_mapping = candidate("A", chunk_id="c1").mappings[0]
    second_mapping = replace(
        first_mapping,
        passage_id="passage-2",
        ordinal=1,
        start_offset=10,
        end_offset=20,
    )
    multi_mapping = candidate(
        "The value is one.",
        chunk_id="c1",
        source_id="source-1",
        source_version_id="version-1",
        passage_id="passage-1",
    )
    multi_mapping = replace(multi_mapping, mappings=(first_mapping, second_mapping))
    conflicting = candidate(
        "The value is two.",
        chunk_id="c2",
        source_id="source-2",
        source_version_id="version-2",
        passage_id="passage-1",
    )
    independent_same_text = candidate(
        "The value is one.",
        chunk_id="c3",
        source_id="source-3",
        source_version_id="version-3",
        passage_id="passage-1",
    )

    selected, omitted, reason = pack_evidence(
        (multi_mapping, conflicting, independent_same_text),
        token_estimator=lambda text: 1,
    )

    assert selected == (multi_mapping, conflicting, independent_same_text)
    assert selected[0].mappings == (first_mapping, second_mapping)
    assert omitted == ()
    assert reason is None


def test_pack_evidence_reports_empty_candidates_and_budget_omission():
    selected, omitted, reason = pack_evidence((), token_estimator=lambda text: 1)
    assert selected == ()
    assert omitted == ()
    assert reason == "no_candidates"

    selected, omitted, reason = pack_evidence(
        (candidate("large text", chunk_id="c1", passage_id="p1"),),
        token_limit=0,
        token_estimator=lambda text: 1,
    )
    assert selected == ()
    assert omitted == ("c1",)
    assert reason == "no_evidence_fit_budget"


def test_history_message_item_keeps_visible_user_and_answer_text():
    user = HistoryMessage("m1", 1, "user", "What does the PDF say?", "now", None)
    text_answer = HistoryMessage(
        "m2",
        2,
        "assistant",
        None,
        "now",
        "a1",
        json.dumps({"text": "Rainfall"}),
    )
    answer_key = HistoryMessage(
        "m3",
        3,
        "assistant",
        None,
        "now",
        "a2",
        json.dumps({"answer": "Two centimetres"}),
    )
    fallback = HistoryMessage(
        "m4",
        4,
        "assistant",
        None,
        "now",
        "a3",
        json.dumps({"claims": [{"text": "Rainfall"}]}),
    )

    assert history_message_item(user).text == "What does the PDF say?"
    assert history_message_item(text_answer).text == "Rainfall"
    assert history_message_item(answer_key).text == "Two centimetres"
    assert history_message_item(fallback).text == '{"claims":[{"text":"Rainfall"}]}'


@async_test
async def test_history_contains_only_accepted_visible_messages(store, original):
    questions, notebook, conversation, attempt, _, first, second = history_attempt(store, original)
    assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
    followup = submit_followup(questions, original, conversation, "One more question?")
    history = questions.load_question_history(notebook, conversation.id, followup.id)

    assert [
        (message.ordinal, message.role, message.user_text, message.answer_id)
        for message in history.messages
    ] == [
        (1, "user", "What does the PDF say?", None),
        (2, "assistant", None, first.id),
        (3, "user", "How much rainfall?", None),
        (4, "assistant", None, second.id),
        (5, "user", "And the next day?", None),
    ]
    assert history.messages[1].answer_payload_json is not None
    assert history.messages[3].answer_payload_json is not None
    assert all(
        message.role == "user" or message.answer_id is not None for message in history.messages
    )


@async_test
async def test_assemble_handoff_keeps_mappings_when_deduplicating_text(store, original):
    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    assert questions.begin_attempt(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
    )
    provider = configured_provider(store, context_limit=10_000)
    service = QuestionContextService(questions, provider)
    first = candidate("Rainfall evidence", chunk_id="c1", passage_id="p1")
    duplicate = candidate("  RAINFALL   evidence ", chunk_id="c2", passage_id="p2")

    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="What was recorded?",
        retrieval=retrieval_result((first, duplicate)),
        instructions="Answer using the evidence.",
    )

    assert len(packed.evidence) == 1
    assert packed.evidence[0].text == "Rainfall evidence"
    assert [mapping.retrieval_chunk_id for mapping in packed.evidence[0].mappings] == ["c1", "c2"]
    assert [mapping.passage_id for mapping in packed.evidence[0].mappings] == ["p1", "p2"]
    assert packed.omitted_candidate_ids == ("c2",)
    payload = packed.payload()
    assert payload["evidence"][0]["text"] == "Rainfall evidence"
    assert payload["evidence"][0]["mappings"] == [
        {
            "chunk_id": "c1",
            "passage_id": "p1",
            "ordinal": 0,
            "start_offset": None,
            "end_offset": None,
        },
        {
            "chunk_id": "c2",
            "passage_id": "p2",
            "ordinal": 0,
            "start_offset": None,
            "end_offset": None,
        },
    ]
    assert packed.input_text.count("Rainfall evidence") == 1


@async_test
async def test_assemble_handoff_preserves_covered_slice_mappings(store, original):
    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    assert questions.begin_attempt(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
    )
    provider = configured_provider(store, context_limit=10_000)
    service = QuestionContextService(questions, provider)
    first = candidate(
        "alpha beta",
        chunk_id="c1",
        passage_id="p1",
        start_offset=0,
        end_offset=50,
    )
    covered_by_one = candidate(
        "beta",
        chunk_id="c2",
        passage_id="p1",
        start_offset=20,
        end_offset=30,
    )
    second = candidate(
        "gamma delta",
        chunk_id="c3",
        passage_id="p1",
        start_offset=50,
        end_offset=100,
    )
    covered_by_union = candidate(
        "beta gamma",
        chunk_id="c4",
        passage_id="p1",
        start_offset=20,
        end_offset=70,
    )

    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="What was recorded?",
        retrieval=retrieval_result((first, covered_by_one, second, covered_by_union)),
        instructions="Answer using the evidence.",
    )

    assert [item.text for item in packed.evidence] == ["alpha beta", "gamma delta"]
    assert packed.omitted_candidate_ids == ("c2", "c4")
    mappings = [
        mapping for evidence in packed.payload()["evidence"] for mapping in evidence["mappings"]
    ]
    assert {
        (
            mapping["chunk_id"],
            mapping["passage_id"],
            mapping["start_offset"],
            mapping["end_offset"],
        )
        for mapping in mappings
    } == {
        ("c1", "p1", 0, 50),
        ("c2", "p1", 20, 30),
        ("c3", "p1", 50, 100),
        ("c4", "p1", 20, 70),
    }
    assert "beta gamma" not in packed.input_text


@async_test
async def test_assemble_revalidates_merged_mappings_after_preflight_trim(store, original):
    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    assert questions.begin_attempt(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
    )
    first = candidate(
        "alpha beta",
        chunk_id="c1",
        passage_id="p1",
        start_offset=0,
        end_offset=96,
    )
    covering = candidate(
        "gamma delta",
        chunk_id="c3",
        passage_id="p1",
        start_offset=64,
        end_offset=160,
    )
    covered = candidate(
        "beta gamma",
        chunk_id="c2",
        passage_id="p1",
        start_offset=32,
        end_offset=128,
    )
    merged_first = replace(first, mappings=(*first.mappings, *covered.mappings))
    instructions = "Answer using evidence."
    initial_input = format_request_input("What was recorded?", (merged_first, covering), (), None)
    final_input = format_request_input("What was recorded?", (first,), (), None)

    def request_tokens(input_text: str) -> int:
        return len(f"{instructions}\n\n{input_text}".split())

    assert request_tokens(initial_input) > request_tokens(final_input)
    provider = configured_provider(
        store,
        context_limit=request_tokens(final_input) + 1536,
        token_counter=lambda text: len(text.split()),
    )
    service = QuestionContextService(questions, provider)

    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="What was recorded?",
        retrieval=retrieval_result((first, covering, covered)),
        instructions=instructions,
    )

    assert packed.budget.fits is True
    assert packed.evidence == (first,)
    assert packed.omitted_candidate_ids == ("c2", "c3")
    assert packed.input_text == final_input
    assert "p1@0:96" in packed.input_text
    assert "p1@32:128" not in packed.input_text
    assert "p1@64:160" not in packed.input_text
    assert packed.payload()["evidence"][0]["mappings"] == [
        {
            "chunk_id": "c1",
            "passage_id": "p1",
            "ordinal": 0,
            "start_offset": 0,
            "end_offset": 96,
        }
    ]


@async_test
async def test_assemble_enforces_source_cap_after_mapping_merge_with_generous_model(
    store, original
):
    provider = configured_provider(
        store,
        context_limit=1_000_000,
        token_counter=lambda text: 1,
    )

    def word_tokens(text: str) -> int:
        return len(text.split())

    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    assert questions.begin_attempt(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
    )
    first = candidate(
        "alpha beta",
        chunk_id="c1",
        passage_id="p1",
        start_offset=0,
        end_offset=20,
    )
    duplicate = candidate(
        "alpha beta",
        chunk_id="c2",
        passage_id="p2",
        start_offset=0,
        end_offset=20,
    )
    exact_limit = word_tokens(format_evidence_block(1, first))
    exact = await QuestionContextService(
        questions,
        provider,
        source_token_limit=exact_limit,
        token_estimator=word_tokens,
    ).assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="What was recorded?",
        retrieval=retrieval_result((first, duplicate)),
        instructions="Answer using the evidence.",
    )
    assert exact.budget.fits is True
    assert exact.evidence == (first,)
    assert exact.omitted_candidate_ids == ("c2",)
    assert (
        sum(word_tokens(format_evidence_block(i, item)) for i, item in enumerate(exact.evidence, 1))
        <= exact_limit
    )

    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    assert questions.begin_attempt(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
    )
    first = candidate(
        "alpha beta gamma",
        chunk_id="c1",
        passage_id="p1",
        start_offset=0,
        end_offset=30,
    )
    duplicate = candidate(
        "alpha beta gamma",
        chunk_id="c2",
        passage_id="p2",
        start_offset=0,
        end_offset=30,
    )
    lower = candidate(
        "tail",
        chunk_id="c3",
        passage_id="p3",
        start_offset=0,
        end_offset=4,
    )
    first_cost = word_tokens(format_evidence_block(1, first))
    merged = replace(first, mappings=(*first.mappings, *duplicate.mappings))
    merged_cost = word_tokens(format_evidence_block(1, merged))
    lower_cost = word_tokens(format_evidence_block(2, lower))
    assert merged_cost > first_cost
    near_limit = merged_cost + lower_cost - 1
    near = await QuestionContextService(
        questions,
        provider,
        source_token_limit=near_limit,
        token_estimator=word_tokens,
    ).assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="What was recorded?",
        retrieval=retrieval_result((first, duplicate, lower)),
        instructions="Answer using the evidence.",
    )
    assert near.budget.fits is True
    assert near.evidence == (merged,)
    assert near.omitted_candidate_ids == ("c2", "c3")
    assert (
        sum(word_tokens(format_evidence_block(i, item)) for i, item in enumerate(near.evidence, 1))
        <= near_limit
    )


@async_test
async def test_request_budget_uses_defaults_schema_and_raw_provider_count(store):
    service = configured_provider(
        store,
        context_limit=5_000,
        token_counter=lambda text: len(text.split()),
    )
    budget = RequestBudget(service)

    generation = await budget.check(
        "generation",
        instructions="Use evidence.",
        input_text="Question",
        schema={"type": "object", "required": ["answer"]},
    )
    assert generation.call_type == "generation"
    assert generation.model == DEFAULT_GENERATION_MODEL
    assert generation.input_tokens == 4
    assert generation.output_allowance_tokens == 1024
    assert generation.safety_margin_tokens == 512
    assert generation.model_limit_tokens == 5_000
    assert generation.model_output_limit_tokens == 65_536
    assert generation.total_tokens == 4 + 1024 + 512
    assert generation.fits is True
    assert generation.error_code is None

    summary = await budget.require_fit("summary", instructions="Summarize", input_text="Messages")
    assert summary.model == DEFAULT_CHECKER_MODEL
    assert summary.output_allowance_tokens == 512
    assert summary.safety_margin_tokens == 512
    assert summary.fits is True

    for call_type, model, output in (
        ("generation", DEFAULT_GENERATION_MODEL, 1024),
        ("support_check", DEFAULT_CHECKER_MODEL, 512),
        ("summary", DEFAULT_CHECKER_MODEL, 512),
        ("format_repair", DEFAULT_GENERATION_MODEL, 1024),
        ("citation_retry", DEFAULT_GENERATION_MODEL, 1024),
    ):
        report = await budget.check(
            call_type,
            instructions="Use evidence.",
            input_text="Question",
        )
        assert report.call_type == call_type
        assert report.model == model
        assert report.input_tokens == 3
        assert report.output_allowance_tokens == output
        assert report.safety_margin_tokens == 512
        assert report.total_tokens == 3 + output + 512
        assert report.fits is True

    overridden = await budget.check(
        "generation",
        instructions="Use evidence.",
        input_text="Question",
        model=DEFAULT_CHECKER_MODEL,
        output_allowance_tokens=200,
        safety_margin_tokens=0,
    )
    assert overridden.model == DEFAULT_CHECKER_MODEL
    assert overridden.output_allowance_tokens == 200
    assert overridden.safety_margin_tokens == 0
    assert overridden.model_limit_tokens == 5_000
    assert overridden.model_output_limit_tokens == 32_768
    assert overridden.total_tokens == 3 + 200
    assert overridden.fits is True

    capped = configured_provider(
        store,
        context_limit=200_000,
        token_counter=lambda text: 10,
    )
    capped_budget = RequestBudget(capped)
    over_output_cap = await capped_budget.check(
        "generation",
        instructions="Use evidence.",
        input_text="Question",
        output_allowance_tokens=65_537,
    )
    assert over_output_cap.model_output_limit_tokens == 65_536
    assert over_output_cap.total_tokens == 10 + 65_537 + 512
    assert over_output_cap.total_tokens <= over_output_cap.model_limit_tokens
    assert over_output_cap.fits is False
    assert over_output_cap.error_code == "budget_exceeded"
    with pytest.raises(QuestionBudgetError) as over_output:
        await capped_budget.require_fit(
            "generation",
            instructions="Use evidence.",
            input_text="Question",
            output_allowance_tokens=65_537,
        )
    assert over_output.value.code == "budget_exceeded"
    at_output_cap = await capped_budget.check(
        "generation",
        instructions="Use evidence.",
        input_text="Question",
        output_allowance_tokens=65_536,
    )
    assert at_output_cap.fits is True

    for value in (0, True):
        with pytest.raises(ValueError):
            await budget.check(
                "generation",
                instructions="Use evidence.",
                input_text="Question",
                output_allowance_tokens=value,
            )
    for margin in (-1, True):
        with pytest.raises(ValueError):
            await budget.check(
                "generation",
                instructions="Use evidence.",
                input_text="Question",
                safety_margin_tokens=margin,
            )
    with pytest.raises(ValueError):
        await budget.check(
            "settings_test",
            instructions="Use evidence.",
            input_text="Question",
        )
    with pytest.raises(ValueError):
        await budget.check(
            "generation",
            instructions="Use evidence.",
            input_text="Question",
            model=" ",
        )


@async_test
async def test_request_budget_rejects_over_budget_and_surfaces_preflight_failures(
    store,
):
    service = configured_provider(
        store,
        context_limit=400,
        token_counter=lambda text: 100,
    )
    budget = RequestBudget(service)

    over = await budget.check(
        "generation",
        instructions="Use evidence.",
        input_text="Question",
        output_allowance_tokens=100,
        safety_margin_tokens=250,
    )
    assert over.total_tokens == 450
    assert over.fits is False
    assert over.error_code == "budget_exceeded"
    with pytest.raises(QuestionBudgetError) as failure:
        await budget.require_fit(
            "generation",
            instructions="Use evidence.",
            input_text="Question",
            output_allowance_tokens=100,
            safety_margin_tokens=250,
        )
    assert failure.value.code == "budget_exceeded"
    assert failure.value.report is not None and failure.value.report.fits is False

    with pytest.raises(QuestionBudgetError) as unknown:
        await budget.check(
            "generation",
            instructions="Use evidence.",
            input_text="Question",
            model="not-discovered",
        )
    assert unknown.value.code == "model_limit_unknown"

    failing = configured_provider(store, fail_count=True)
    with pytest.raises(QuestionBudgetError) as count_failure:
        await RequestBudget(failing).check(
            "generation", instructions="Use evidence.", input_text="Question"
        )
    assert count_failure.value.code == "token_count_failed"

    store.replace_provider_model_catalog_info(
        "google-gemini",
        (ProviderModelInfo(DEFAULT_GENERATION_MODEL),),
    )
    with pytest.raises(QuestionBudgetError) as missing_limit:
        await budget.check(
            "generation",
            instructions="Use evidence.",
            input_text="Question",
        )
    assert missing_limit.value.code == "model_limit_unknown"


@async_test
async def test_request_budget_propagates_cancellation():
    class CancellingProvider:
        def call_budget_defaults(self, call_type: str):
            return ("model", 10, 5)

        def model_token_limits(self, model: str):
            return ProviderModelInfo("model", 100, 50)

        async def count_input_tokens(self, **kwargs):
            raise ProviderCancelled(possibly_processed=False)

    with pytest.raises(asyncio.CancelledError):
        await RequestBudget(cast(Any, CancellingProvider())).check(
            "generation", instructions="Use evidence.", input_text="Question"
        )

    class FailedProvider(CancellingProvider):
        async def count_input_tokens(self, **kwargs):
            raise ProviderFailure("provider_unavailable", "Unavailable")

    with pytest.raises(QuestionBudgetError) as failure:
        await RequestBudget(cast(Any, FailedProvider())).check(
            "generation", instructions="Use evidence.", input_text="Question"
        )
    assert failure.value.code == "token_count_failed"


def test_conversation_state_validates_versioned_shape():
    state = ConversationState(
        "Summary",
        facts=(),
        decisions=(),
        open_questions=("What next?",),
    )
    assert ConversationState.from_json(state.to_json()) == state
    assert state.to_json() == (
        '{"decisions":[],"facts":[],"open_questions":["What next?"],'
        '"schema_version":1,"summary":"Summary"}'
    )
    invalid_payloads = (
        '{"schema_version":2,"summary":"x"}',
        "not json",
        '{"schema_version":1,"summary":"","facts":[],"decisions":[],"open_questions":[]}',
        '{"schema_version":1,"summary":"x","facts":[],"decisions":[]}',
        '{"schema_version":1,"summary":"x","facts":[],"decisions":[],'
        '"open_questions":[],"extra":true}',
        '{"schema_version":1,"summary":"x","facts":[],"decisions":[],"open_questions":[]}',
    )
    for payload in invalid_payloads[:5]:
        with pytest.raises(QuestionContextError):
            ConversationState.from_json(payload)
    with pytest.raises(QuestionContextError):
        ConversationState.from_payload(
            {
                "schema_version": 1,
                "summary": "x",
                "facts": [{"text": "", "message_ordinals": [1]}],
                "decisions": [],
                "open_questions": [],
            }
        )
    with pytest.raises(QuestionContextError):
        ConversationState.from_payload(
            {
                "schema_version": 1,
                "summary": "x",
                "facts": [{"text": "fact", "message_ordinals": [0]}],
                "decisions": [],
                "open_questions": [],
            }
        )


@async_test
async def test_assemble_summarizes_older_history_and_saves_versioned_context(store, original):
    questions, notebook, conversation, attempt, result, first, second = history_attempt(
        store, original
    )
    summary_inputs: list[str] = []
    provider = configured_provider(
        store,
        context_limit=10_000,
        on_summary=lambda _number, body: summary_inputs.append(body["input"]),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=9,
        token_estimator=lambda text: len(text.split()),
    )
    source_version = result.citations[0].source_version_id
    evidence = candidate(
        "Rainfall was recorded on both days.",
        chunk_id="chunk-1",
        source_id=result.citations[0].source_id,
        source_version_id=source_version,
        passage_id=result.citations[0].passage_id,
    )

    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval_result((evidence,)),
        instructions="Answer using the evidence.",
        schema={"type": "object", "required": ["answer"]},
    )

    assert [message.ordinal for message in packed.history_messages] == [3, 4]
    assert packed.history_messages[0].text == "How much rainfall?"
    assert packed.history_messages[1].text == "Two centimetres"
    assert packed.history_answer_ids == (second.id,)
    assert packed.history_state is not None
    assert packed.history_state.summary == "Summary 1"
    assert packed.history_state.facts[0].message_ordinals == (1,)
    assert packed.history_context_id is not None
    assert packed.budget.fits is True
    assert packed.budget.call_type == "generation"
    assert packed.retrieval_settings.index_version_ids == ("index-1",)
    assert "Rainfall was recorded on both days." in packed.input_text
    assert "Summary 1" in packed.input_text
    assert all("Summary 1" not in item.text for item in packed.evidence)
    assert all("Prior question" not in item.text for item in packed.evidence)
    assert packed.evidence == (evidence,)
    assert packed.evidence[0].mappings == evidence.mappings
    assert first.id not in packed.history_answer_ids
    assert len(summary_inputs) == 1
    assert "1 (user): What does the PDF say?" in summary_inputs[0]
    assert "2 (assistant): Rainfall" in summary_inputs[0]
    payload = packed.payload()
    assert payload["schema_version"] == 1
    assert payload["history_context_id"] == packed.history_context_id
    assert payload["history_messages"] == [message.payload() for message in packed.history_messages]
    assert payload["history_state"] == packed.history_state.payload()
    assert payload["budget"] == packed.budget.payload()
    assert payload["retrieval_settings"] == packed.retrieval_settings.payload()
    assert payload["evidence"][0]["mappings"] == [
        {
            "chunk_id": evidence.mappings[0].retrieval_chunk_id,
            "passage_id": evidence.mappings[0].passage_id,
            "ordinal": evidence.mappings[0].ordinal,
            "start_offset": evidence.mappings[0].start_offset,
            "end_offset": evidence.mappings[0].end_offset,
        }
    ]

    with store.database.connect() as connection:
        context = connection.execute(
            "SELECT through_ordinal,schema_version,payload_json FROM qa_follow_up_contexts "
            "WHERE id=?",
            (packed.history_context_id,),
        ).fetchone()
        assert context is not None
        assert context["through_ordinal"] == 2
        assert context["schema_version"] == CONVERSATION_STATE_SCHEMA_VERSION
        assert json.loads(context["payload_json"])["schema_version"] == 1
        versions = connection.execute(
            "SELECT source_id,source_version_id FROM qa_follow_up_versions WHERE context_id=?",
            (packed.history_context_id,),
        ).fetchall()
        assert {(row["source_id"], row["source_version_id"]) for row in versions} == {
            (result.citations[0].source_id, result.citations[0].source_version_id)
        }
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(usage) == 1
    assert usage[0].outcome == "completed"
    assert usage[0].parent_request_id == attempt.id
    assert first.id != second.id
    assert questions.begin_generation(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        passages=(),
        history_answer_ids=packed.history_answer_ids,
        history_context_id=packed.history_context_id,
    )
    with store.database.connect() as connection:
        used = connection.execute(
            "SELECT source_id,source_version_id FROM qa_used_versions WHERE attempt_id=?",
            (attempt.id,),
        ).fetchall()
        assert {(row["source_id"], row["source_version_id"]) for row in used} == {
            (result.citations[0].source_id, result.citations[0].source_version_id)
        }


@async_test
async def test_assemble_splits_oversized_summary_batches_and_records_each_call(store, original):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)
    summary_inputs: list[str] = []

    def token_counter(text: str) -> int:
        message_lines = sum(
            1 for line in text.splitlines() if re.match(r"\d+ \((?:user|assistant)\):", line)
        )
        return 100 + 500 * message_lines

    provider = configured_provider(
        store,
        context_limit=2_500,
        token_counter=token_counter,
        on_summary=lambda _number, body: summary_inputs.append(body["input"]),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=0,
    )
    evidence = candidate(
        "Specific evidence.",
        chunk_id="chunk-1",
        source_id=result.citations[0].source_id,
        source_version_id=result.citations[0].source_version_id,
        passage_id=result.citations[0].passage_id,
    )

    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval_result((evidence,)),
        instructions="Answer using the evidence.",
    )

    assert len(summary_inputs) == 2
    assert "1 (user): What does the PDF say?" in summary_inputs[0]
    assert "2 (assistant): Rainfall" in summary_inputs[0]
    assert "3 (user)" not in summary_inputs[0]
    assert "4 (assistant)" not in summary_inputs[0]
    assert "Existing conversation state:" in summary_inputs[1]
    assert "Summary 1" in summary_inputs[1]
    assert "3 (user): How much rainfall?" in summary_inputs[1]
    assert "4 (assistant): Two centimetres" in summary_inputs[1]
    assert packed.history_state is not None
    assert packed.history_state.summary == "Summary 2"
    assert packed.history_context_id is not None
    assert packed.history_messages == ()
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert [row.outcome for row in usage] == ["completed", "completed"]
    assert {row.parent_request_id for row in usage} == {attempt.id}
    with store.database.connect() as connection:
        context = connection.execute(
            "SELECT through_ordinal,schema_version,payload_json FROM qa_follow_up_contexts "
            "WHERE id=?",
            (packed.history_context_id,),
        ).fetchone()
        assert context is not None
        assert context["through_ordinal"] == 4
        assert context["schema_version"] == 1
        assert json.loads(context["payload_json"])["summary"] == "Summary 2"


@async_test
async def test_assemble_incrementally_summarizes_new_history_from_saved_context(store, original):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)
    summary_inputs: list[str] = []
    provider = configured_provider(
        store,
        context_limit=10_000,
        on_summary=lambda _number, body: summary_inputs.append(body["input"]),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=9,
        token_estimator=lambda text: len(text.split()),
    )
    citation = result.citations[0]
    evidence = candidate(
        "Rainfall evidence",
        chunk_id="chunk-1",
        source_id=citation.source_id,
        source_version_id=citation.source_version_id,
        passage_id=citation.passage_id,
    )
    retrieval = retrieval_result((evidence,))
    initial = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval,
        instructions="Answer using the evidence.",
    )
    assert initial.history_context_id is not None
    assert len(summary_inputs) == 1
    assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
    followup = submit_followup(questions, original, conversation, "What about tomorrow?")
    summary_inputs.clear()

    incremental_service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=6,
        token_estimator=lambda text: len(text.split()),
    )
    packed = await incremental_service.assemble(
        notebook,
        conversation.id,
        followup.id,
        owner_instance_id=followup.owner_instance_id,
        question_text="What about tomorrow?",
        retrieval=retrieval,
        instructions="Answer using the evidence.",
    )

    assert len(summary_inputs) == 1
    assert "Existing conversation state:" in summary_inputs[0]
    assert "Summary 1" in summary_inputs[0]
    assert "3 (user): How much rainfall?" in summary_inputs[0]
    assert "4 (assistant): Two centimetres" in summary_inputs[0]
    assert "5 (user)" not in summary_inputs[0]
    assert "1 (user): What does" not in summary_inputs[0]
    assert packed.history_state is not None
    assert packed.history_state.summary == "Summary 2"
    assert [message.ordinal for message in packed.history_messages] == [5]
    assert packed.history_messages[0].text == "And the next day?"
    assert packed.history_context_id is not None
    assert packed.history_context_id != initial.history_context_id
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(usage) == 2
    assert {row.outcome for row in usage} == {"completed"}
    assert {row.parent_request_id for row in usage} == {attempt.id, followup.id}
    with store.database.connect() as connection:
        context = connection.execute(
            "SELECT through_ordinal,schema_version,payload_json FROM qa_follow_up_contexts "
            "WHERE id=?",
            (packed.history_context_id,),
        ).fetchone()
        assert context is not None
        assert context["through_ordinal"] == 4
        assert json.loads(context["payload_json"])["summary"] == "Summary 2"
        versions = connection.execute(
            "SELECT source_id,source_version_id FROM qa_follow_up_versions WHERE context_id=?",
            (packed.history_context_id,),
        ).fetchall()
        assert {(row["source_id"], row["source_version_id"]) for row in versions} == {
            (citation.source_id, citation.source_version_id)
        }


@async_test
async def test_assemble_reuses_saved_context_without_summarizing_again(store, original):
    questions, notebook, conversation, attempt, result, _, second = history_attempt(store, original)
    provider = configured_provider(store, context_limit=10_000)
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=9,
        token_estimator=lambda text: len(text.split()),
    )
    retrieval = retrieval_result((candidate("Rainfall evidence", chunk_id="chunk-1"),))
    first = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval,
        instructions="Answer using the evidence.",
    )
    assert first.history_context_id is not None
    summary_calls = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(summary_calls) == 1
    assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
    pdf = original[2]
    selected = SelectedPdf(pdf.item.source_id, pdf.item.source_version_id)
    owner = f"core-{new_id()}"
    follow_up = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="Another follow-up?",
        picker_revision=conversation.picker_revision,
        selected=[selected],
    ).attempt
    assert questions.begin_attempt(notebook, conversation.id, follow_up.id, owner_instance_id=owner)
    assert (
        questions.load_question_history(notebook, conversation.id, follow_up.id).context is not None
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=100,
        token_estimator=lambda text: len(text.split()),
    )
    reused = await service.assemble(
        notebook,
        conversation.id,
        follow_up.id,
        owner_instance_id=owner,
        question_text="Another follow-up?",
        retrieval=retrieval,
        instructions="Answer using the evidence.",
    )
    assert reused.history_context_id == first.history_context_id
    assert reused.history_state == first.history_state
    assert len([row for row in provider.usage() if row.call_type == "summary"]) == 1
    assert second.id in reused.history_answer_ids


@async_test
async def test_assemble_prevents_late_summary_after_stop(store, original):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)
    stopped = {"value": False}

    def on_summary(_number, _body):
        stopped["value"] = True

    provider = configured_provider(store, context_limit=10_000, on_summary=on_summary)
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    with pytest.raises(asyncio.CancelledError):
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Answer using the evidence.",
            should_stop=lambda: stopped["value"],
        )
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_follow_up_versions").fetchone()[0] == 0


@pytest.mark.parametrize("invalidation", ["stop", "source_trash"])
@async_test
async def test_assemble_rejects_invalidated_attempt_without_saving_context(
    store, original, invalidation
):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)

    def on_summary(_number, _body):
        if invalidation == "stop":
            assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
        else:
            store.trash_source(result.citations[0].source_id, "2099-01-01T00:00:00.000000Z")

    provider = configured_provider(store, context_limit=10_000, on_summary=on_summary)
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    with pytest.raises(QuestionNotRetrievable):
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Answer using the evidence.",
        )
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_follow_up_versions").fetchone()[0] == 0


@pytest.mark.parametrize("invalidation", ["stop", "source_trash"])
@async_test
async def test_summary_admission_rejects_invalidation_during_token_count(
    store, original, invalidation
):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)
    summary_counts = {"count": 0}
    summary_requests: list[dict[str, Any]] = []

    def on_count(body):
        instruction = body.get("systemInstruction", {})
        parts = instruction.get("parts", [])
        if not parts or not parts[0].get("text", "").startswith("Summarize older messages"):
            return
        summary_counts["count"] += 1
        if summary_counts["count"] != 1:
            return
        if invalidation == "stop":
            assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
        else:
            store.trash_source(result.citations[0].source_id, "2099-01-01T00:00:00.000000Z")

    provider = configured_provider(
        store,
        context_limit=10_000,
        on_count=on_count,
        on_summary=lambda _number, body: summary_requests.append(body),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    with pytest.raises(QuestionNotRetrievable):
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Answer using the evidence.",
        )
    assert summary_counts["count"] == 1
    assert summary_requests == []
    assert [row for row in provider.usage() if row.call_type == "summary"] == []
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_follow_up_versions").fetchone()[0] == 0


@pytest.mark.parametrize("invalidation", ["stop", "source_trash"])
@async_test
async def test_summary_admission_blocks_later_batch_after_invalidation(
    store, original, invalidation
):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)

    def token_counter(text: str) -> int:
        message_lines = sum(
            1 for line in text.splitlines() if re.match(r"\d+ \((?:user|assistant)\):", line)
        )
        return 100 + 500 * message_lines

    summary_counts = {"count": 0}
    summary_requests: list[dict[str, Any]] = []

    def on_count(body):
        instruction = body.get("systemInstruction", {})
        parts = instruction.get("parts", [])
        if not parts or not parts[0].get("text", "").startswith("Summarize older messages"):
            return
        summary_counts["count"] += 1
        if summary_counts["count"] != 3:
            return
        if invalidation == "stop":
            assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
        else:
            store.trash_source(result.citations[0].source_id, "2099-01-01T00:00:00.000000Z")

    provider = configured_provider(
        store,
        context_limit=2_500,
        token_counter=token_counter,
        on_count=on_count,
        on_summary=lambda _number, body: summary_requests.append(body),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=0,
    )
    with pytest.raises(QuestionNotRetrievable):
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Answer using the evidence.",
        )
    assert summary_counts["count"] == 3
    assert len(summary_requests) == 1
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(usage) == 1
    assert usage[0].outcome == "completed"
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_follow_up_versions").fetchone()[0] == 0


@pytest.mark.parametrize("invalidation", ["source_trash", "readiness_removed"])
@async_test
async def test_assemble_rechecks_selected_source_eligibility_before_saving_context(
    store, original, invalidation, monkeypatch
):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)
    provider = configured_provider(store, context_limit=10_000)
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    original_save = questions.save_question_context

    def save_after_invalidation(*args, **kwargs):
        source_id = result.citations[0].source_id
        if invalidation == "source_trash":
            store.trash_source(source_id, "2099-01-01T00:00:00.000000Z")
        else:
            with store._transaction() as connection:
                connection.execute(
                    "DELETE FROM source_readiness_indexes WHERE source_id=?", (source_id,)
                )
                connection.execute("DELETE FROM source_readiness WHERE source_id=?", (source_id,))
        return original_save(*args, **kwargs)

    monkeypatch.setattr(questions, "save_question_context", save_after_invalidation)
    with pytest.raises(QuestionNotRetrievable):
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Answer using the evidence.",
        )
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_follow_up_versions").fetchone()[0] == 0
        row = connection.execute(
            "SELECT history_context_id,status FROM qa_attempts WHERE id=?", (attempt.id,)
        ).fetchone()
        assert row["history_context_id"] is None
        assert row["status"] == "interrupted"


@async_test
async def test_assemble_rejects_owner_mismatch_without_summarizing(store, original):
    questions, notebook, conversation, attempt, _, _, _ = history_attempt(store, original)
    provider = configured_provider(store, context_limit=10_000)
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    with pytest.raises(QuestionNotRetrievable) as failure:
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id="core-wrong-owner",
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Answer using the evidence.",
        )
    assert failure.value.reason_code == "owner_mismatch"
    assert [row for row in provider.usage() if row.call_type == "summary"] == []
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0


@async_test
async def test_summary_call_retries_provider_503_and_records_completed_usage(store, original):
    questions, notebook, conversation, attempt, _, _, _ = history_attempt(store, original)
    provider = configured_provider(
        store,
        context_limit=10_000,
        summary_failures=1,
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
        instructions="Answer using the evidence.",
    )
    assert packed.history_state is not None
    assert packed.history_state.summary == "Summary 1"
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(usage) == 1
    assert usage[0].outcome == "completed"
    assert usage[0].parent_request_id == attempt.id


@async_test
async def test_summary_send_uses_checked_model_and_allowance_after_settings_switch(store, original):
    questions, notebook, conversation, attempt, _, _, _ = history_attempt(store, original)
    switched = {"value": False}
    summary_requests: list[dict[str, Any]] = []
    provider_ref: dict[str, ProviderService] = {}

    def on_count(body):
        instruction = body.get("systemInstruction", {})
        parts = instruction.get("parts", [])
        if switched["value"] or not parts:
            return
        if not parts[0].get("text", "").startswith("Summarize older messages"):
            return
        switched["value"] = True
        provider_ref["service"].save(
            ProviderSettingsUpdate(
                generation_model=DEFAULT_GENERATION_MODEL,
                checker_model="gemini-4-hydrogen",
                free_tier_acknowledged=True,
                output_token_allowance=256,
            )
        )

    provider = configured_provider(
        store,
        context_limit=10_000,
        on_count=on_count,
        on_summary=lambda _number, body: summary_requests.append(body),
    )
    provider_ref["service"] = provider
    store.replace_provider_model_catalog_info(
        "google-gemini",
        (
            ProviderModelInfo(DEFAULT_GENERATION_MODEL, 10_000, 65_536),
            ProviderModelInfo(DEFAULT_CHECKER_MODEL, 10_000, 32_768),
            ProviderModelInfo("gemini-4-hydrogen", 10_000, 65_536),
        ),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
        instructions="Answer using the evidence.",
    )
    assert switched["value"] is True
    assert provider.state()["checker_model"] == "gemini-4-hydrogen"
    assert provider.state()["output_token_allowance"] == 256
    assert len(summary_requests) == 1
    assert summary_requests[0]["model"] == DEFAULT_CHECKER_MODEL
    assert summary_requests[0]["generation_config"]["max_output_tokens"] == 512
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(usage) == 1
    assert usage[0].model == DEFAULT_CHECKER_MODEL
    assert packed.history_state is not None
    assert packed.history_state.summary == "Summary 1"
    assert packed.budget.output_allowance_tokens == 256


@async_test
async def test_summary_retry_admission_blocks_request_after_stop_during_retry(store, original):
    questions, notebook, conversation, attempt, _, _, _ = history_attempt(store, original)
    attempts = {"count": 0}
    summary_requests: list[dict[str, Any]] = []

    def on_summary_attempt(number, _body):
        attempts["count"] = number
        if number == 1:
            assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"

    provider = configured_provider(
        store,
        context_limit=10_000,
        summary_failures=1,
        on_summary_attempt=on_summary_attempt,
        on_summary=lambda _number, body: summary_requests.append(body),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    with pytest.raises(QuestionNotRetrievable):
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Answer using the evidence.",
        )
    assert attempts["count"] == 1
    assert summary_requests == []
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(usage) == 1
    assert usage[0].outcome == "failed"
    assert usage[0].error_code == "question_call_not_admitted"
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_follow_up_versions").fetchone()[0] == 0


@pytest.mark.parametrize("retry_mode", ["http", "connect"])
@pytest.mark.parametrize("invalidation", ["stop", "source_trash"])
@async_test
async def test_summary_retry_rechecks_admission_after_backoff(
    store, original, monkeypatch, retry_mode, invalidation
):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)
    backoff_started = asyncio.Event()
    backoff_release = asyncio.Event()

    async def paused_wait(_delay, _deadline):
        backoff_started.set()
        await backoff_release.wait()

    monkeypatch.setattr("core.providers.gemini._wait_before_retry", paused_wait)
    attempts = {"count": 0}
    summary_requests: list[dict[str, Any]] = []

    def on_summary_attempt(number, _body):
        attempts["count"] = number

    provider = configured_provider(
        store,
        context_limit=10_000,
        summary_failures=1 if retry_mode == "http" else 0,
        summary_connect_failures=1 if retry_mode == "connect" else 0,
        on_summary_attempt=on_summary_attempt,
        on_summary=lambda _number, body: summary_requests.append(body),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    task = asyncio.create_task(
        service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Answer using the evidence.",
        )
    )
    await asyncio.wait_for(backoff_started.wait(), 5)
    if invalidation == "stop":
        assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
    else:
        store.trash_source(result.citations[0].source_id, "2099-01-01T00:00:00.000000Z")
    backoff_release.set()
    with pytest.raises(QuestionNotRetrievable):
        await asyncio.wait_for(task, 5)
    assert attempts["count"] == 1
    assert summary_requests == []
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(usage) == 1
    assert usage[0].outcome == "failed"
    assert usage[0].error_code == "question_call_not_admitted"
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_follow_up_versions").fetchone()[0] == 0


@async_test
async def test_summary_timeout_records_unknown_usage_and_saves_no_context(store, original, caplog):
    questions, notebook, conversation, attempt, _, _, _ = history_attempt(store, original)
    provider = configured_provider(
        store,
        context_limit=10_000,
        summary_timeout=True,
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=4,
        token_estimator=lambda text: len(text.split()),
    )
    caplog.set_level(logging.DEBUG)
    with pytest.raises(PaidCallOutcomeUnknown):
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("SOURCE_ONLY_MARKER", chunk_id="chunk-1"),)),
            instructions="Answer using the evidence.",
        )
    usage = [row for row in provider.usage() if row.call_type == "summary"]
    assert len(usage) == 1
    assert usage[0].outcome == "unknown"
    assert usage[0].error_code == "paid_outcome_unknown"
    assert usage[0].parent_request_id == attempt.id
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_follow_up_versions").fetchone()[0] == 0
    assert "SOURCE_ONLY_MARKER" not in caplog.text
    assert "test-key" not in caplog.text


@async_test
async def test_assemble_trims_lowest_ranked_evidence_and_can_return_empty_reason(store, original):
    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    assert questions.begin_attempt(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
    )
    candidates = tuple(
        candidate(
            f"c{index} " + " ".join(["word"] * 300),
            chunk_id=f"c{index}",
            passage_id=f"p{index}",
        )
        for index in range(1, 4)
    )

    def request_tokens(input_text: str) -> int:
        return len(f"Do it.\n\n{input_text}".split())

    base_input = format_request_input("And the next day?", (), (), None)
    two_input = format_request_input("And the next day?", candidates[:2], (), None)
    three_input = format_request_input("And the next day?", candidates, (), None)
    assert request_tokens(three_input) > request_tokens(two_input)
    provider = configured_provider(
        store,
        context_limit=request_tokens(two_input) + 1536,
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=0,
    )
    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval_result(candidates),
        instructions="Do it.",
    )
    assert len(packed.evidence) == 2
    assert packed.omitted_candidate_ids == ("c3",)
    assert packed.budget.fits is True

    provider_empty = configured_provider(
        store,
        context_limit=request_tokens(base_input) + 1536,
    )
    service_empty = QuestionContextService(
        questions,
        provider_empty,
        recent_history_token_limit=0,
    )
    empty = await service_empty.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval_result(candidates),
        instructions="Do it.",
    )
    assert empty.evidence == ()
    assert empty.evidence_omission_reason == "no_evidence_fit_budget"
    assert empty.omitted_candidate_ids == ("c3", "c2", "c1")
    assert empty.budget.fits is True


@async_test
async def test_assemble_trims_evidence_before_moving_oldest_recent_history_to_summary(
    store, original
):
    questions, notebook, conversation, attempt, result, _, _ = history_attempt(store, original)
    summary_inputs: list[str] = []

    def token_counter(text: str) -> int:
        message_lines = sum(
            1 for line in text.splitlines() if re.match(r"\d+ \((?:user|assistant)\):", line)
        )
        evidence_tokens = 200 if "[Evidence " in text else 0
        return 100 + 500 * message_lines + evidence_tokens

    provider = configured_provider(
        store,
        context_limit=2_500,
        token_counter=token_counter,
        on_summary=lambda _number, body: summary_inputs.append(body["input"]),
    )
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=9,
        token_estimator=lambda text: len(text.split()),
    )
    citation = result.citations[0]
    evidence = candidate(
        "Rainfall evidence",
        chunk_id="chunk-1",
        source_id=citation.source_id,
        source_version_id=citation.source_version_id,
        passage_id=citation.passage_id,
    )

    packed = await service.assemble(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        question_text="And the next day?",
        retrieval=retrieval_result((evidence,)),
        instructions="Answer using the evidence.",
    )

    assert packed.evidence == ()
    assert packed.omitted_candidate_ids == ("chunk-1",)
    assert packed.evidence_omission_reason == "no_evidence_fit_budget"
    assert [message.ordinal for message in packed.history_messages] == [4]
    assert packed.history_messages[0].text == "Two centimetres"
    assert packed.history_state is not None
    assert packed.history_state.summary == "Summary 2"
    assert len(summary_inputs) == 2
    assert "1 (user)" in summary_inputs[0] and "2 (assistant)" in summary_inputs[0]
    assert "Existing conversation state:" in summary_inputs[1]
    assert "3 (user): How much rainfall?" in summary_inputs[1]
    assert "4 (assistant)" not in summary_inputs[1]
    assert packed.history_context_id is not None
    with store.database.connect() as connection:
        context = connection.execute(
            "SELECT through_ordinal,payload_json FROM qa_follow_up_contexts WHERE id=?",
            (packed.history_context_id,),
        ).fetchone()
        assert context is not None
        assert context["through_ordinal"] == 3
        assert json.loads(context["payload_json"])["summary"] == "Summary 2"


@async_test
async def test_assemble_fails_clearly_instead_of_truncating_an_over_budget_request(store, original):
    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    assert questions.begin_attempt(
        notebook,
        conversation.id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
    )
    base_input = format_request_input("And the next day?", (), (), None)
    base_tokens = len(f"Do it.\n\n{base_input}".split())
    provider = configured_provider(store, context_limit=base_tokens + 1535)
    service = QuestionContextService(
        questions,
        provider,
        recent_history_token_limit=0,
    )
    with pytest.raises(QuestionBudgetError) as failure:
        await service.assemble(
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
            question_text="And the next day?",
            retrieval=retrieval_result((candidate("Rainfall evidence", chunk_id="c1"),)),
            instructions="Do it.",
        )
    assert failure.value.code == "budget_exceeded"
    report = failure.value.report
    assert report is not None
    assert report.fits is False
    assert report.error_code == "budget_exceeded"
    assert report.input_tokens == base_tokens
    assert report.model_limit_tokens == base_tokens + 1535
    assert report.total_tokens == base_tokens + 1536
    assert report.total_tokens > report.model_limit_tokens
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
