"""Run source mutations against questions owned by the production startup worker."""

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import anyio
import httpx
import pytest
from pdf_fixtures import native_text_pdf
from test_import_cancellation import partial_pdf
from test_import_expiry import HEADERS, publish_import
from test_question_answering import (
    candidate_json,
    claim_json,
    interaction_response,
    request_kind,
    support_json,
)
from test_question_startup import (
    FIXTURE_KEY,
    create_chat,
    provider_models,
    save_provider,
    submit,
)
from test_question_startup import original as original
from test_question_startup import run_core as run_core
from test_question_startup import store as store
from test_replacement_safety import extract_candidate, finish_extraction, upload
from test_search_safety import prepare

from core.questions.citations import SavedPassageRef
from core.questions.conversations import ConversationStore
from core.search.handoff import SearchCoordinator
from core.search.query import QueryService

QUESTION = "What does this rainfall evidence say?"
OTHER_TEXT = "A separate rainfall source describes snowmelt."
REPLACEMENT_TEXT = "Replacement rainfall evidence reports a later observation."
WAIT = 15
STAGES = ("retrieval", "generation", "support_check")
INTERACTIONS = ["generation", "support_check"]


def publish_review(store, client, item, extraction, generation):
    confirmed = client.post(
        f"/extractions/{extraction}/review",
        headers=HEADERS,
        json={"decision": "confirmed", "generation": generation},
    ).raise_for_status()
    assert confirmed.json()["state"] == "confirmed"
    with store.database.connect() as connection:
        job = connection.execute(
            "SELECT job_id FROM search_handoffs "
            "WHERE extraction_version_id=? AND review_generation=?",
            (extraction, generation),
        ).fetchone()[0]
    index, guard = prepare(store, job)
    store.publish_readiness(job, item.source_id, item.source_version_id, [index], guard=guard)
    store.finish_step_attempt(job, "prepare", guard.expected_attempt_number, None)
    store.finish_job(job, "completed")
    return index


def ready_versions(client, notebook):
    ready = client.get(f"/notebooks/{notebook}/questions/ready-pdfs").raise_for_status().json()
    return {pdf["source_id"]: pdf["source_version_id"] for pdf in ready}


@pytest.mark.parametrize("stage", STAGES)
@pytest.mark.parametrize(
    ("mutation", "reason"),
    [
        pytest.param("picker", None, id="picker"),
        pytest.param("pending_replacement", None, id="pending-replacement"),
        pytest.param("failed_replacement", None, id="failed-replacement"),
        pytest.param("cancelled_replacement", None, id="cancelled-replacement"),
        pytest.param("unrelated_publication", None, id="unrelated-publication"),
        pytest.param("publication", "source_replaced", id="publication"),
        pytest.param("review_reconfirmation", "review_withdrawn", id="review-reconfirmation"),
        pytest.param("trash", "source_trashed", id="trash"),
    ],
)
def test_source_mutation_while_question_is_running(
    store, original, run_core, monkeypatch, stage, mutation, reason
):
    notebook, ingest_client, old = original
    run, embeddings = run_core
    item, extraction, index = old.item, old.extraction, old.index
    source_id = item.source_id
    review_generation = None
    if mutation == "review_reconfirmation":
        item = store.load_pdf_import(upload(ingest_client, notebook, partial_pdf(), source_id))
        extraction = finish_extraction(store, item.id)
        review_generation = 1
        index = publish_review(store, ingest_client, item, extraction, review_generation)
    other_source = None
    if mutation in {"picker", "unrelated_publication"}:
        content = native_text_pdf(OTHER_TEXT)
        other = publish_import(store, upload(ingest_client, notebook, content), content)
        other_source = other.item.source_id
    passage = store.load_extraction_report(extraction).passages[0]
    reference = SavedPassageRef(source_id, item.source_version_id, passage.id)
    passage_text = passage.text.strip()

    # The existing import helpers execute real extraction and publishing. Reserve
    # job claims for those helpers so the background runner cannot race them or
    # start an uncontrolled embedding worker.
    monkeypatch.setattr(
        SearchCoordinator, "claim_blocking_reason", lambda *_: "test_controls_import_jobs"
    )
    reached_stage, release_retrieval, retrieval_returned = Event(), Event(), Event()
    provider_cancelled = Event()
    provider_release: anyio.Event | None = None
    calls: list[str] = []
    counts: list[str] = []

    if stage == "retrieval":
        encode = QueryService.encode_query_for_generation

        def hold_encoded_query(self, **kwargs):
            encoded = encode(self, **kwargs)
            reached_stage.set()
            try:
                assert release_retrieval.wait(WAIT)
                return encoded
            finally:
                retrieval_returned.set()

        monkeypatch.setattr(QueryService, "encode_query_for_generation", hold_encoded_query)

    async def provider(request: httpx.Request) -> httpx.Response:
        nonlocal provider_release
        if request.url.path.endswith("/models"):
            return provider_models()
        if request.url.path.endswith(":countTokens"):
            counts.append(request.url.path)
            return httpx.Response(200, json={"totalTokens": 100})
        assert request.url.path.endswith("/interactions")
        body = json.loads(request.content)
        kind = request_kind(body["system_instruction"])
        calls.append(kind)
        packed = body["input"]
        assert passage_text in packed
        assert OTHER_TEXT not in packed and REPLACEMENT_TEXT not in packed
        if kind == "generation":
            assert f"source_version {item.source_version_id}" in packed
            response = candidate_json("full", claim_json("claim-1", passage_text, reference))
        else:
            assert kind == "support_check"
            response = support_json("fully_supported")
        if kind == stage:
            assert provider_release is None, "The held model call must not be replayed"
            provider_release = anyio.Event()
            reached_stage.set()
            try:
                with anyio.fail_after(WAIT):
                    await provider_release.wait()
            except anyio.get_cancelled_exc_class():
                # Model the provider returning a valid reply after interruption.
                provider_cancelled.set()
                with anyio.fail_after(WAIT, shield=True):
                    await provider_release.wait()
        return interaction_response(response)

    def mutate(client, path, picker):
        if mutation == "picker":
            assert other_source is not None
            changed = client.put(
                f"{path}/picker",
                json={
                    "expected_revision": picker["picker_revision"],
                    "source_ids": [other_source],
                },
            ).raise_for_status()
            assert changed.json()["picker_revision"] == picker["picker_revision"] + 1
            assert client.get(path).raise_for_status().json()["selected_source_ids"] == [
                other_source
            ]
        elif mutation == "review_reconfirmation":
            reopened = client.post(f"/extractions/{extraction}/review/reopen").raise_for_status()
            assert reopened.json()["state"] == "pending"
            assert reopened.json()["generation"] == 2
            assert source_id not in ready_versions(client, notebook)
        elif mutation == "trash":
            trashed = client.delete(f"/sources/{source_id}").raise_for_status()
            assert trashed.json()["source_id"] == source_id
            assert source_id not in ready_versions(client, notebook)
        else:
            target = source_id
            if mutation == "unrelated_publication":
                assert other_source is not None
                target = other_source
            content = native_text_pdf(REPLACEMENT_TEXT)
            candidate = store.load_pdf_import(upload(ingest_client, notebook, content, target))
            pdf_state = store.load_source_pdf_state(target)
            assert pdf_state is not None and pdf_state.pending_import_id == candidate.id
            if mutation in {"publication", "unrelated_publication"}:
                publish_import(store, candidate.id, content)
                assert ready_versions(client, notebook)[target] == candidate.source_version_id
            elif mutation == "failed_replacement":
                job = extract_candidate(store, candidate.id)
                prepare(store, job)
                store.finish_job(job, "failed", "controlled failure before publication")
                failed = store.load_pdf_import(candidate.id)
                assert (failed.state, failed.failure_code) == ("failed", "processing_failed")
            elif mutation == "cancelled_replacement":
                job = extract_candidate(store, candidate.id)
                cancelled = client.post(
                    f"/sources/{source_id}/imports/{candidate.id}/cancel"
                ).raise_for_status()
                assert cancelled.json() == {"job_id": job, "status": "cancelled"}
                failed = store.load_pdf_import(candidate.id)
                assert (failed.state, failed.failure_code) == ("failed", "processing_cancelled")
            else:
                assert mutation == "pending_replacement" and candidate.state == "pending"
        if reason is None:
            assert ready_versions(client, notebook)[source_id] == item.source_version_id

    def check(client):
        save_provider(client, FIXTURE_KEY)
        assert client.get("/provider/models").raise_for_status().json()["discovered"]
        path, picker = create_chat(client, notebook, source_id)
        conversation_id = path.rsplit("/", 1)[1]
        questions = ConversationStore(store)

        with ThreadPoolExecutor(max_workers=1) as executor:
            pending = executor.submit(submit, client, path, picker, QUESTION)
            try:
                assert reached_stage.wait(WAIT), "The startup worker did not reach the barrier"
                [question] = client.get(path).raise_for_status().json()["messages"]
                attempt_id = question["attempt_id"]
                before, selection = questions.load_attempt(notebook, conversation_id, attempt_id)
                assert (before.status, before.reason_code) == ("running", None)
                assert before.generation_started is (stage != "retrieval")
                assert before.checking_started is (stage == "support_check")
                [selected] = selection
                assert (
                    selected.source_id,
                    selected.source_version_id,
                    selected.import_id,
                    selected.extraction_version_id,
                    selected.review_generation,
                    selected.index_version_ids,
                ) == (
                    source_id,
                    item.source_version_id,
                    item.id,
                    extraction,
                    review_generation,
                    (index,),
                )

                attempt_path = f"{path}/questions/{attempt_id}"
                mutate(client, path, picker)
                mutated = client.get(attempt_path).raise_for_status().json()
                assert (mutated["status"], mutated["reason_code"]) == (
                    ("interrupted", reason) if reason else ("running", None)
                )
                if mutation == "review_reconfirmation":
                    assert publish_review(store, client, item, extraction, 2) == index
                    assert ready_versions(client, notebook)[source_id] == item.source_version_id
                    assert client.get(attempt_path).raise_for_status().json() == mutated
                if reason is not None and stage != "retrieval":
                    assert provider_cancelled.wait(WAIT), (
                        "The invalidated provider call kept running"
                    )
                calls_before_release = list(calls)
                counts_before_release = list(counts)
            finally:
                release_retrieval.set()
                if provider_release is not None:
                    assert client.portal is not None
                    client.portal.call(provider_release.set)
            terminal = pending.result(timeout=WAIT)
            if stage == "retrieval":
                assert retrieval_returned.wait(WAIT)

        _, final_selection = questions.load_attempt(notebook, conversation_id, attempt_id)
        assert final_selection == selection
        messages = client.get(path).raise_for_status().json()["messages"]
        usage = client.get("/provider/usage").raise_for_status().json()
        assert all(row["parent_request_id"] == attempt_id for row in usage)
        if reason is not None:
            assert terminal == mutated
            assert terminal["generation_started"] is before.generation_started
            assert terminal["checking_started"] is before.checking_started
            assert terminal["retry_may_repeat_charge"] is before.generation_started
            assert calls == calls_before_release == INTERACTIONS[: STAGES.index(stage)]
            assert counts == counts_before_release
            assert messages == [
                {**question, "attempt_status": "interrupted", "attempt_reason_code": reason}
            ]
            # A normal read could hide an erroneously saved answer after trash.
            with store.database.connect() as connection:
                assert not connection.execute("SELECT 1 FROM qa_answers").fetchall()
                assert not connection.execute("SELECT 1 FROM qa_citation_check_failures").fetchall()
        else:
            assert (terminal["status"], terminal["reason_code"]) == ("completed", None)
            assert terminal["generation_started"] and terminal["checking_started"]
            assert calls == INTERACTIONS
            assert [message["role"] for message in messages] == ["user", "assistant"]
            answer = (
                client.get(f"{path}/answers/{messages[1]['answer_id']}").raise_for_status().json()
            )["checked"]
            assert answer["citations"] == [
                {
                    "source_id": source_id,
                    "source_version_id": item.source_version_id,
                    "passage_id": passage.id,
                    "text_range": None,
                }
            ]
            settings = json.loads(answer["retrieval_settings_json"])
            assert settings["source_version_ids"] == [item.source_version_id]
            assert settings["index_version_ids"] == [index]
        assert sorted((row["call_type"], row["outcome"]) for row in usage) == sorted(
            (kind, "completed") for kind in calls
        )

    run(check, provider)
    assert embeddings == [QUESTION]
