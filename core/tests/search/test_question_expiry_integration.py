"""Exercise expiry of outputs produced by the startup question worker."""

import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from threading import Event
from typing import Any

import httpx
import pytest
from pdf_fixtures import native_text_pdf
from test_import_expiry import publish_import
from test_question_answering import (
    candidate_json,
    citation_json,
    claim_json,
    interaction_response,
    request_kind,
    support_json,
)
from test_question_context import summary_from_request
from test_question_startup import (
    FIXTURE_KEY,
    create_chat,
    provider_models,
    save_provider,
    submit,
    upload,
)
from test_question_startup import (
    original as original,
)
from test_question_startup import (
    run_core as run_core,
)
from test_question_startup import (
    store as store,
)

from core.api import server
from core.ingest import service as ingest_module
from core.jobs import sweeper as sweeper_module
from core.persistence import store as persistence_module
from core.persistence.errors import PersistenceError
from core.persistence.models import new_id
from core.questions.citations import SavedPassageRef
from core.questions.conversations import ConversationStore


@dataclass(frozen=True)
class SavedOutput:
    path: str
    answer: dict[str, Any]
    note: dict[str, Any]

    @property
    def attempt_id(self) -> str:
        return self.answer["checked"]["attempt_id"]


@pytest.fixture
def sweep_at(monkeypatch):
    """Advance the expiry clock and run the same maintenance wired at startup."""
    startup_finished = Event()
    run_maintenance = sweeper_module.TrashSweeper._run_maintenance
    sweepers = []

    def capture_sweeper(*args, **kwargs):
        sweeper = sweeper_module.TrashSweeper(*args, **kwargs)
        sweepers.append(sweeper)
        startup_finished.clear()
        return sweeper

    def signal_maintenance(sweeper):
        run_maintenance(sweeper)
        startup_finished.set()

    monkeypatch.setattr(server, "TrashSweeper", capture_sweeper)
    monkeypatch.setattr(sweeper_module.TrashSweeper, "_run_maintenance", signal_maintenance)

    def sweep(now):
        assert startup_finished.wait(10), "Startup maintenance did not finish"
        timestamp = now.isoformat(timespec="microseconds").replace("+00:00", "Z")
        with monkeypatch.context() as patch:
            patch.setattr(sweeper_module, "utc_timestamp", lambda: timestamp)
            patch.setattr(ingest_module, "utc_timestamp", lambda: timestamp)
            patch.setattr(persistence_module, "utc_timestamp", lambda: timestamp)
            run_maintenance(sweepers[-1])

    return sweep


def configure_provider(client):
    save_provider(client, FIXTURE_KEY)
    assert client.get("/provider/models").raise_for_status().json()["discovered"]


def unexpected_provider(request):
    pytest.fail(f"Expiry unexpectedly contacted the provider: {request.url.path}")


def set_picker(client, path, picker, *source_ids):
    updated = (
        client.put(
            f"{path}/picker",
            json={"expected_revision": picker["picker_revision"], "source_ids": source_ids},
        )
        .raise_for_status()
        .json()
    )
    notebook_path = path.split("/conversations/")[0]
    ready = client.get(f"{notebook_path}/questions/ready-pdfs").raise_for_status().json()
    by_source = {pdf["source_id"]: pdf for pdf in ready}
    return {
        "picker_revision": updated["picker_revision"],
        "selected": [by_source[source_id] for source_id in source_ids],
    }


def ask_and_save(client, path, picker, text):
    terminal = submit(client, path, picker, text)
    assert terminal["status"] == "completed", terminal
    messages = client.get(path).raise_for_status().json()["messages"]
    answer_path = f"{path}/answers/{messages[-1]['answer_id']}"
    answer = client.get(answer_path).raise_for_status().json()
    assert answer["checked"]["attempt_id"] == terminal["id"]
    note = client.post(f"{answer_path}/note").raise_for_status().json()
    return SavedOutput(answer_path, answer, note)


def trash_with_deadline(client, path):
    before = datetime.now(UTC)
    response = client.delete(path).raise_for_status().json()
    deadline = datetime.fromisoformat(response["purge_deadline_at"])
    assert before + timedelta(days=30) <= deadline <= datetime.now(UTC) + timedelta(days=30)
    return deadline


def test_expiry_follows_used_evidence_instead_of_citations_or_picker(
    store, original, run_core, sweep_at
):
    notebook, ingest_client, old_a = original
    run, _ = run_core
    a_id = old_a.item.source_id
    old_a_passage = store.load_extraction_report(old_a.extraction).passages[0]
    b_content = native_text_pdf("The independent rainfall log measured three centimetres.")
    b = publish_import(store, upload(ingest_client, notebook, b_content), b_content)
    b_id = b.item.source_id
    b_passage = store.load_extraction_report(b.extraction).passages[0]
    b_ref = SavedPassageRef(b_id, b.item.source_version_id, b_passage.id)
    b_claim = "The independent log measured three centimetres."
    mixed_question = "Compare both rainfall records."
    inherited_question = "Summarize the prior comparison."
    b_question = "What does the independent rainfall log say?"
    a_selected_question = "What did the independent log say earlier?"
    failed_claim = "A claim whose citation check fails."
    summary_inputs = []
    oversized_evidence = []

    def provider(request):
        if request.url.path.endswith("/models"):
            return provider_models()
        body = json.loads(request.content)
        if request.url.path.endswith(":countTokens"):
            packed = body["generateContentRequest"]["contents"][0]["parts"][0]["text"]
            _, _, evidence = packed.partition("\n\nEvidence:\n")
            # Make the real packer summarize the mixed answer and, separately,
            # leave A's retrieved passage out of the A-only follow-up.
            over_budget = packed.startswith(f"Question:\n{inherited_question}\n") and (
                "Recent conversation:" in packed
            )
            if packed.startswith(f"Question:\n{a_selected_question}\n") and (
                "Evidence 1" in evidence
            ):
                oversized_evidence.append(evidence)
                over_budget = True
            return httpx.Response(200, json={"totalTokens": 20_000 if over_budget else 100})
        assert request.url.path.endswith("/interactions")
        kind = request_kind(body["system_instruction"])
        packed = body["input"]
        if kind == "summary":
            summary_inputs.append(packed)
            return interaction_response(summary_from_request(body, len(summary_inputs)))
        if kind == "support_check":
            assert b_passage.text.strip() in packed
            if failed_claim in packed:
                return interaction_response("{}")
            return interaction_response(support_json("fully_supported"))
        assert kind == "generation"
        evidence = packed.split("\n\nEvidence:\n", 1)[1]
        question = packed.splitlines()[1]
        if question == a_selected_question:
            assert b_claim in packed and evidence == "No supporting evidence was selected."
            return interaction_response(candidate_json("no_answer"))
        if question == inherited_question:
            assert "Conversation state (history only, not evidence):" in packed
            assert any(b_claim in text for text in summary_inputs)
            assert evidence == "No supporting evidence was selected."
            return interaction_response(candidate_json("no_answer"))
        assert b_passage.text.strip() in evidence
        assert (old_a_passage.text.strip() in evidence) is (question == mixed_question)
        claim = b_claim if question in {mixed_question, b_question} else failed_claim
        return interaction_response(candidate_json("full", claim_json("claim-1", claim, b_ref)))

    def produce_answers(client):
        configure_provider(client)
        mixed_path, picker = create_chat(client, notebook, a_id)
        both = set_picker(client, mixed_path, picker, a_id, b_id)
        mixed = ask_and_save(client, mixed_path, both, mixed_question)
        only_b = set_picker(client, mixed_path, both, b_id)
        inherited = ask_and_save(client, mixed_path, only_b, inherited_question)
        failure = submit(client, mixed_path, only_b, "Check the next rainfall claim.")
        assert failure["status"] == "failed" and failure["checking_started"]

        independent_path, independent_picker = create_chat(client, notebook, b_id)
        independent = ask_and_save(client, independent_path, independent_picker, b_question)
        only_a = set_picker(client, independent_path, independent_picker, a_id)
        assert only_a["selected"] == [
            {"source_id": a_id, "source_version_id": old_a.item.source_version_id}
        ]
        selected_a = ask_and_save(client, independent_path, only_a, a_selected_question)
        return mixed_path, mixed, inherited, failure, independent, selected_a

    mixed_path, mixed, inherited, failure, independent, selected_a = run(produce_answers, provider)
    assert any(old_a.item.source_version_id in evidence for evidence in oversized_evidence)

    current_content = native_text_pdf("This current rainfall version shares its PDF bytes.")
    current_a = publish_import(
        store, upload(ingest_client, notebook, current_content, a_id), current_content
    )
    neighbour = store.create_notebook(new_id(), "Shared original owner")
    shared_import_id = upload(ingest_client, neighbour.id, current_content)
    shared = store.load_pdf_import(shared_import_id)
    assert store.load_import_managed_file(shared_import_id).id == (
        store.load_import_managed_file(current_a.item.id).id
    )
    assert mixed.answer["checked"]["citations"] == [{**citation_json(b_ref), "text_range": None}]
    assert inherited.answer["checked"]["citations"] == []
    assert selected_a.answer["checked"]["citations"] == []

    def check_storage(expired):
        kept_outputs = (independent, selected_a)
        affected_outputs = (mixed, inherited)
        available = kept_outputs if expired else kept_outputs + affected_outputs
        b_dependency = (b_id, b.item.source_version_id)
        a_dependency = (a_id, old_a.item.source_version_id)
        versions = {(output.attempt_id, *b_dependency) for output in available}
        cited_answers = {independent.answer["id"]}
        if not expired:
            versions |= {(output.attempt_id, *a_dependency) for output in affected_outputs}
            versions.update(((failure["id"], *a_dependency), (failure["id"], *b_dependency)))
            cited_answers.add(mixed.answer["id"])
        with store.database.connect() as connection:
            assert {
                tuple(row)
                for row in connection.execute(
                    "SELECT attempt_id,source_id,source_version_id FROM qa_used_versions"
                )
            } == versions
            for table, column, expected in (
                ("qa_answers", "id", {output.answer["id"] for output in available}),
                ("qa_notes", "id", {output.note["id"] for output in available}),
                ("qa_citation_check_failures", "attempt_id", set() if expired else {failure["id"]}),
            ):
                rows = connection.execute(f"SELECT {column} FROM {table}")
                assert {row[0] for row in rows} == expected
            assistants = connection.execute("SELECT id FROM qa_messages WHERE role='assistant'")
            assert {row[0] for row in assistants} == {
                output.answer["message_id"] for output in available
            }
            assert {
                tuple(row)
                for row in connection.execute(
                    "SELECT source_id,source_version_id FROM qa_follow_up_versions"
                )
            } == (set() if expired else {a_dependency, b_dependency})
            assert (
                connection.execute("SELECT 1 FROM qa_follow_up_contexts").fetchone() is None
            ) is expired
            assert {
                row[0] for row in connection.execute("SELECT answer_id FROM qa_answer_citations")
            } == cited_answers
            assert {
                tuple(row)
                for row in connection.execute(
                    "SELECT source_id,source_version_id FROM qa_attempt_sources WHERE attempt_id=?",
                    (selected_a.attempt_id,),
                )
            } == {a_dependency}
            if not expired:
                [record] = connection.execute(
                    "SELECT reason_code,references_json FROM qa_citation_check_failures"
                ).fetchall()
                assert record["reason_code"] == "support_check_invalid"
                assert json.loads(record["references_json"]) == [citation_json(b_ref)]
            assert not connection.execute("PRAGMA foreign_key_check").fetchall()

    def expire(client):
        old_path = f"/sources/{a_id}/imports/{old_a.item.id}"
        protected = client.delete(old_path)
        assert protected.status_code == 409
        assert "needed by a saved answer" in protected.json()["detail"]
        assert client.get(f"{old_path}/pdf").raise_for_status().content == old_a.content

        check_storage(expired=False)

        whole_deadline = trash_with_deadline(client, f"/sources/{a_id}")

        def check_visible():
            notes_path = f"/notebooks/{notebook}/notes"
            for output in (mixed, inherited):
                assert client.get(output.path).status_code == 404
                assert client.post(f"{output.path}/note").status_code == 404
                assert client.get(f"{notes_path}/{output.note['id']}").status_code == 404
            assert client.get(f"{mixed.path}/citations/0/pdf").status_code == 404
            assert all(
                message["role"] == "user"
                for message in client.get(mixed_path).raise_for_status().json()["messages"]
            )
            notes = client.get(notes_path).raise_for_status().json()
            assert {note["id"] for note in notes} == {independent.note["id"], selected_a.note["id"]}
            for output in (independent, selected_a):
                assert client.get(output.path).raise_for_status().json() == output.answer
                reopened = client.get(f"{notes_path}/{output.note['id']}").raise_for_status().json()
                assert reopened["answer"] == output.answer and reopened["note"] == output.note
            assert (
                client.get(f"{independent.path}/citations/0/pdf").raise_for_status().content
                == b.content
            )

        sweep_at(whole_deadline - timedelta(microseconds=1))
        assert old_a.original.exists() and store.load_trash(a_id) is not None
        check_visible()
        check_storage(expired=False)
        sweep_at(whole_deadline)
        assert store.load_trash(a_id) is None
        assert not old_a.original.exists() and b.original.exists()
        assert (
            client.get(f"/sources/{shared.source_id}/imports/{shared_import_id}/pdf")
            .raise_for_status()
            .content
        ) == current_content
        check_visible()
        check_storage(expired=True)

    run(expire, unexpected_provider)


@pytest.mark.parametrize("target", ["oldest", "middle"])
def test_eligible_history_pdf_expires_with_other_versions_intact(
    store, original, run_core, sweep_at, target, monkeypatch
):
    notebook, ingest_client, oldest = original
    run, _ = run_core
    source_id = oldest.item.source_id
    oldest_readiness = store.load_readiness(source_id)
    assert oldest_readiness is not None and oldest_readiness.published_by_job_id is not None
    oldest_job = oldest_readiness.published_by_job_id

    middle_content = native_text_pdf("The second rainfall report was not used in a question.")
    middle = publish_import(
        store, upload(ingest_client, notebook, middle_content, source_id), middle_content
    )
    middle_readiness = store.load_readiness(source_id)
    assert middle_readiness is not None and middle_readiness.published_by_job_id is not None
    middle_job = middle_readiness.published_by_job_id
    successor_content = native_text_pdf("The third rainfall report superseded the second.")
    successor = publish_import(
        store, upload(ingest_client, notebook, successor_content, source_id), successor_content
    )
    successor_readiness = store.load_readiness(source_id)
    assert successor_readiness is not None and successor_readiness.published_by_job_id is not None
    successor_job = successor_readiness.published_by_job_id

    latest_content = native_text_pdf("The latest rainfall report remains current.")
    latest = publish_import(
        store, upload(ingest_client, notebook, latest_content, source_id), latest_content
    )
    latest_readiness = store.load_readiness(source_id)
    assert latest_readiness is not None and latest_readiness.source_version_id == (
        latest.item.source_version_id
    )
    assert latest_readiness.published_by_job_id != successor_job
    status = store.load_job_status(oldest_job)
    assert status is not None and status.superseded_by_job_id == middle_job
    status = store.load_job_status(middle_job)
    assert status is not None and status.superseded_by_job_id == successor_job
    expiring, retained = (oldest, middle) if target == "oldest" else (middle, oldest)

    def pause_record_removal(_store, import_id):
        assert import_id == middle.item.id
        raise PersistenceError("controlled pause after the original file was removed")

    def expire(client):
        deadline = trash_with_deadline(client, f"/sources/{source_id}/imports/{expiring.item.id}")
        sweep_at(deadline - timedelta(microseconds=1))
        assert expiring.original.read_bytes() == expiring.content
        if target == "middle":
            with monkeypatch.context() as patch:
                patch.setattr(
                    type(store), "remove_trashed_pdf_import_records", pause_record_removal
                )
                sweep_at(deadline)
            assert not expiring.original.exists()
            [pending] = store.list_expired_pdf_import_trash(
                deadline.isoformat(timespec="microseconds").replace("+00:00", "Z")
            )
            assert pending.file_removed_at is not None and pending.snapshots_removed_at is not None
            status = store.load_job_status(oldest_job)
            assert status is not None and status.superseded_by_job_id == middle_job

        sweep_at(deadline)
        assert not expiring.original.exists()
        kept = (retained, successor, latest)
        assert {item.id for item, _ in store.list_pdf_imports(source_id)} == {
            pdf.item.id for pdf in kept
        }
        for pdf in kept:
            path = f"/sources/{source_id}/imports/{pdf.item.id}/pdf"
            assert client.get(path).raise_for_status().content == pdf.content
        retained_job = middle_job if target == "oldest" else oldest_job
        status = store.load_job_status(retained_job)
        assert status is not None and status.superseded_by_job_id == successor_job
        assert store.load_readiness(source_id) == latest_readiness
        with store.database.connect() as connection:
            assert not connection.execute("PRAGMA foreign_key_check").fetchall()

    run(expire, unexpected_provider)


def test_expired_source_rejects_a_checked_answer_already_waiting_to_commit(
    store, original, run_core, sweep_at, monkeypatch
):
    notebook, _, pdf = original
    run, _ = run_core
    source_id = pdf.item.source_id
    passage = store.load_extraction_report(pdf.extraction).passages[0]
    reference = SavedPassageRef(source_id, pdf.item.source_version_id, passage.id)
    checked = Event()
    release_write = Event()
    writes = []
    complete = ConversationStore.complete_checked_answer

    def delay_write(questions, *args, **kwargs):
        assert kwargs["answer"].citations == (reference,)
        checked.set()
        assert release_write.wait(15), "The expiry test did not release the prepared write"
        saved = complete(questions, *args, **kwargs)
        writes.append(saved)
        return saved

    monkeypatch.setattr(ConversationStore, "complete_checked_answer", delay_write)

    def provider(request):
        if request.url.path.endswith("/models"):
            return provider_models()
        if request.url.path.endswith(":countTokens"):
            return httpx.Response(200, json={"totalTokens": 100})
        assert request.url.path.endswith("/interactions")
        body = json.loads(request.content)
        assert passage.text.strip() in body["input"]
        if request_kind(body["system_instruction"]) == "support_check":
            return interaction_response(support_json("fully_supported"))
        assert request_kind(body["system_instruction"]) == "generation"
        claim = claim_json("claim-1", "The original rainfall evidence.", reference)
        return interaction_response(candidate_json("full", claim))

    def expire_during_commit(client):
        configure_provider(client)
        path, picker = create_chat(client, notebook, source_id)
        with ThreadPoolExecutor(max_workers=1) as executor:
            late = executor.submit(submit, client, path, picker, "What does the rainfall PDF say?")
            try:
                assert checked.wait(10), "No checked answer reached the completion write"
                [message] = client.get(path).raise_for_status().json()["messages"]
                status_path = f"{path}/questions/{message['attempt_id']}"
                pending = client.get(status_path).raise_for_status().json()
                assert pending["status"] == "running" and pending["checking_started"]
                deadline = trash_with_deadline(client, f"/sources/{source_id}")
                sweep_at(deadline)
                assert store.load_trash(source_id) is None and not pdf.original.exists()
            finally:
                release_write.set()
            terminal = late.result(timeout=10)
        assert writes == [None], "The late completion must reach and lose the write guard"
        assert (terminal["status"], terminal["reason_code"]) == ("interrupted", "source_trashed")
        [remaining] = client.get(path).raise_for_status().json()["messages"]
        assert remaining["id"] == message["id"] and remaining["role"] == "user"
        with store.database.connect() as connection:
            for table in ("qa_answers", "qa_used_versions", "qa_checked_passages"):
                assert connection.execute(f"SELECT 1 FROM {table}").fetchone() is None
            assert not connection.execute("PRAGMA foreign_key_check").fetchall()

    run(expire_during_commit, provider)
