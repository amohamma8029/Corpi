"""Conversation and question acceptance against a disposable migrated database."""

import asyncio
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Barrier, Event

import anyio
import httpx
import pytest
from fastapi.testclient import TestClient
from pdf_fixtures import native_text_pdf
from test_import_cancellation import partial_pdf
from test_import_expiry import HEADERS, TOKEN, publish_import
from test_model_switch import complete as complete_index_rebuild
from test_model_switch import mark_installed, pending_jobs
from test_replacement_safety import finish_extraction, upload
from test_replacement_safety import original as original
from test_search_safety import prepare

from core.api.app import create_app
from core.ingest.service import PdfIngestService
from core.jobs.runner import JobRunner
from core.jobs.steps import build_pdf_extract_steps
from core.jobs.sweeper import TrashSweeper
from core.persistence.database import Database, DatabaseConfig
from core.persistence.errors import ConflictingWriteError, PersistenceError
from core.persistence.migrations import load_migrations
from core.persistence.models import ModelCallUsage, ProviderSettings, new_id, utc_timestamp
from core.persistence.store import PersistenceStore
from core.providers.credentials import InMemoryCredentialStore
from core.providers.errors import ProviderFailure
from core.providers.gemini import GeminiClient
from core.providers.service import (
    DEFAULT_CHECKER_MODEL,
    DEFAULT_GENERATION_MODEL,
    ProviderService,
    ProviderSettingsUpdate,
)
from core.questions import conversations as conversation_module
from core.questions.answers import CheckedAnswer
from core.questions.check_failures import CitationCheckFailure
from core.questions.citations import SavedPassageRef
from core.questions.conversations import ConversationStore, ConversationUnavailable
from core.questions.execution import QuestionExecution, RunningQuestion
from core.questions.selection import QuestionSelectionError, SelectedPdf
from core.search.controls import PreparationControl
from core.search.representation import EncodedQuery, settings_for
from core.search.representation import selected as selected_representation
from core.search.storage import SearchStorage, verify_generation
from core.search.supervisor import stop_owned_process_tree, worker_environment
from core.search.switching import NotebookModelService


@pytest.fixture
def store(tmp_path):
    database = Database(DatabaseConfig(tmp_path / "synthetic-library"))
    database.initialize()
    return PersistenceStore(database)


@pytest.mark.parametrize("old_revision", [15, 17], ids=["M1", "M2.1"])
def test_question_upgrade_keeps_existing_library_and_provider_records(tmp_path, old_revision):
    config = DatabaseConfig(tmp_path / "upgrade-test")
    migrations = load_migrations()
    baseline = Database(config, migrations[:old_revision])
    baseline.initialize()
    persistence = PersistenceStore(baseline)
    notebook = persistence.create_notebook(new_id(), "Already saved")
    source = persistence.create_source(new_id(), notebook.id, "Earlier evidence")
    version = persistence.create_source_version(source.id, "f" * 64)
    provider_records = record_fixture_provider_call(persistence) if old_revision == 17 else None
    with baseline.connect() as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == old_revision
        assert (
            connection.execute(
                "SELECT 1 FROM sqlite_schema WHERE name='qa_conversations'"
            ).fetchone()
            is None
        )
    upgraded = Database(config)
    upgraded.initialize()
    persistence = PersistenceStore(upgraded)
    assert persistence.load_notebook(notebook.id) == notebook
    with upgraded.connect() as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == len(migrations)
        assert (
            connection.execute("SELECT name FROM schema_migrations WHERE revision=18").fetchone()[0]
            == "0018_question_lifecycle.sql"
        )
        assert (
            connection.execute(
                "SELECT id FROM source_versions WHERE source_id=?", (source.id,)
            ).fetchone()[0]
            == version.id
        )
        assert not connection.execute("PRAGMA foreign_key_check").fetchall()
    assert ConversationStore(persistence).list_conversations(notebook.id) == ()
    if provider_records is not None:
        settings, usage = provider_records
        assert persistence.load_provider_settings(settings.provider_id) == settings
        assert persistence.list_model_call_usage() == (usage,)


def record_fixture_provider_call(
    store, *, parent_request_id=None, call_type="settings_test", outcome="completed"
):
    now = utc_timestamp()
    settings = store.save_provider_settings(
        ProviderSettings(
            provider_id="google-gemini",
            settings_format_version=1,
            generation_model="fixture-generation-model",
            checker_model="fixture-checker-model",
            free_tier_acknowledged=True,
            output_token_allowance=1024,
            safety_margin_tokens=512,
            call_policies={},
            created_at=now,
            updated_at=now,
        )
    )
    pending = outcome == "pending"
    usage = store.record_model_call_usage(
        ModelCallUsage(
            id=new_id(),
            request_id=new_id(),
            provider_request_id=None if pending else "fixture-provider-request",
            parent_request_id=parent_request_id,
            call_type=call_type,
            provider_id=settings.provider_id,
            model=settings.generation_model,
            input_tokens=None if pending else 24,
            output_tokens=None if pending else 8,
            thought_tokens=None,
            cached_tokens=None,
            total_tokens=None if pending else 32,
            outcome=outcome,
            error_code=None,
            started_at=now,
            finished_at=None if pending else now,
            created_at=now,
        )
    )
    return settings, usage


def test_source_expiry_restarts_after_rolling_back_uncommitted_question_cleanup(
    store, original, monkeypatch
):
    questions, notebook, conversation, attempt, result = accept_for_checking(store, original)
    _, _, pdf = original
    owner = attempt.owner_instance_id
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    admit_checking(questions, notebook, conversation.id, attempt, result.citations)
    answer = questions.complete_checked_answer(
        notebook, conversation.id, owner_instance_id=owner, answer=result
    )
    assert answer is not None
    note = questions.save_note(notebook, conversation.id, answer.id)
    source_id = pdf.item.source_id
    store.trash_source(source_id, "2000-01-01T00:00:00.000000Z")

    def leave_record_phase_pending(_source_id):
        raise PersistenceError("controlled pause before the final purge transaction")

    with monkeypatch.context() as patch:
        patch.setattr(store, "remove_trashed_records", leave_record_phase_pending)
        assert TrashSweeper(store).sweep_once() == ()
    phases = store.load_trash(source_id)
    assert phases is not None and phases.files_removed_at and phases.snapshots_removed_at
    assert not pdf.original.exists()

    script = """
import os
import sys
from contextlib import contextmanager
from pathlib import Path
from core.persistence.database import Database, DatabaseConfig
from core.persistence.store import PersistenceStore

database = Database(DatabaseConfig(Path(sys.argv[1])))
database.initialize()
store = PersistenceStore(database)
transaction = store._transaction

@contextmanager
def halt_after_source_delete():
    with transaction() as connection:
        def crash():
            assert connection.in_transaction
            assert connection.execute("SELECT count(*) FROM qa_answers").fetchone()[0] == 0
            assert connection.execute("SELECT count(*) FROM qa_notes").fetchone()[0] == 0
            os._exit(73)

        connection.create_function("crash", 0, crash)
        connection.execute(
            "CREATE TEMP TRIGGER qa_test_crash AFTER DELETE ON main.sources "
            "BEGIN SELECT crash(); END"
        )
        yield connection

store._transaction = halt_after_source_delete
store.remove_trashed_records(sys.argv[2])
raise AssertionError("the final source deletion did not run")
"""
    process = subprocess.Popen(
        [sys.executable, "-c", script, str(store.database.config.data_dir), source_id],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=worker_environment(),
    )
    try:
        stdout, stderr = process.communicate(timeout=20)
    finally:
        stop_owned_process_tree(process)
    assert process.returncode == 73, (stdout, stderr)

    restarted_db = Database(store.database.config)
    restarted_db.initialize()
    restarted = PersistenceStore(restarted_db)
    with restarted_db.connect() as connection:
        assert connection.execute("SELECT id FROM qa_answers").fetchone()[0] == answer.id
        assert connection.execute("SELECT id FROM qa_notes").fetchone()[0] == note.id
    with pytest.raises(ConversationUnavailable):
        ConversationStore(restarted).open_note(notebook, note.id)
    assert TrashSweeper(restarted).sweep_once() == (source_id,)
    with restarted_db.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_answers").fetchone()[0] == 0
        assert connection.execute("SELECT count(*) FROM qa_notes").fetchone()[0] == 0
        assert not connection.execute("PRAGMA foreign_key_check").fetchall()


def new_conversation_with_selection(questions, notebook_id, item, title):
    conversation = questions.create_conversation(notebook_id, title)
    updated = questions.update_picker(
        notebook_id, conversation.id, expected_revision=0, source_ids=[item.source_id]
    )
    return updated, SelectedPdf(item.source_id, item.source_version_id)


def test_two_conversations_reopen_with_distinct_pickers_and_ordered_questions(store, original):
    notebook, client, first = original
    content = native_text_pdf("The second source belongs to a separate conversation picker.")
    second = publish_import(store, upload(client, notebook, content), content)
    questions = ConversationStore(store)
    one, first_pdf = new_conversation_with_selection(questions, notebook, first.item, "First")
    two, second_pdf = new_conversation_with_selection(questions, notebook, second.item, "Second")

    owner = f"core-{new_id()}"
    submissions = []
    for conversation, selected, text in (
        (one, first_pdf, "  First question, verbatim.  "),
        (two, second_pdf, "Separate thread?"),
        (one, first_pdf, "Following up?"),
    ):
        submissions.append(
            questions.submit_question(
                notebook,
                conversation.id,
                submission_id=new_id(),
                owner_instance_id=owner,
                text=text,
                picker_revision=conversation.picker_revision,
                selected=[selected],
            )
        )
    assert all(submission.created for submission in submissions)

    database = Database(store.database.config)
    database.initialize()
    reopened = ConversationStore(PersistenceStore(database))
    assert {record.id for record in reopened.list_conversations(notebook)} == {one.id, two.id}
    first_view = reopened.open_conversation(notebook, one.id)
    second_view = reopened.open_conversation(notebook, two.id)
    assert first_view.selected_source_ids == (first_pdf.source_id,)
    assert second_view.selected_source_ids == (second_pdf.source_id,)
    assert [message.user_text for message in first_view.messages] == [
        "  First question, verbatim.  ",
        "Following up?",
    ]
    assert [message.user_text for message in second_view.messages] == ["Separate thread?"]
    assert [s.attempt.history_through_ordinal for s in submissions] == [0, 0, 1]
    saved, sources = reopened.load_attempt(notebook, one.id, submissions[2].attempt.id)
    assert saved.question_message_id == first_view.messages[1].id
    assert saved.owner_instance_id == owner and saved.status == "accepted"
    assert sources[0].source_version_id == first_pdf.source_version_id
    assert sources[0].import_id == first.item.id
    assert sources[0].index_version_ids == (first.index,)

    other_notebook = store.create_notebook(new_id(), "Separate notebook").id
    with pytest.raises(ConversationUnavailable):
        reopened.open_conversation(other_notebook, one.id)
    with pytest.raises(ConversationUnavailable):
        reopened.load_attempt(notebook, two.id, submissions[2].attempt.id)
    other = reopened.create_conversation(other_notebook, "Not permitted to select the first PDF")
    with pytest.raises(ValueError, match="not an accessible PDF"):
        reopened.update_picker(
            other_notebook, other.id, expected_revision=0, source_ids=[first_pdf.source_id]
        )


def test_concurrent_retry_returns_original_without_reusing_current_picker(store, original):
    notebook, _, pdf = original
    questions = ConversationStore(store)
    conversation, selected = new_conversation_with_selection(questions, notebook, pdf.item, "One")
    submission_id = new_id()
    go = Barrier(2, timeout=10)

    def submit(owner, text):
        return questions.submit_question(
            notebook,
            conversation.id,
            submission_id=submission_id,
            owner_instance_id=owner,
            text=text,
            picker_revision=conversation.picker_revision,
            selected=[selected],
        )

    def attempt():
        owner = new_id()
        go.wait()
        return submit(owner, "What is the evidence?")

    with ThreadPoolExecutor(max_workers=2) as executor:
        left = executor.submit(attempt)
        right = executor.submit(attempt)
    first, second = left.result(), right.result()
    assert first.attempt == second.attempt
    assert first.created != second.created
    assert len(questions.open_conversation(notebook, conversation.id).messages) == 1

    questions.update_picker(
        notebook, conversation.id, expected_revision=conversation.picker_revision, source_ids=[]
    )
    with pytest.raises(ConflictingWriteError, match="picker changed"):
        questions.update_picker(
            notebook,
            conversation.id,
            expected_revision=conversation.picker_revision,
            source_ids=[selected.source_id],
        )
    repeated = submit(new_id(), "What is the evidence?")
    assert not repeated.created and repeated.attempt == first.attempt
    with pytest.raises(ConflictingWriteError, match="different question"):
        submit(new_id(), "Different question")
    saved, sources = questions.load_attempt(notebook, conversation.id, first.attempt.id)
    assert saved == first.attempt and sources[0].source_version_id == selected.source_version_id
    assert questions.open_conversation(notebook, conversation.id).selected_source_ids == ()


def test_stale_selection_cannot_partially_accept_and_selected_only_does_not_pin_pdf(
    store, original
):
    notebook, client, old = original
    other_content = native_text_pdf("This selected PDF stays ready throughout.")
    other = publish_import(store, upload(client, notebook, other_content), other_content)
    questions = ConversationStore(store)
    conversation = questions.create_conversation(notebook, "Two PDFs")
    first = SelectedPdf(old.item.source_id, old.item.source_version_id)
    second = SelectedPdf(other.item.source_id, other.item.source_version_id)
    conversation = questions.update_picker(
        notebook,
        conversation.id,
        expected_revision=conversation.picker_revision,
        source_ids=[second.source_id, first.source_id],
    )
    sub = new_id()

    def submit(selected, submission_id):
        return questions.submit_question(
            notebook,
            conversation.id,
            submission_id=submission_id,
            owner_instance_id=new_id(),
            text="Read the selected PDF.",
            picker_revision=conversation.picker_revision,
            selected=[second, selected],
        )

    attempt = submit(first, sub).attempt
    replacement_content = native_text_pdf("The current publication is a different version now.")
    replacement = publish_import(
        store, upload(client, notebook, replacement_content, first.source_id), replacement_content
    )
    rejected = new_id()
    with pytest.raises(QuestionSelectionError, match="selected_version_changed"):
        submit(first, rejected)
    assert len(questions.open_conversation(notebook, conversation.id).messages) == 1
    with store.database.connect() as connection:
        assert connection.execute("SELECT count(*) FROM qa_attempts").fetchone()[0] == 1
    new_selection = replace(first, source_version_id=replacement.item.source_version_id)
    accepted = submit(new_selection, rejected)
    assert accepted.created and accepted.attempt.history_through_ordinal == 1
    assert (
        questions.load_attempt(notebook, conversation.id, attempt.id)[1][1].import_id == old.item.id
    )

    store.trash_pdf_import(old.item.id, "2000-01-01T00:00:00.000000Z")
    PdfIngestService(store, "question-selection-expiry").purge_expired_pdf_history()
    assert not old.original.exists()
    assert not questions.begin_attempt(
        notebook, conversation.id, attempt.id, owner_instance_id=attempt.owner_instance_id
    )
    saved, sources = questions.load_attempt(notebook, conversation.id, attempt.id)
    assert saved.id == attempt.id
    assert [pdf.source_version_id for pdf in sources] == [
        second.source_version_id,
        first.source_version_id,
    ]
    assert (saved.status, saved.reason_code) == ("interrupted", "source_replaced")
    assert not submit(first, sub).created
    assert len(questions.open_conversation(notebook, conversation.id).messages) == 2
    with store.database.connect() as connection:
        assert not connection.execute("PRAGMA foreign_key_check").fetchall()


def test_stop_prevents_start_and_picker_changes_do_not_stop_an_accepted_question(store, original):
    notebook, _, pdf = original
    questions = ConversationStore(store)
    conversation, selected = new_conversation_with_selection(questions, notebook, pdf.item, "Work")
    other = questions.create_conversation(notebook, "Other thread")
    owner = f"core-{new_id()}"

    def accept():
        return questions.submit_question(
            notebook,
            conversation.id,
            submission_id=new_id(),
            owner_instance_id=owner,
            text="What do the sources say?",
            picker_revision=conversation.picker_revision,
            selected=[selected],
        ).attempt

    stop_first, start_first = accept(), accept()
    with pytest.raises(ConversationUnavailable):
        questions.stop_attempt(notebook, other.id, stop_first.id)
    stopped = questions.stop_attempt(notebook, conversation.id, stop_first.id)
    assert (stopped.status, stopped.reason_code) == ("stopped", "user_stopped")
    assert questions.stop_attempt(notebook, conversation.id, stop_first.id) == stopped
    assert not questions.begin_attempt(
        notebook, conversation.id, stop_first.id, owner_instance_id=owner
    )

    questions.update_picker(
        notebook, conversation.id, expected_revision=conversation.picker_revision, source_ids=[]
    )
    assert not questions.begin_attempt(
        notebook, conversation.id, start_first.id, owner_instance_id=new_id()
    )
    assert questions.begin_attempt(
        notebook, conversation.id, start_first.id, owner_instance_id=owner
    )
    assert not questions.begin_attempt(
        notebook, conversation.id, start_first.id, owner_instance_id=owner
    )
    assert questions.stop_attempt(notebook, conversation.id, start_first.id).status == "stopped"


def test_restart_interrupts_accepted_and_running_attempts_without_replaying(store, original):
    notebook, _, pdf = original
    questions = ConversationStore(store)
    conversation, selected = new_conversation_with_selection(questions, notebook, pdf.item, "Work")
    previous_owner = f"core-{new_id()}"

    def submit(submission_id, owner):
        return questions.submit_question(
            notebook,
            conversation.id,
            submission_id=submission_id,
            owner_instance_id=owner,
            text="What do the sources say?",
            picker_revision=conversation.picker_revision,
            selected=[selected],
        )

    first_id, second_id = new_id(), new_id()
    accepted = submit(first_id, previous_owner).attempt
    started = submit(second_id, previous_owner).attempt
    assert questions.begin_attempt(
        notebook, conversation.id, started.id, owner_instance_id=previous_owner
    )
    replacement_owner = f"core-{new_id()}"
    database = Database(store.database.config)
    database.initialize()
    questions = ConversationStore(PersistenceStore(database))
    assert questions.interrupt_abandoned_attempts(replacement_owner) == 2
    assert questions.interrupt_abandoned_attempts(replacement_owner) == 0
    for submission_id, original_attempt in ((first_id, accepted), (second_id, started)):
        replay = submit(submission_id, replacement_owner)
        assert not replay.created and replay.attempt.id == original_attempt.id
        assert (replay.attempt.status, replay.attempt.reason_code) == (
            "interrupted",
            "core_restarted",
        )
        assert questions.stop_attempt(notebook, conversation.id, original_attempt.id) == (
            replay.attempt
        )
        assert not questions.begin_attempt(
            notebook, conversation.id, original_attempt.id, owner_instance_id=previous_owner
        )
    reopened = questions.open_conversation(notebook, conversation.id)
    assert [message.attempt_id for message in reopened.messages] == [accepted.id, started.id]
    assert [message.attempt_status for message in reopened.messages] == [
        "interrupted",
        "interrupted",
    ]
    assert {message.attempt_reason_code for message in reopened.messages} == {"core_restarted"}


@pytest.mark.parametrize("change", ["source_replaced", "source_trashed"])
def test_source_change_interrupts_only_affected_active_questions(store, original, change):
    notebook, client, old = original
    questions = ConversationStore(store)
    conversation, selected = new_conversation_with_selection(questions, notebook, old.item, "Work")
    other_content = native_text_pdf("Keep questions about an unrelated source running.")
    other = publish_import(store, upload(client, notebook, other_content), other_content)
    unrelated, other_selection = new_conversation_with_selection(
        questions, notebook, other.item, "Other work"
    )
    owner = f"core-{new_id()}"

    def accept(thread, selection):
        return questions.submit_question(
            notebook,
            thread.id,
            submission_id=new_id(),
            owner_instance_id=owner,
            text="What do the sources say?",
            picker_revision=thread.picker_revision,
            selected=[selection],
        ).attempt

    retrieving, generating, checking, waiting, stopped = (
        accept(conversation, selected) for _ in range(5)
    )
    other_attempt = accept(unrelated, other_selection)
    active = (retrieving, generating, checking)
    for attempt in active:
        assert questions.begin_attempt(
            notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
    assert questions.begin_generation(
        notebook, conversation.id, generating.id, owner_instance_id=owner, passages=()
    )
    admit_checking(questions, notebook, conversation.id, checking, ())
    assert questions.begin_attempt(
        notebook, unrelated.id, other_attempt.id, owner_instance_id=owner
    )
    questions.stop_attempt(notebook, conversation.id, stopped.id)
    if change == "source_replaced":
        replacement = native_text_pdf("This replacement must not change a running question's PDF.")
        candidate = upload(client, notebook, replacement, selected.source_id)
        for attempt in active:
            assert (
                questions.load_attempt(notebook, conversation.id, attempt.id)[0].status == "running"
            )
        publish_import(store, candidate, replacement)
    else:
        store.trash_source(selected.source_id, "2099-01-01T00:00:00.000000Z")

    for original_attempt in (*active, waiting):
        current, sources = questions.load_attempt(notebook, conversation.id, original_attempt.id)
        assert (current.status, current.reason_code) == ("interrupted", change)
        assert sources[0].source_version_id == selected.source_version_id
        assert not questions.begin_attempt(
            notebook, conversation.id, original_attempt.id, owner_instance_id=owner
        )
    assert questions.load_attempt(notebook, conversation.id, stopped.id)[0].status == "stopped"
    assert questions.load_attempt(notebook, unrelated.id, other_attempt.id)[0].status == "running"


def test_withdrawn_review_cannot_revive_question_after_reconfirmation(store, original):
    notebook, client, old = original
    item = store.load_pdf_import(upload(client, notebook, partial_pdf(), old.item.source_id))
    extraction = finish_extraction(store, item.id)

    def publish_reviewed(generation):
        store.record_review_decision(extraction, "confirmed", generation)
        with store.database.connect() as connection:
            job = connection.execute(
                "SELECT job_id FROM search_handoffs WHERE extraction_version_id=? "
                "AND review_generation=?",
                (extraction, generation),
            ).fetchone()[0]
        index, guard = prepare(store, job)
        store.publish_readiness(job, item.source_id, item.source_version_id, [index], guard=guard)
        store.finish_step_attempt(job, "prepare", guard.expected_attempt_number, None)
        store.finish_job(job, "completed")
        return index

    index = publish_reviewed(1)
    questions = ConversationStore(store)
    conversation, selection = new_conversation_with_selection(questions, notebook, item, "Review")
    owner = f"core-{new_id()}"

    def start():
        attempt = questions.submit_question(
            notebook,
            conversation.id,
            submission_id=new_id(),
            owner_instance_id=owner,
            text="Which pages are readable?",
            picker_revision=conversation.picker_revision,
            selected=[selection],
        ).attempt
        assert questions.begin_attempt(
            notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        return attempt

    retrieving, generating, checking = start(), start(), start()
    assert questions.begin_generation(
        notebook, conversation.id, generating.id, owner_instance_id=owner, passages=()
    )
    admit_checking(questions, notebook, conversation.id, checking, ())

    reopened = store.reopen_review(extraction)
    invalidated = [
        questions.load_attempt_status(notebook, conversation.id, attempt.id)
        for attempt in (retrieving, generating, checking)
    ]
    assert [(attempt.status, attempt.reason_code) for attempt in invalidated] == [
        ("interrupted", "review_withdrawn")
    ] * 3
    assert publish_reviewed(reopened.generation) == index
    assert [
        questions.load_attempt_status(notebook, conversation.id, attempt.id)
        for attempt in invalidated
    ] == invalidated


def accept_for_checking(store, original):
    notebook, _, pdf = original
    questions = ConversationStore(store)
    conversation, selection = new_conversation_with_selection(
        questions, notebook, pdf.item, "Check"
    )
    attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=f"core-{new_id()}",
        text="What does the PDF say?",
        picker_revision=conversation.picker_revision,
        selected=[selection],
    ).attempt
    passage = store.load_extraction_report(pdf.extraction).passages[0]
    citation = SavedPassageRef(selection.source_id, selection.source_version_id, passage.id, (0, 8))
    result = CheckedAnswer(attempt.id, 2, 3, '{ "text": "Rainfall" }', '{"limit": 10}', (citation,))
    return questions, notebook, conversation, attempt, result


@pytest.mark.parametrize(
    "outcome", ["stop-first", "stop-after-send", "unavailable", "cancel-admission", "pool-busy"]
)
def test_generation_receipt_and_stop_share_admission_order(store, original, monkeypatch, outcome):
    questions, notebook, conversation, attempt, result = accept_for_checking(store, original)
    owner = attempt.owner_instance_id
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    saved, selection = questions.load_attempt(notebook, conversation.id, attempt.id)
    running = RunningQuestion(saved, notebook, "What does the PDF say?", selection, questions)
    sends = []
    admission_started, release_admission = Event(), Event()
    if outcome == "cancel-admission":
        admit_generation = questions.admit_generation

        def pause_admission(*args, **kwargs):
            admitted = admit_generation(*args, **kwargs)
            admission_started.set()
            assert release_admission.wait(10)
            return admitted

        monkeypatch.setattr(questions, "admit_generation", pause_admission)

    async def transport(request):
        sends.append(request)
        receipts = store.list_model_call_usage()
        assert len(receipts) == 1
        assert (receipts[0].parent_request_id, receipts[0].outcome) == (attempt.id, "pending")
        assert questions.load_attempt_status(
            notebook, conversation.id, attempt.id
        ).generation_started
        with store.database.connect() as connection:
            assert (
                connection.execute(
                    "SELECT passage_id FROM qa_checked_passages WHERE attempt_id=?", (attempt.id,)
                ).fetchone()[0]
                == result.citations[0].passage_id
            )
        if outcome == "unavailable":
            return httpx.Response(503, headers={"retry-after": "0"}, json={})
        assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
        return httpx.Response(
            200,
            json={
                "id": "fixture-provider-call",
                "status": "completed",
                "steps": [
                    {"type": "model_output", "content": [{"type": "text", "text": "Rainfall"}]}
                ],
                "usage": {"total_input_tokens": 10, "total_output_tokens": 2, "total_tokens": 12},
            },
        )

    provider = ProviderService(
        store,
        InMemoryCredentialStore(),
        client_factory=lambda key: GeminiClient(key, transport=httpx.MockTransport(transport)),
    )
    provider.save(
        ProviderSettingsUpdate(DEFAULT_GENERATION_MODEL, DEFAULT_CHECKER_MODEL, True),
        api_key="fixture-key",
    )

    async def send():
        return await running.generate_with_provider(
            provider,
            instructions="Use the passage.",
            input_text="Rainfall",
            passages=result.citations,
        )

    async def scenario():
        if outcome == "cancel-admission":
            call = asyncio.create_task(send())
            try:
                assert await asyncio.to_thread(admission_started.wait, 5)
                call.cancel()
                await asyncio.sleep(0)
            finally:
                release_admission.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(call, 5)
            receipts = store.list_model_call_usage()
            assert len(receipts) == 1 and receipts[0].outcome == "cancelled"
            assert sends == []
            return
        if outcome == "stop-first":
            questions.stop_attempt(notebook, conversation.id, attempt.id)
            with pytest.raises(ProviderFailure) as rejected:
                await send()
            assert rejected.value.code == "question_call_not_admitted"
            assert sends == [] and store.list_model_call_usage() == ()
            return
        if outcome == "unavailable":
            with pytest.raises(ProviderFailure):
                await send()
            assert store.list_model_call_usage()[0].outcome == "failed"
        else:
            assert (await send()).output_text == "Rainfall"
            usage = store.list_model_call_usage()[0]
            assert (usage.outcome, usage.provider_request_id, usage.total_tokens) == (
                "completed",
                "fixture-provider-call",
                12,
            )
            assert (
                questions.complete_checked_answer(
                    notebook, conversation.id, owner_instance_id=owner, answer=result
                )
                is None
            )
        with pytest.raises(ProviderFailure) as rejected:
            await send()
        assert rejected.value.code == "question_call_not_admitted"
        expected_sends = 2 if outcome == "unavailable" else 1
        assert len(sends) == expected_sends
        assert len(store.list_model_call_usage()) == 1

    async def run_with_default_pool_occupied():
        limiter = anyio.to_thread.current_default_thread_limiter()
        original_tokens = limiter.total_tokens
        limiter.total_tokens = 1
        occupied, release = Event(), Event()

        def hold_slot():
            occupied.set()
            assert release.wait(15)

        blocker = asyncio.create_task(anyio.to_thread.run_sync(hold_slot))
        call = None
        try:
            assert await asyncio.to_thread(occupied.wait, 5)
            assert limiter.borrowed_tokens == limiter.total_tokens
            call = asyncio.create_task(scenario())
            finished, _ = await asyncio.wait((call,), timeout=5)
            assert call in finished, "Provider admission or settlement waited for the normal pool."
            await call
        finally:
            release.set()
            await blocker
            if call is not None:
                await asyncio.gather(call, return_exceptions=True)
            limiter.total_tokens = original_tokens

    asyncio.run(run_with_default_pool_occupied() if outcome == "pool-busy" else scenario())


def admit_checking(questions, notebook, conversation_id, attempt, passages, **history):
    assert questions.begin_generation(
        notebook,
        conversation_id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
        passages=passages,
        **history,
    )
    assert questions.begin_checking(
        notebook,
        conversation_id,
        attempt.id,
        owner_instance_id=attempt.owner_instance_id,
    )


@pytest.mark.parametrize("first", ["completion", "stop", "trash"])
def test_checked_completion_commits_once_or_loses_to_stop_or_trash(store, original, first):
    questions, notebook, conversation, attempt, result = accept_for_checking(store, original)

    def complete():
        return questions.complete_checked_answer(
            notebook, conversation.id, owner_instance_id=attempt.owner_instance_id, answer=result
        )

    assert complete() is None
    assert questions.begin_attempt(
        notebook, conversation.id, attempt.id, owner_instance_id=attempt.owner_instance_id
    )
    assert complete() is None
    assert not questions.begin_checking(
        notebook, conversation.id, attempt.id, owner_instance_id=attempt.owner_instance_id
    )
    admit_checking(
        questions,
        notebook,
        conversation.id,
        attempt,
        result.citations,
    )

    if first == "stop":
        assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
    elif first == "trash":
        store.trash_source(result.citations[0].source_id, "2099-01-01T00:00:00.000000Z")

    saved = complete()
    assert complete() is None
    view = questions.open_conversation(notebook, conversation.id)
    if first != "completion":
        assert saved is None and len(view.messages) == 1
        assert view.messages[0].attempt_status == ("stopped" if first == "stop" else "interrupted")
        return
    assert saved is not None and saved.checked == result
    assert view.messages[0].attempt_status == "completed"
    assert view.messages[1].answer_id == saved.id
    assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "completed"
    reopened_db = Database(store.database.config)
    reopened_db.initialize()
    reopened = ConversationStore(PersistenceStore(reopened_db))
    assert reopened.open_answer(notebook, conversation.id, saved.id) == saved
    with pytest.raises(ConversationUnavailable):
        reopened.open_answer(notebook, new_id(), saved.id)


def test_completion_cannot_widen_citation_beyond_the_checked_range(store, original):
    questions, notebook, conversation, attempt, result = accept_for_checking(store, original)
    owner = attempt.owner_instance_id
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    admit_checking(questions, notebook, conversation.id, attempt, result.citations)
    with pytest.raises(ConflictingWriteError, match="not supplied"):
        questions.complete_checked_answer(
            notebook,
            conversation.id,
            owner_instance_id=owner,
            answer=replace(result, citations=(replace(result.citations[0], text_range=None),)),
        )
    assert len(questions.open_conversation(notebook, conversation.id).messages) == 1
    assert questions.complete_checked_answer(
        notebook, conversation.id, owner_instance_id=owner, answer=result
    )


def test_concurrent_stop_and_completion_leave_one_consistent_outcome(store, original):
    questions, notebook, conversation, attempt, result = accept_for_checking(store, original)
    owner = attempt.owner_instance_id
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    admit_checking(questions, notebook, conversation.id, attempt, result.citations)
    reference = result.citations[0]
    follow_up = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="And how much?",
        picker_revision=conversation.picker_revision,
        selected=(SelectedPdf(reference.source_id, reference.source_version_id),),
    ).attempt
    history_before = questions.load_question_history(notebook, conversation.id, follow_up.id)
    go = Barrier(2, timeout=10)

    def stop():
        go.wait()
        return questions.stop_attempt(notebook, conversation.id, attempt.id)

    def complete():
        go.wait()
        return questions.complete_checked_answer(
            notebook, conversation.id, owner_instance_id=owner, answer=result
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        stopped, completed = executor.submit(stop), executor.submit(complete)
    answer = completed.result()
    expected = "stopped" if answer is None else "completed"
    assert stopped.result().status == expected
    messages = questions.open_conversation(notebook, conversation.id).messages
    assert messages[0].attempt_status == expected
    assert [message.answer_id for message in messages if message.role == "assistant"] == (
        [] if answer is None else [answer.id]
    )
    assert len(history_before.messages) == 1
    assert (
        questions.load_question_history(notebook, conversation.id, follow_up.id) == history_before
    )


@pytest.mark.parametrize("missing", [None, "marker", "word", "vector"])
def test_accepted_attempt_keeps_its_retained_index_after_same_pdf_rebuild(store, original, missing):
    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    _, _, pdf = original
    _, accepted = questions.load_attempt(notebook, conversation.id, attempt.id)
    assert accepted[0].index_version_ids == (pdf.index,)

    mark_installed(store)
    models = NotebookModelService(store)
    models.choose(notebook, "multilingual-e5", 0, "rebuild-after-question-accepted")
    for job in pending_jobs(store, notebook):
        complete_index_rebuild(store, job[0])
    ready = store.load_readiness(pdf.item.source_id)
    assert ready is not None and ready.source_version_id == pdf.item.source_version_id
    assert ready.index_version_ids != (pdf.index,)
    with store.database.connect() as connection:
        verify_generation(connection, pdf.index)
    if missing is not None:
        with store._transaction() as connection:
            if missing == "marker":
                connection.execute(
                    "DELETE FROM search_components WHERE index_version_id=? AND component='vector'",
                    (pdf.index,),
                )
            else:
                table = {"word": "search_words", "vector": "search_vectors"}[missing]
                connection.execute(
                    f"""DELETE FROM {table} WHERE rowid IN (
                        SELECT row_id FROM search_rows WHERE index_version_id=?
                    )""",
                    (pdf.index,),
                )

    available = missing is None
    assert (
        questions.begin_attempt(
            notebook, conversation.id, attempt.id, owner_instance_id=attempt.owner_instance_id
        )
        is available
    )
    running, selection = questions.load_attempt(notebook, conversation.id, attempt.id)
    assert selection == accepted
    assert (running.status, running.reason_code) == (
        ("running", None) if available else ("interrupted", "saved_index_unavailable")
    )
    if not available:
        return

    encoded = stored_query_vector(store, pdf.index, selection[0].manifest_id)
    representation = encoded.representation
    storage = SearchStorage(store)
    arguments = (notebook, attempt.id, attempt.owner_instance_id)
    for query in ("rainfall", encoded):
        hits = storage.search_frozen_question(
            *arguments,
            (pdf.index, *ready.index_version_ids),
            query,
            representation=representation,
            limit=1,
        )
        assert len(hits) == 1 and hits[0].index_version_id == pdf.index
        assert hits[0].source_version_id == pdf.item.source_version_id and hits[0].mappings
        assert not storage.search_frozen_question(
            *arguments, ready.index_version_ids, query, representation=representation
        )
        assert not storage.search_frozen_question(
            new_id(),
            attempt.id,
            attempt.owner_instance_id,
            (pdf.index,),
            query,
            representation=representation,
        )
    questions.stop_attempt(notebook, conversation.id, attempt.id)
    assert not storage.search_frozen_question(
        *arguments, (pdf.index,), encoded, representation=representation
    )


def stored_query_vector(store, index_id, manifest_id):
    with store.database.connect() as connection:
        settings = connection.execute(
            "SELECT settings_json FROM search_generations WHERE index_version_id=?", (index_id,)
        ).fetchone()[0]
        vector = connection.execute(
            """SELECT v.embedding FROM search_vectors v JOIN search_rows r ON r.row_id=v.rowid
               WHERE r.index_version_id=? LIMIT 1""",
            (index_id,),
        ).fetchone()[0]
    representation = selected_representation(json.loads(settings))
    return EncodedQuery(
        vector, manifest_id, representation, settings_for(representation).get("search_rule_sha256")
    )


@pytest.mark.parametrize("cancellation", ["job", "preparation"])
def test_frozen_search_rejects_cancelled_publication(store, original, monkeypatch, cancellation):
    notebook, client, _ = original
    content = native_text_pdf("Rainfall evidence from a publishing job that is still running.")
    import_id = upload(client, notebook, content)
    finish_job = store.finish_job

    def leave_search_running(job_id, status, *args, **kwargs):
        if store.load_job_by_id(job_id).kind == "pdf-search" and status == "completed":
            return None
        return finish_job(job_id, status, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(store, "finish_job", leave_search_running)
        pdf = publish_import(store, import_id, content)
    readiness = store.load_readiness(pdf.item.source_id)
    assert readiness is not None and readiness.published_by_job_id is not None
    job = readiness.published_by_job_id
    assert store.load_job_status(job).status == "running"
    questions, notebook, conversation, attempt, _ = accept_for_checking(
        store, (notebook, client, pdf)
    )
    owner = attempt.owner_instance_id
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    _, selection = questions.load_attempt(notebook, conversation.id, attempt.id)
    encoded = stored_query_vector(store, pdf.index, selection[0].manifest_id)
    storage = SearchStorage(store)
    arguments = (notebook, attempt.id, owner, (pdf.index,))
    assert storage.search_frozen_question(
        *arguments, "rainfall", representation=encoded.representation
    )
    assert storage.search_frozen_question(*arguments, encoded)

    if cancellation == "job":
        store.cancel_job(job)
    else:
        PreparationControl(store).cancel(pdf.item.source_id, job)
    assert store.load_job_status(job).status == "cancelled"
    assert not storage.search_frozen_question(
        *arguments, "rainfall", representation=encoded.representation
    )
    assert not storage.search_frozen_question(*arguments, encoded)


def test_stop_can_commit_while_question_checks_saved_search_rows(store, original, monkeypatch):
    questions, notebook, conversation, attempt, _ = accept_for_checking(store, original)
    scanned, release_scan = Event(), Event()
    check_rows = conversation_module.saved_question_indexes_have_search_rows

    def pause_after_scan(connection, selection):
        present = check_rows(connection, selection)
        scanned.set()
        assert release_scan.wait(10)
        return present

    monkeypatch.setattr(
        conversation_module, "saved_question_indexes_have_search_rows", pause_after_scan
    )
    with ThreadPoolExecutor(max_workers=1) as executor:
        started = executor.submit(
            questions.begin_attempt,
            notebook,
            conversation.id,
            attempt.id,
            owner_instance_id=attempt.owner_instance_id,
        )
        try:
            assert scanned.wait(5)
            assert questions.stop_attempt(notebook, conversation.id, attempt.id).status == "stopped"
        finally:
            release_scan.set()
        assert started.result(timeout=5) is False


def test_authenticated_notes_and_citation_reads_reopen_the_original_pdf(store, original):
    questions, notebook, conversation, attempt, result = accept_for_checking(store, original)
    _, import_client, old = original
    owner = attempt.owner_instance_id
    assert questions.begin_attempt(notebook, conversation.id, attempt.id, owner_instance_id=owner)
    admit_checking(questions, notebook, conversation.id, attempt, result.citations)
    saved = questions.complete_checked_answer(
        notebook, conversation.id, owner_instance_id=owner, answer=result
    )
    assert saved is not None
    saved_note = questions.save_note(notebook, conversation.id, saved.id)
    replacement = native_text_pdf("A different PDF is now current for this source.")
    latest = publish_import(
        store, upload(import_client, notebook, replacement, old.item.source_id), replacement
    )
    mark_installed(store)
    models = NotebookModelService(store)
    models.choose(notebook, "multilingual-e5", 0, "rebuild-with-saved-question-note")
    for job in pending_jobs(store, notebook):
        complete_index_rebuild(store, job[0])
    assert models.state(notebook)["pending_manifest_id"] is None

    reopened_db = Database(store.database.config)
    reopened_db.initialize()
    reopened = PersistenceStore(reopened_db)
    service = PdfIngestService(reopened, "question-api")
    app = create_app(
        TOKEN, store=reopened, questions=ConversationStore(reopened), pdf_ingest=service
    )
    thread = f"/notebooks/{notebook}/conversations/{conversation.id}"
    answer_path = f"{thread}/answers/{saved.id}"
    citation_path = f"{answer_path}/citations/0"
    with TestClient(app, base_url="http://127.0.0.1") as client:
        assert client.get(thread).status_code == 401
        response = client.get(thread, headers=HEADERS)
        assert response.json()["messages"][-1]["answer_id"] == saved.id
        note = client.post(answer_path + "/note", headers=HEADERS).json()
        assert note["id"] == saved_note.id
        opened = client.get(f"/notebooks/{notebook}/notes/{note['id']}", headers=HEADERS).json()
        assert opened["answer"]["checked"]["payload_json"] == result.payload_json
        assert opened["conversation_id"] == conversation.id
        ready_path = f"/notebooks/{notebook}/questions/ready-pdfs"
        assert client.get(ready_path).status_code == 401
        assert client.get(ready_path, headers=HEADERS).json() == [
            {
                "source_id": old.item.source_id,
                "source_version_id": latest.item.source_version_id,
            }
        ]
        citation = client.get(citation_path, headers=HEADERS)
        assert citation.json()["import_id"] == old.item.id and citation.json()["page_number"] == 1
        assert client.get(citation_path + "/pdf", headers=HEADERS).content == old.content
        assert client.get(answer_path + "/citations/1", headers=HEADERS).status_code == 404
        store.trash_source(old.item.source_id, "2099-01-01T00:00:00.000000Z")
        assert client.get(citation_path + "/pdf", headers=HEADERS).status_code == 404
        assert client.get(ready_path, headers=HEADERS).json() == []


@pytest.mark.parametrize("provider_call", [False, True], ids=["no-call", "pending-summary"])
def test_ask_again_after_restart_uses_current_pdf_and_rejects_the_old_reply(
    store, original, provider_call
):
    questions, notebook, conversation, old_attempt, old_result = accept_for_checking(
        store, original
    )
    _, import_client, old = original
    assert questions.begin_attempt(
        notebook, conversation.id, old_attempt.id, owner_instance_id=old_attempt.owner_instance_id
    )
    record_fixture_provider_call(store, parent_request_id=old_attempt.id)
    record_fixture_provider_call(store, parent_request_id=new_id(), call_type="summary")
    if provider_call:
        record_fixture_provider_call(
            store, parent_request_id=old_attempt.id, call_type="summary", outcome="pending"
        )
    # A question can incur a charge during follow-up processing, before generation.
    running, _ = questions.load_attempt(notebook, conversation.id, old_attempt.id)
    assert not running.generation_started
    assert running.retry_may_repeat_charge is provider_call
    admit_checking(questions, notebook, conversation.id, old_attempt, old_result.citations)
    owner = f"core-{new_id()}"
    reopened_db = Database(store.database.config)
    reopened_db.initialize()
    PersistenceStore(reopened_db).recover_pending_model_calls()
    reopened = ConversationStore.open_and_recover(PersistenceStore(reopened_db), owner)
    assert (
        reopened.load_attempt(notebook, conversation.id, old_attempt.id)[0].status == "interrupted"
    )

    replacement = native_text_pdf("Ask again uses the new current PDF.")
    latest = publish_import(
        store, upload(import_client, notebook, replacement, old.item.source_id), replacement
    )
    observed = []

    async def fake_worker(question):
        observed.append(question)
        assert await question.begin_generation(())
        assert await question.begin_checking()
        return replace(old_result, attempt_id=question.attempt.id, citations=())

    execution = QuestionExecution(reopened, owner, fake_worker)
    app = create_app(TOKEN, store=store, question_execution=execution)
    thread = f"/notebooks/{notebook}/conversations/{conversation.id}"
    payload = {
        "submission_id": new_id(),
        "picker_revision": conversation.picker_revision,
        "selected": [
            {"source_id": latest.item.source_id, "source_version_id": latest.item.source_version_id}
        ],
    }
    skipped = reopened.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text=None,
        picker_revision=conversation.picker_revision,
        selected=(SelectedPdf(latest.item.source_id, latest.item.source_version_id),),
        retry_of_attempt_id=old_attempt.id,
    ).attempt
    assert skipped.may_have_prior_charge is provider_call
    assert not skipped.generation_started
    assert reopened.stop_attempt(notebook, conversation.id, skipped.id).status == "stopped"
    path = f"{thread}/questions/{skipped.id}/ask-again"
    with TestClient(app, base_url="http://127.0.0.1") as client:
        original_status = client.get(f"{thread}/questions/{old_attempt.id}", headers=HEADERS)
        assert original_status.status_code == 200
        assert original_status.json()["retry_may_repeat_charge"] is provider_call
        skipped_status = client.get(f"{thread}/questions/{skipped.id}", headers=HEADERS)
        assert skipped_status.status_code == 200
        assert skipped_status.json()["retry_may_repeat_charge"] is provider_call
        result = client.post(path, json=payload, headers=HEADERS)
        assert result.status_code == 200
        receipt, settled = map(json.loads, result.text.splitlines())
        assert receipt["retry_of_attempt_id"] == skipped.id
        assert receipt["may_have_prior_charge"] is provider_call
        assert settled["status"] == "completed" and settled["id"] != old_attempt.id
        replay = client.post(path, json=payload, headers=HEADERS)
        assert [json.loads(replay.text)["id"]] == [settled["id"]]
    assert len(observed) == 1
    assert observed[0].selection[0].source_version_id == latest.item.source_version_id
    assert observed[0].text == "What does the PDF say?"
    assert (
        reopened.complete_checked_answer(
            notebook,
            conversation.id,
            owner_instance_id=old_attempt.owner_instance_id,
            answer=old_result,
        )
        is None
    )
    assert not reopened.begin_checking(
        notebook,
        conversation.id,
        old_attempt.id,
        owner_instance_id=old_attempt.owner_instance_id,
    )


@pytest.mark.parametrize(
    ("end", "pool_saturated"),
    [
        ("disconnect", False),
        ("cancel_accepting", False),
        ("cancel_running", False),
        ("disconnect", True),
        ("stop", True),
    ],
)
def test_question_connection_loss_interrupts_only_its_owned_attempt(
    store, original, monkeypatch, end, pool_saturated
):
    notebook, _, pdf = original
    questions = ConversationStore(store)
    conversation, selection = new_conversation_with_selection(
        questions, notebook, pdf.item, "Disconnect"
    )
    owner = f"core-{new_id()}"
    path = f"/notebooks/{notebook}/conversations/{conversation.id}/questions"
    body = json.dumps(
        {
            "submission_id": new_id(),
            "text": "Is the original saved?",
            "picker_revision": conversation.picker_revision,
            "selected": [
                {
                    "source_id": selection.source_id,
                    "source_version_id": selection.source_version_id,
                }
            ],
        }
    ).encode()
    accepting, allow_acceptance, accepted = Event(), Event(), Event()
    if end == "cancel_accepting":
        submit = questions.submit_question

        def held_submit(*args, **kwargs):
            accepting.set()
            assert allow_acceptance.wait(10)
            result = submit(*args, **kwargs)
            accepted.set()
            return result

        monkeypatch.setattr(questions, "submit_question", held_submit)

    async def scenario():
        entered, left = asyncio.Event(), asyncio.Event()
        reaping, allow_reap = asyncio.Event(), asyncio.Event()
        starts = []

        async def fake_worker(question):
            starts.append(question.attempt.id)
            assert await question.begin_generation(())
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                with anyio.CancelScope(shield=True):
                    reaping.set()
                    await allow_reap.wait()
                    left.set()

        execution = QuestionExecution(questions, owner, fake_worker)
        app = create_app(TOKEN, store=store, question_execution=execution)
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "root_path": "",
            "query_string": b"",
            "headers": [
                (b"host", b"127.0.0.1"),
                (b"authorization", f"Bearer {TOKEN}".encode()),
                (b"content-type", b"application/json"),
            ],
        }

        async def send_request(messages, request_events):
            async def send(message):
                messages.append(message)

            await app(scope, request_events.get, send)

        def request_events():
            events = asyncio.Queue()
            events.put_nowait({"type": "http.request", "body": body, "more_body": False})
            return events

        initial, replay_events = [], []
        client = request_events()
        running = asyncio.create_task(send_request(initial, client))
        default_limiter = anyio.to_thread.current_default_thread_limiter()
        original_tokens = default_limiter.total_tokens
        pool_busy, release_pool = Event(), Event()
        pool_work = None

        def occupy_default_pool():
            pool_busy.set()
            assert release_pool.wait(15)

        try:
            if end == "cancel_accepting":
                assert await asyncio.to_thread(accepting.wait, 5)
                running.cancel()
                await asyncio.sleep(0)
                allow_acceptance.set()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(running, 5)
                assert await asyncio.to_thread(accepted.wait, 5)
                await asyncio.wait_for(send_request(replay_events, request_events()), 5)
                replay = json.loads(replay_events[1]["body"])
                assert replay["status"] == "interrupted" and not starts
                return
            await asyncio.wait_for(entered.wait(), 5)
            await asyncio.wait_for(send_request(replay_events, request_events()), 5)
            attempt_id = starts[0]
            replay = json.loads(replay_events[1]["body"])
            assert replay["id"] == attempt_id and replay["status"] == "running"
            assert len(starts) == 1 and not left.is_set()
            if pool_saturated:
                default_limiter.total_tokens = 1
                pool_work = asyncio.create_task(anyio.to_thread.run_sync(occupy_default_pool))
                assert await asyncio.to_thread(pool_busy.wait, 5)
                assert default_limiter.borrowed_tokens == default_limiter.total_tokens
            if end == "cancel_running":
                running.cancel()
            elif end == "stop":
                async with httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
                ) as observer:
                    response = await asyncio.wait_for(
                        observer.post(f"{path}/{attempt_id}/stop", headers=HEADERS), 5
                    )
                    assert response.status_code == 200
                    assert response.json()["status"] == "stopped"
            else:
                client.put_nowait({"type": "http.disconnect"})
            await asyncio.wait_for(reaping.wait(), 5)
            assert not questions.begin_checking(
                notebook, conversation.id, attempt_id, owner_instance_id=owner
            )
            assert not left.is_set() and not running.done()
            allow_reap.set()
            if end == "cancel_running":
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(running, 5)
            else:
                await asyncio.wait_for(running, 5)
            assert left.is_set()
            persisted, _ = questions.load_attempt(notebook, conversation.id, attempt_id)
            expected = (
                ("stopped", "user_stopped")
                if end == "stop"
                else ("interrupted", "client_disconnected")
            )
            assert (persisted.status, persisted.reason_code) == expected
        finally:
            allow_acceptance.set()
            allow_reap.set()
            release_pool.set()
            if pool_work is not None:
                await pool_work
                default_limiter.total_tokens = original_tokens
            if not running.done():
                running.cancel()
                await asyncio.gather(running, return_exceptions=True)

    asyncio.run(scenario())


def test_question_and_stop_run_while_pdf_extraction_has_its_worker(store, original):
    notebook, client, ready = original
    pending = store.load_pdf_import(
        upload(client, notebook, native_text_pdf("An unrelated import is still being extracted."))
    )
    with store.database.connect() as connection:
        extract_job = connection.execute(
            "SELECT id FROM jobs WHERE source_version_id=? AND kind='pdf-extract'",
            (pending.source_version_id,),
        ).fetchone()[0]

    import_running, release_import = Event(), Event()
    extract, *remaining = build_pdf_extract_steps(store)

    def delayed_extract(context):
        import_running.set()
        assert release_import.wait(timeout=15)
        return extract.run(context)

    questions = ConversationStore(store)
    conversation, selection = new_conversation_with_selection(
        questions, notebook, ready.item, "Ask"
    )
    owner = f"core-{new_id()}"

    async def scenario():
        question_running, question_reaped = asyncio.Event(), asyncio.Event()

        async def worker(question):
            assert await question.begin_generation(())
            question_running.set()
            try:
                await asyncio.Event().wait()
            finally:
                question_reaped.set()

        runner = JobRunner(
            store, {"pdf-extract": (replace(extract, run=delayed_extract), *remaining)}
        )
        execution = QuestionExecution(questions, owner, worker)
        await runner.start()
        try:
            assert await asyncio.to_thread(import_running.wait, 5)
            submission = await asyncio.to_thread(
                questions.submit_question,
                notebook,
                conversation.id,
                submission_id=new_id(),
                owner_instance_id=owner,
                text="What was ready before?",
                picker_revision=conversation.picker_revision,
                selected=(selection,),
            )
            question = asyncio.create_task(execution.run(notebook, submission))
            try:
                await asyncio.wait_for(question_running.wait(), 5)
                stopped = await asyncio.wait_for(
                    execution.stop(notebook, conversation.id, submission.attempt.id), 5
                )
                assert stopped.status == "stopped"
                assert (await asyncio.wait_for(question, 5)).status == "stopped"
                assert question_reaped.is_set() and runner.snapshot().claimed_job_id == extract_job
            finally:
                if not question.done():
                    question.cancel()
                    await asyncio.gather(question, return_exceptions=True)
            release_import.set()
            async with asyncio.timeout(10):
                while runner.snapshot().claimed_job_id == extract_job:
                    await asyncio.sleep(0.02)
            assert store.load_job_status(extract_job).status == "completed"
        finally:
            release_import.set()
            await runner.stop()

    asyncio.run(scenario())


def test_trash_interrupts_only_questions_that_accepted_the_unsummarized_answer(store, original):
    questions, notebook, conversation, first, result = accept_for_checking(store, original)
    _, client, first_pdf = original
    owner = first.owner_instance_id
    assert questions.begin_attempt(notebook, conversation.id, first.id, owner_instance_id=owner)
    admit_checking(questions, notebook, conversation.id, first, result.citations)

    content = native_text_pdf("An independently selected PDF.")
    other_pdf = publish_import(store, upload(client, notebook, content), content)
    picker = questions.update_picker(
        notebook,
        conversation.id,
        expected_revision=conversation.picker_revision,
        source_ids=[other_pdf.item.source_id],
    )

    def follow_up():
        attempt = questions.submit_question(
            notebook,
            conversation.id,
            submission_id=new_id(),
            owner_instance_id=owner,
            text="Can you expand on that?",
            picker_revision=picker.picker_revision,
            selected=[SelectedPdf(other_pdf.item.source_id, other_pdf.item.source_version_id)],
        ).attempt
        assert questions.begin_attempt(
            notebook, conversation.id, attempt.id, owner_instance_id=owner
        )
        return attempt

    before_answer = follow_up()
    saved = questions.complete_checked_answer(
        notebook, conversation.id, owner_instance_id=owner, answer=result
    )
    assert saved is not None
    with_answer = follow_up()
    frozen = questions.load_question_history(notebook, conversation.id, with_answer.id)
    assert frozen.context is None
    assert saved.id in {message.answer_id for message in frozen.messages}

    store.trash_source(first_pdf.item.source_id, "2099-01-01T00:00:00.000000Z")
    lost = questions.load_attempt(notebook, conversation.id, with_answer.id)[0]
    assert (lost.status, lost.reason_code) == ("interrupted", "source_trashed")
    with pytest.raises(ConflictingWriteError, match="accepted history"):
        questions.load_question_history(notebook, conversation.id, with_answer.id)
    assert not questions.begin_generation(
        notebook, conversation.id, with_answer.id, owner_instance_id=owner, passages=()
    )
    for independent in (before_answer, follow_up()):
        history = questions.load_question_history(notebook, conversation.id, independent.id)
        assert saved.id not in {message.answer_id for message in history.messages}
        assert questions.begin_generation(
            notebook, conversation.id, independent.id, owner_instance_id=owner, passages=()
        )


def test_notes_and_answers_follow_used_evidence_through_trash_and_expiry(
    store, original, monkeypatch
):
    questions, notebook, conversation, attempt, result = accept_for_checking(store, original)
    _, client, old = original
    owner = attempt.owner_instance_id

    def finish(active, checked, context_id=None, *, packed=None):
        assert questions.begin_attempt(
            notebook, conversation.id, active.id, owner_instance_id=owner
        )
        admit_checking(
            questions,
            notebook,
            conversation.id,
            active,
            checked.citations if packed is None else packed,
            history_context_id=context_id,
        )
        saved = questions.complete_checked_answer(
            notebook, conversation.id, owner_instance_id=owner, answer=checked
        )
        assert saved is not None
        return saved

    first = finish(attempt, result)
    first_note = questions.save_note(notebook, conversation.id, first.id)
    assert questions.save_note(notebook, conversation.id, first.id) == first_note
    assert questions.open_note(notebook, first_note.id).answer == first

    reference = result.citations[0]
    uncited_attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="Use the supplied PDF.",
        picker_revision=conversation.picker_revision,
        selected=(SelectedPdf(reference.source_id, reference.source_version_id),),
    ).attempt
    uncited = finish(
        uncited_attempt,
        replace(result, attempt_id=uncited_attempt.id, citations=()),
        packed=result.citations,
    )

    replacement = native_text_pdf("An updated PDF must not replace the notes' original evidence.")
    current = publish_import(
        store, upload(client, notebook, replacement, old.item.source_id), replacement
    )
    with pytest.raises(ConflictingWriteError, match="needed by a saved answer"):
        store.trash_pdf_import(old.item.id, "2000-01-01T00:00:00.000000Z")
    assert old.original.exists()

    other_content = native_text_pdf("A different PDF can support an independent answer.")
    other = publish_import(store, upload(client, notebook, other_content), other_content)
    updated = questions.update_picker(
        notebook,
        conversation.id,
        expected_revision=conversation.picker_revision,
        source_ids=[other.item.source_id],
    )
    other_pdf = SelectedPdf(other.item.source_id, other.item.source_version_id)
    other_passage = store.load_extraction_report(other.extraction).passages[0]
    other_ref = SavedPassageRef(other_pdf.source_id, other_pdf.source_version_id, other_passage.id)

    def submit_next():
        return questions.submit_question(
            notebook,
            conversation.id,
            submission_id=new_id(),
            owner_instance_id=owner,
            text="What else does the evidence say?",
            picker_revision=updated.picker_revision,
            selected=[other_pdf],
        ).attempt

    context_attempt = submit_next()
    accepted_before_context = submit_next()
    assert questions.begin_attempt(
        notebook, conversation.id, context_attempt.id, owner_instance_id=owner
    )
    context = questions.save_question_context(
        notebook,
        conversation.id,
        context_attempt.id,
        owner_instance_id=owner,
        through_ordinal=2,
        schema_version=1,
        payload_json='{"summary":"Rainfall"}',
        history_answer_ids=(first.id,),
    )
    assert context is not None
    assert (
        questions.load_question_history(
            notebook, conversation.id, accepted_before_context.id
        ).context
        is None
    )
    pinned_first_revision = submit_next()
    with monkeypatch.context() as patch:
        patch.setattr("core.questions.history.utc_timestamp", lambda: "2000-01-01T00:00:00.000000Z")
        revised = questions.save_question_context(
            notebook,
            conversation.id,
            context_attempt.id,
            owner_instance_id=owner,
            through_ordinal=2,
            schema_version=1,
            payload_json='{"summary":"Rainfall revised"}',
            history_answer_ids=(first.id,),
        )
    assert revised is not None
    assert (
        questions.load_question_history(notebook, conversation.id, pinned_first_revision.id).context
        == context
    )
    context = revised
    inherited_attempt = submit_next()
    assert (
        questions.load_question_history(notebook, conversation.id, inherited_attempt.id).context
        == context
    )
    inherited = finish(
        inherited_attempt,
        replace(result, attempt_id=inherited_attempt.id, citations=(other_ref,)),
        context_id=context.id,
    )
    inherited_note = questions.save_note(notebook, conversation.id, inherited.id)
    failed_attempt = submit_next()
    assert questions.begin_attempt(
        notebook, conversation.id, failed_attempt.id, owner_instance_id=owner
    )
    admit_checking(
        questions,
        notebook,
        conversation.id,
        failed_attempt,
        (other_ref,),
        history_answer_ids=(first.id,),
        history_context_id=context.id,
    )
    failure = CitationCheckFailure(new_id(), new_id(), 1, "unsupported_citation", (other_ref,))
    assert questions.record_citation_check_failure(
        notebook,
        conversation.id,
        failed_attempt.id,
        owner_instance_id=owner,
        failure=failure,
    )
    assert questions.record_citation_check_failure(
        notebook, conversation.id, failed_attempt.id, owner_instance_id=owner, failure=failure
    )
    invalid_ref = replace(other_ref, passage_id=new_id())
    another_claim = replace(
        failure, claim_id=new_id(), reason_code="passage_not_found", citations=(invalid_ref,)
    )
    assert questions.record_citation_check_failure(
        notebook, conversation.id, failed_attempt.id, owner_instance_id=owner, failure=another_claim
    )
    with pytest.raises(ConflictingWriteError, match="different outcome"):
        questions.record_citation_check_failure(
            notebook,
            conversation.id,
            failed_attempt.id,
            owner_instance_id=owner,
            failure=replace(failure, reason_code="check_unavailable"),
        )
    assert (
        questions.fail_attempt(
            notebook, conversation.id, failed_attempt.id, owner_instance_id=owner
        ).status
        == "failed"
    )
    running_attempt = accepted_before_context
    assert questions.begin_attempt(
        notebook, conversation.id, running_attempt.id, owner_instance_id=owner
    )
    assert questions.begin_generation(
        notebook,
        conversation.id,
        running_attempt.id,
        owner_instance_id=owner,
        passages=(other_ref,),
        history_answer_ids=(first.id,),
    )
    combined_picker = questions.update_picker(
        notebook,
        conversation.id,
        expected_revision=updated.picker_revision,
        source_ids=[current.item.source_id, other.item.source_id],
    )
    independent_attempt = questions.submit_question(
        notebook,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="What does the other PDF say?",
        picker_revision=combined_picker.picker_revision,
        selected=[SelectedPdf(current.item.source_id, current.item.source_version_id), other_pdf],
    ).attempt
    independent = finish(
        independent_attempt,
        replace(result, attempt_id=independent_attempt.id, citations=(other_ref,)),
    )
    independent_note = questions.save_note(notebook, conversation.id, independent.id)
    assert len(questions.list_notes(notebook)) == 3
    with pytest.raises(ConversationUnavailable):
        questions.open_note(new_id(), independent_note.id)

    store.trash_source(old.item.source_id, "2099-01-01T00:00:00.000000Z")
    interrupted, _ = questions.load_attempt(notebook, conversation.id, running_attempt.id)
    assert (interrupted.status, interrupted.reason_code) == ("interrupted", "source_trashed")
    assert not questions.begin_checking(
        notebook, conversation.id, running_attempt.id, owner_instance_id=owner
    )
    pinned, _ = questions.load_attempt(notebook, conversation.id, pinned_first_revision.id)
    assert (pinned.status, pinned.reason_code) == ("interrupted", "source_trashed")
    assert questions.list_notes(notebook) == (independent_note,)
    with pytest.raises(ConversationUnavailable):
        questions.open_answer(notebook, conversation.id, uncited.id)
    with pytest.raises(ConflictingWriteError, match="pinned follow-up context"):
        questions.load_question_history(notebook, conversation.id, inherited_attempt.id)
    with store.database.connect() as connection:
        failures = connection.execute(
            """SELECT candidate_answer_id,claim_id,check_number,reason_code,references_json
               FROM qa_citation_check_failures"""
        ).fetchall()
        assert len(failures) == 2
        missing = next(row for row in failures if row["claim_id"] == another_claim.claim_id)
        assert (
            missing["candidate_answer_id"],
            missing["check_number"],
            missing["reason_code"],
        ) == (
            failure.candidate_answer_id,
            1,
            "passage_not_found",
        )
        assert json.loads(missing["references_json"]) == [
            {
                "source_id": invalid_ref.source_id,
                "source_version_id": invalid_ref.source_version_id,
                "passage_id": invalid_ref.passage_id,
            }
        ]
    for result_answer, result_note in ((first, first_note), (inherited, inherited_note)):
        with pytest.raises(ConversationUnavailable):
            questions.open_answer(notebook, conversation.id, result_answer.id)
        with pytest.raises(ConversationUnavailable):
            questions.open_note(notebook, result_note.id)
        with pytest.raises(ConversationUnavailable):
            questions.save_note(notebook, conversation.id, result_answer.id)
    assert TrashSweeper(store).sweep_once() == ()
    assert old.original.exists()
    store.trash_source(old.item.source_id, "2000-01-01T00:00:00.000000Z")
    assert TrashSweeper(store).sweep_once() == (old.item.source_id,)
    assert not old.original.exists()
    assert questions.open_answer(notebook, conversation.id, independent.id) == independent
    assert questions.list_notes(notebook) == (independent_note,)
    with store.database.connect() as connection:
        assert connection.execute("SELECT id FROM qa_answers").fetchone()[0] == independent.id
        assert connection.execute("SELECT count(*) FROM qa_answers").fetchone()[0] == 1
        assert connection.execute("SELECT count(*) FROM qa_follow_up_contexts").fetchone()[0] == 0
        assert (
            connection.execute("SELECT count(*) FROM qa_citation_check_failures").fetchone()[0] == 0
        )
        assert not connection.execute("PRAGMA foreign_key_check").fetchall()
