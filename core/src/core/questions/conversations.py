"""Notebook-scoped conversation reads and atomic question acceptance."""

import hashlib
import json
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass

from core.persistence.errors import ConflictingWriteError
from core.persistence.models import new_id, utc_timestamp, validate_id
from core.persistence.store import PersistenceStore
from core.questions.answers import (
    CheckedAnswer,
    Note,
    OpenNote,
    SavedAnswer,
    has_unavailable_used_version,
    read_checked_answer,
    record_generation_inputs,
    save_checked_answer,
)
from core.questions.check_failures import CitationCheckFailure, save_citation_check_failure
from core.questions.citations import (
    SavedPassageRef,
    SavedPassageUnavailable,
    SavedPdfPassage,
    lookup_saved_pdf_passage,
)
from core.questions.history import (
    FollowUpContext,
    HistoryMessage,
    has_unavailable_history,
    history_messages,
    latest_context_id,
    load_context,
    pin_history_answers,
    save_follow_up_context,
)
from core.questions.selection import (
    ReadyQuestionPdf,
    SelectedPdf,
    list_ready_question_pdfs,
    resolve_question_selection,
    saved_question_indexes_are_available,
    saved_question_indexes_have_search_rows,
    saved_question_selection_is_current,
)


class ConversationUnavailable(LookupError):
    def __init__(self) -> None:
        super().__init__("The conversation or question is unavailable in this notebook.")


class QuestionNotRetrievable(LookupError):
    def __init__(self, reason_code: str) -> None:
        super().__init__("The question is not available for retrieval.")
        self.reason_code = reason_code


@dataclass(frozen=True, slots=True)
class Conversation:
    id: str
    notebook_id: str
    title: str
    picker_revision: int
    created_at: str
    updated_at: str


@dataclass(frozen=True, slots=True)
class ConversationMessage:
    id: str
    ordinal: int
    role: str
    user_text: str | None
    created_at: str
    attempt_id: str | None
    attempt_status: str | None
    attempt_reason_code: str | None
    answer_id: str | None


@dataclass(frozen=True, slots=True)
class ConversationView:
    conversation: Conversation
    selected_source_ids: tuple[str, ...]
    messages: tuple[ConversationMessage, ...]


@dataclass(frozen=True, slots=True)
class QuestionHistory:
    messages: tuple[HistoryMessage, ...]
    context: FollowUpContext | None


@dataclass(frozen=True, slots=True)
class QuestionAttempt:
    id: str
    conversation_id: str
    question_message_id: str
    owner_instance_id: str
    history_through_ordinal: int
    status: str
    reason_code: str | None
    created_at: str
    updated_at: str
    generation_started: bool
    checking_started: bool
    retry_of_attempt_id: str | None
    may_have_prior_charge: bool
    retry_may_repeat_charge: bool


@dataclass(frozen=True, slots=True)
class QuestionSubmission:
    attempt: QuestionAttempt
    text: str
    # Only the caller that created the attempt may dispatch it, after commit.
    created: bool


class ConversationStore:
    def __init__(self, persistence: PersistenceStore) -> None:
        self._persistence = persistence

    @classmethod
    def open_and_recover(
        cls, persistence: PersistenceStore, owner_instance_id: str
    ) -> "ConversationStore":
        """Open and recover under the core's existing exclusive library lock."""
        questions = cls(persistence)
        questions.interrupt_abandoned_attempts(owner_instance_id)
        return questions

    def create_conversation(self, notebook_id: str, title: str) -> Conversation:
        validate_id(notebook_id)
        title = title.strip()
        if not title:
            raise ValueError("conversation title must not be empty")
        conversation_id, now = new_id(), utc_timestamp()
        with self._persistence._transaction() as connection:
            _require_notebook(connection, notebook_id)
            connection.execute(
                """INSERT INTO qa_conversations(id,notebook_id,title,created_at,updated_at)
                   VALUES(?,?,?,?,?)""",
                (conversation_id, notebook_id, title, now, now),
            )
        return Conversation(conversation_id, notebook_id, title, 0, now, now)

    def ready_question_pdfs(self, notebook_id: str) -> tuple[SelectedPdf, ...]:
        validate_id(notebook_id)
        with self._persistence._transaction(write=False) as connection:
            _require_notebook(connection, notebook_id)
            return list_ready_question_pdfs(connection, notebook_id)

    def list_conversations(self, notebook_id: str) -> tuple[Conversation, ...]:
        validate_id(notebook_id)
        with self._persistence._transaction(write=False) as connection:
            _require_notebook(connection, notebook_id)
            rows = connection.execute(
                """SELECT * FROM qa_conversations WHERE notebook_id=?
                   ORDER BY updated_at DESC,id""",
                (notebook_id,),
            )
            return tuple(_conversation(row) for row in rows)

    def open_conversation(self, notebook_id: str, conversation_id: str) -> ConversationView:
        _validate_conversation_ids(notebook_id, conversation_id)
        with self._persistence._transaction(write=False) as connection:
            row = _require_conversation(connection, notebook_id, conversation_id)
            return ConversationView(
                _conversation(row),
                _picker_ids(connection, conversation_id),
                _visible_messages(connection, conversation_id, row["last_message_ordinal"]),
            )

    def update_picker(
        self,
        notebook_id: str,
        conversation_id: str,
        *,
        expected_revision: int,
        source_ids: Sequence[str],
    ) -> Conversation:
        _validate_conversation_ids(notebook_id, conversation_id)
        for source_id in source_ids:
            validate_id(source_id)
        if len(set(source_ids)) != len(source_ids):
            raise ValueError("a picker source cannot be selected twice")

        with self._persistence._transaction() as connection:
            current = _require_conversation(connection, notebook_id, conversation_id)
            if current["picker_revision"] != expected_revision:
                raise ConflictingWriteError(
                    "The saved source picker changed. Reopen it and try again."
                )
            if tuple(source_ids) == _picker_ids(connection, conversation_id):
                return _conversation(current)
            sources = connection.execute(
                """SELECT s.id FROM sources s
                   WHERE s.notebook_id=? AND s.id IN (SELECT value FROM json_each(?))
                     AND EXISTS(SELECT 1 FROM pdf_imports p WHERE p.source_id=s.id)
                     AND NOT EXISTS(SELECT 1 FROM source_trash t WHERE t.source_id=s.id)""",
                (notebook_id, json.dumps(list(source_ids))),
            )
            if {row["id"] for row in sources} != set(source_ids):
                raise ValueError("A picker source is not an accessible PDF in this notebook.")
            connection.execute(
                "DELETE FROM qa_picker_sources WHERE conversation_id=?", (conversation_id,)
            )
            connection.executemany(
                """INSERT INTO qa_picker_sources(conversation_id,notebook_id,source_id,ordinal)
                   VALUES(?,?,?,?)""",
                (
                    (conversation_id, notebook_id, source_id, ordinal)
                    for ordinal, source_id in enumerate(source_ids)
                ),
            )
            updated = connection.execute(
                """UPDATE qa_conversations SET picker_revision=picker_revision+1,updated_at=?
                   WHERE id=? RETURNING *""",
                (utc_timestamp(), conversation_id),
            ).fetchone()
            return _conversation(updated)

    def submit_question(
        self,
        notebook_id: str,
        conversation_id: str,
        *,
        submission_id: str,
        owner_instance_id: str,
        text: str | None,
        picker_revision: int,
        selected: Sequence[SelectedPdf],
        retry_of_attempt_id: str | None = None,
    ) -> QuestionSubmission:
        """Save the question, history boundary and exact versions before returning."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(submission_id)
        _validate_attempt_owner(owner_instance_id)
        if retry_of_attempt_id is not None:
            validate_id(retry_of_attempt_id)
            if text is not None:
                raise ValueError("Ask again uses the original question text.")
        elif text is None or not text.strip():
            raise ValueError("question text must not be empty")
        selected = tuple(selected)
        for pdf in selected:
            validate_id(pdf.source_id)
            validate_id(pdf.source_version_id)
        with self._persistence._transaction() as connection:
            conversation = _require_conversation(connection, notebook_id, conversation_id)
            prior_charge = False
            if retry_of_attempt_id is not None:
                earlier = _require_attempt(
                    connection, notebook_id, conversation_id, retry_of_attempt_id
                )
                if earlier["status"] in ("accepted", "running"):
                    raise ConflictingWriteError("Stop the earlier question before asking again.")
                text = connection.execute(
                    "SELECT user_text FROM qa_messages WHERE id=?",
                    (earlier["question_message_id"],),
                ).fetchone()["user_text"]
                prior_charge = _retry_may_repeat_charge(connection, earlier)
            assert text is not None
            fingerprint = _submission_fingerprint(
                text, picker_revision, selected, retry_of_attempt_id
            )
            previous = connection.execute(
                "SELECT * FROM qa_attempts WHERE conversation_id=? AND submission_id=?",
                (conversation_id, submission_id),
            ).fetchone()
            if previous is not None:
                if previous["submission_sha256"] != fingerprint:
                    raise ConflictingWriteError(
                        "The submission ID already belongs to a different question."
                    )
                return QuestionSubmission(_attempt(connection, previous), text, created=False)

            if conversation["picker_revision"] != picker_revision or tuple(
                pdf.source_id for pdf in selected
            ) != _picker_ids(connection, conversation_id):
                raise ConflictingWriteError(
                    "The saved source picker changed. Reopen it and try again."
                )
            exact = resolve_question_selection(connection, notebook_id, selected)
            now = utc_timestamp()
            message_id, attempt_id = new_id(), new_id()
            history_end = conversation["last_message_ordinal"]
            history_context_id = latest_context_id(connection, conversation_id, history_end)
            connection.execute(
                """INSERT INTO qa_messages(id,conversation_id,ordinal,role,user_text,created_at)
                   VALUES(?,?,?,'user',?,?)""",
                (message_id, conversation_id, history_end + 1, text, now),
            )
            row = connection.execute(
                """INSERT INTO qa_attempts(
                        id,conversation_id,notebook_id,question_message_id,submission_id,
                        retry_of_attempt_id,may_have_prior_charge,submission_sha256,
                        owner_instance_id,history_through_ordinal,
                        history_context_id,selected_source_count,status,
                        created_at,updated_at
                    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'accepted',?,?) RETURNING *""",
                (
                    attempt_id,
                    conversation_id,
                    notebook_id,
                    message_id,
                    submission_id,
                    retry_of_attempt_id,
                    prior_charge,
                    fingerprint,
                    owner_instance_id,
                    history_end,
                    history_context_id,
                    len(exact),
                    now,
                    now,
                ),
            ).fetchone()
            _save_selection(connection, notebook_id, attempt_id, exact)
            pin_history_answers(connection, row)
            connection.execute(
                "UPDATE qa_conversations SET last_message_ordinal=?,updated_at=? WHERE id=?",
                (history_end + 1, now, conversation_id),
            )
            return QuestionSubmission(_attempt(connection, row), text, created=True)

    def load_attempt_status(
        self, notebook_id: str, conversation_id: str, attempt_id: str
    ) -> QuestionAttempt:
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        with self._persistence._transaction(write=False) as connection:
            return _attempt(
                connection, _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            )

    def load_attempt(
        self, notebook_id: str, conversation_id: str, attempt_id: str
    ) -> tuple[QuestionAttempt, tuple[ReadyQuestionPdf, ...]]:
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        with self._persistence._transaction(write=False) as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            return _attempt(connection, row), _attempt_sources(connection, attempt_id)

    def load_retrieval_selection(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> tuple[QuestionAttempt, tuple[ReadyQuestionPdf, ...]]:
        """Return the running attempt's immutable selection after current eligibility checks."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        with self._persistence._transaction(write=False) as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if row["status"] != "running":
                raise QuestionNotRetrievable("question_not_running")
            if row["owner_instance_id"] != owner_instance_id:
                raise QuestionNotRetrievable("owner_mismatch")
            selection = _attempt_sources(connection, attempt_id)
            if not _versions_are_current(connection, row, selection):
                raise QuestionNotRetrievable("source_changed")
            if not saved_question_indexes_are_available(connection, selection):
                raise QuestionNotRetrievable("saved_index_unavailable")
            if not saved_question_indexes_have_search_rows(connection, selection):
                raise QuestionNotRetrievable("saved_index_unavailable")
            return _attempt(connection, row), selection

    def load_question_history(
        self, notebook_id: str, conversation_id: str, attempt_id: str
    ) -> QuestionHistory:
        """Read only messages and the context revision available at acceptance."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        with self._persistence._transaction(write=False) as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            context_id = row["history_context_id"]
            context = load_context(connection, conversation_id, context_id) if context_id else None
            if context_id is not None and context is None:
                raise ConflictingWriteError("The pinned follow-up context is no longer available.")
            return QuestionHistory(
                history_messages(connection, row),
                context,
            )

    def save_question_context(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
        through_ordinal: int,
        schema_version: int,
        payload_json: str,
        history_answer_ids: Sequence[str],
        reused_context_id: str | None = None,
    ) -> FollowUpContext | None:
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        with self._persistence._transaction() as connection:
            row = self._admit_running_question(
                connection, notebook_id, conversation_id, attempt_id, owner_instance_id
            )
            if row is None:
                return None
            saved = save_follow_up_context(
                connection,
                row,
                through_ordinal=through_ordinal,
                schema_version=schema_version,
                payload_json=payload_json,
                history_answer_ids=history_answer_ids,
                reused_context_id=reused_context_id,
            )
            connection.execute(
                "UPDATE qa_attempts SET history_context_id=? WHERE id=?",
                (saved.id, attempt_id),
            )
            return saved

    def admit_context_summary(
        self,
        connection: sqlite3.Connection,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> bool:
        """Admit a paid summary call only while the attempt and selection stay eligible."""
        return (
            self._admit_running_question(
                connection, notebook_id, conversation_id, attempt_id, owner_instance_id
            )
            is not None
        )

    def _admit_running_question(
        self,
        connection: sqlite3.Connection,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        owner_instance_id: str,
    ) -> sqlite3.Row | None:
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
        if row["status"] != "running" or row["owner_instance_id"] != owner_instance_id:
            return None
        if has_unavailable_history(connection, row):
            _set_attempt_status(connection, attempt_id, "interrupted", "history_unavailable")
            return None
        selection = _attempt_sources(connection, attempt_id)
        if not _versions_are_current(connection, row, selection):
            _set_attempt_status(connection, attempt_id, "interrupted", "source_changed")
            return None
        if not saved_question_indexes_are_available(connection, selection):
            _set_attempt_status(connection, attempt_id, "interrupted", "saved_index_unavailable")
            return None
        if not saved_question_indexes_have_search_rows(connection, selection):
            _set_attempt_status(connection, attempt_id, "interrupted", "saved_index_unavailable")
            return None
        return row

    def _admit_stage_question(
        self,
        connection: sqlite3.Connection,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        owner_instance_id: str,
        *,
        require_checking: bool,
    ) -> bool:
        row = self._admit_running_question(
            connection, notebook_id, conversation_id, attempt_id, owner_instance_id
        )
        if row is None or not row["generation_started"]:
            return False
        if bool(row["checking_started"]) != require_checking:
            return False
        if has_unavailable_used_version(connection, attempt_id):
            _set_attempt_status(connection, attempt_id, "interrupted", "source_changed")
            return False
        return True

    def admit_generation_retry(
        self,
        connection: sqlite3.Connection,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> bool:
        """Recheck a generation retry after backoff while generation remains current."""
        return self._admit_stage_question(
            connection,
            notebook_id,
            conversation_id,
            attempt_id,
            owner_instance_id,
            require_checking=False,
        )

    def admit_format_repair(
        self,
        connection: sqlite3.Connection,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> bool:
        """Admit repair only during generation, before checking starts."""
        return self._admit_stage_question(
            connection,
            notebook_id,
            conversation_id,
            attempt_id,
            owner_instance_id,
            require_checking=False,
        )

    def admit_support_check(
        self,
        connection: sqlite3.Connection,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> bool:
        """Admit one paid support check only while checking stays owned and current."""
        return self._admit_stage_question(
            connection,
            notebook_id,
            conversation_id,
            attempt_id,
            owner_instance_id,
            require_checking=True,
        )

    def admit_citation_retry(
        self,
        connection: sqlite3.Connection,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> bool:
        """Admit one paid citation retry while checking remains active and valid."""
        return self._admit_stage_question(
            connection,
            notebook_id,
            conversation_id,
            attempt_id,
            owner_instance_id,
            require_checking=True,
        )

    def begin_attempt(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> bool:
        """Give the accepting owner permission to start this attempt at most once."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        with self._persistence._transaction(write=False) as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if row["status"] != "accepted" or row["owner_instance_id"] != owner_instance_id:
                return False
            saved = _attempt_sources(connection, attempt_id)
            has_search_rows = saved_question_indexes_have_search_rows(connection, saved)

        # Stop and source mutations can commit during the native row check.
        # Purge removes native rows and generation metadata in the same write.
        with self._persistence._transaction() as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if row["status"] != "accepted" or row["owner_instance_id"] != owner_instance_id:
                return False
            if has_unavailable_history(connection, row):
                _set_attempt_status(connection, attempt_id, "interrupted", "history_unavailable")
                return False
            if not _versions_are_current(connection, row, saved):
                _set_attempt_status(connection, attempt_id, "interrupted", "source_changed")
                return False
            if not has_search_rows or not saved_question_indexes_are_available(connection, saved):
                _set_attempt_status(
                    connection, attempt_id, "interrupted", "saved_index_unavailable"
                )
                return False
            _set_attempt_status(connection, attempt_id, "running", None)
            return True

    def begin_generation(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
        passages: Sequence[SavedPassageRef],
        history_answer_ids: Sequence[str] = (),
        history_context_id: str | None = None,
    ) -> bool:
        """Fence entry to generation and record the content actually packed for it."""
        with self._persistence._transaction() as connection:
            return self.admit_generation(
                connection,
                notebook_id,
                conversation_id,
                attempt_id,
                owner_instance_id=owner_instance_id,
                passages=passages,
                history_answer_ids=history_answer_ids,
                history_context_id=history_context_id,
            )

    def admit_generation(
        self,
        connection: sqlite3.Connection,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
        passages: Sequence[SavedPassageRef],
        history_answer_ids: Sequence[str] = (),
        history_context_id: str | None = None,
    ) -> bool:
        """Reserve the first generation call using the caller's write transaction."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
        if (
            row["status"] != "running"
            or row["owner_instance_id"] != owner_instance_id
            or row["generation_started"]
        ):
            return False
        if has_unavailable_history(connection, row):
            _set_attempt_status(connection, attempt_id, "interrupted", "history_unavailable")
            return False
        selection = _attempt_sources(connection, attempt_id)
        if not _versions_are_current(connection, row, selection):
            _set_attempt_status(connection, attempt_id, "interrupted", "source_changed")
            return False
        record_generation_inputs(
            connection, row, selection, passages, history_answer_ids, history_context_id
        )
        connection.execute(
            "UPDATE qa_attempts SET generation_started=1,updated_at=? WHERE id=?",
            (utc_timestamp(), attempt_id),
        )
        return True

    def begin_checking(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> bool:
        """Fence checking against Stop and source changes before invoking the checker."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        with self._persistence._transaction() as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if (
                row["status"] != "running"
                or row["owner_instance_id"] != owner_instance_id
                or not row["generation_started"]
                or row["checking_started"]
            ):
                return False
            if has_unavailable_used_version(connection, attempt_id):
                _set_attempt_status(connection, attempt_id, "interrupted", "source_changed")
                return False
            connection.execute(
                "UPDATE qa_attempts SET checking_started=1,updated_at=? WHERE id=?",
                (utc_timestamp(), attempt_id),
            )
            return True

    def complete_checked_answer(
        self,
        notebook_id: str,
        conversation_id: str,
        *,
        owner_instance_id: str,
        answer: CheckedAnswer,
    ) -> SavedAnswer | None:
        """Save an internal checker's result only if completion wins the write."""
        _validate_conversation_ids(notebook_id, conversation_id)
        _validate_attempt_owner(owner_instance_id)
        if not isinstance(answer, CheckedAnswer):
            raise TypeError("Expected a checked answer from the checker.")
        attempt_id = validate_id(answer.attempt_id)
        with self._persistence._transaction() as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if (
                row["status"] != "running"
                or row["owner_instance_id"] != owner_instance_id
                or not row["checking_started"]
            ):
                return None
            selection = _attempt_sources(connection, attempt_id)
            if not _versions_are_current(
                connection, row, selection
            ) or has_unavailable_used_version(connection, attempt_id):
                _set_attempt_status(connection, attempt_id, "interrupted", "source_changed")
                return None
            saved = save_checked_answer(connection, row, answer, utc_timestamp())
            _set_attempt_status(connection, attempt_id, "completed", None)
            return saved

    def record_citation_check_failure(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
        failure: CitationCheckFailure,
    ) -> bool:
        """Persist a check outcome even when checking never produces an answer."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        with self._persistence._transaction() as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if (
                row["status"] != "running"
                or row["owner_instance_id"] != owner_instance_id
                or not row["checking_started"]
            ):
                return False
            save_citation_check_failure(connection, attempt_id, failure)
            return True

    def open_answer(self, notebook_id: str, conversation_id: str, answer_id: str) -> SavedAnswer:
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(answer_id)
        with self._persistence._transaction(write=False) as connection:
            answer = _visible_answer(connection, notebook_id, conversation_id, answer_id)
            return read_checked_answer(connection, answer)

    def save_note(self, notebook_id: str, conversation_id: str, answer_id: str) -> Note:
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(answer_id)
        with self._persistence._transaction() as connection:
            _visible_answer(connection, notebook_id, conversation_id, answer_id)
            connection.execute(
                """INSERT INTO qa_notes(id,answer_id,created_at) VALUES(?,?,?)
                   ON CONFLICT(answer_id) DO NOTHING""",
                (new_id(), answer_id, utc_timestamp()),
            )
            note = connection.execute(
                "SELECT id,answer_id,created_at FROM qa_notes WHERE answer_id=?", (answer_id,)
            ).fetchone()
            return Note(*note)

    def list_notes(self, notebook_id: str) -> tuple[Note, ...]:
        validate_id(notebook_id)
        with self._persistence._transaction(write=False) as connection:
            _require_notebook(connection, notebook_id)
            return tuple(
                Note(*note)
                for note in connection.execute(
                    """SELECT n.id,n.answer_id,n.created_at FROM qa_notes n
                       JOIN qa_visible_answers a ON a.id=n.answer_id
                       JOIN qa_conversations c ON c.id=a.conversation_id
                       WHERE c.notebook_id=? ORDER BY n.created_at DESC,n.id""",
                    (notebook_id,),
                )
            )

    def open_note(self, notebook_id: str, note_id: str) -> OpenNote:
        validate_id(notebook_id)
        validate_id(note_id)
        with self._persistence._transaction(write=False) as connection:
            row = connection.execute(
                """SELECT a.*,n.id AS note_id,n.created_at AS note_created_at FROM qa_notes n
                   JOIN qa_visible_answers a ON a.id=n.answer_id
                   JOIN qa_conversations c ON c.id=a.conversation_id
                   WHERE c.notebook_id=? AND n.id=?""",
                (notebook_id, note_id),
            ).fetchone()
            if row is None:
                raise ConversationUnavailable()
            return OpenNote(
                Note(row["note_id"], row["id"], row["note_created_at"]),
                read_checked_answer(connection, row),
                row["conversation_id"],
            )

    def stop_attempt(
        self, notebook_id: str, conversation_id: str, attempt_id: str
    ) -> QuestionAttempt:
        """Stop this question, or report the outcome if it already finished."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        with self._persistence._transaction() as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if row["status"] in ("accepted", "running"):
                row = _set_attempt_status(connection, attempt_id, "stopped", "user_stopped")
            return _attempt(connection, row)

    def interrupt_attempt(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
    ) -> QuestionAttempt:
        """Interrupt unfinished work when its owning client disconnects."""
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        with self._persistence._transaction() as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if row["owner_instance_id"] == owner_instance_id and row["status"] in (
                "accepted",
                "running",
            ):
                row = _set_attempt_status(
                    connection, attempt_id, "interrupted", "client_disconnected"
                )
            return _attempt(connection, row)

    def fail_attempt(
        self,
        notebook_id: str,
        conversation_id: str,
        attempt_id: str,
        *,
        owner_instance_id: str,
        busy: bool = False,
    ) -> QuestionAttempt:
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(attempt_id)
        _validate_attempt_owner(owner_instance_id)
        with self._persistence._transaction() as connection:
            row = _require_attempt(connection, notebook_id, conversation_id, attempt_id)
            if row["owner_instance_id"] == owner_instance_id and row["status"] in (
                "accepted",
                "running",
            ):
                row = _set_attempt_status(
                    connection,
                    attempt_id,
                    "failed",
                    "question_busy" if busy else "question_processing_failed",
                )
            return _attempt(connection, row)

    def open_answer_citation(
        self, notebook_id: str, conversation_id: str, answer_id: str, ordinal: int
    ) -> SavedPdfPassage:
        _validate_conversation_ids(notebook_id, conversation_id)
        validate_id(answer_id)
        with self._persistence._transaction(write=False) as connection:
            row = _visible_answer(connection, notebook_id, conversation_id, answer_id)
            citations = read_checked_answer(connection, row).checked.citations
            if not 0 <= ordinal < len(citations):
                raise ConversationUnavailable()
            return lookup_saved_pdf_passage(connection, notebook_id, citations[ordinal])

    def load_saved_passages(
        self, notebook_id: str, references: Sequence[SavedPassageRef]
    ) -> tuple[SavedPdfPassage | None, ...]:
        """Resolve saved passages in one read snapshot for answer reference checks."""
        validate_id(notebook_id)
        with self._persistence._transaction(write=False) as connection:
            resolved: list[SavedPdfPassage | None] = []
            for reference in references:
                try:
                    resolved.append(lookup_saved_pdf_passage(connection, notebook_id, reference))
                except SavedPassageUnavailable:
                    resolved.append(None)
            return tuple(resolved)

    def interrupt_abandoned_attempts(self, current_owner_instance_id: str) -> int:
        """Interrupt prior work at startup, with exclusive ownership of the library."""
        _validate_attempt_owner(current_owner_instance_id)
        with self._persistence._transaction() as connection:
            result = connection.execute(
                """UPDATE qa_attempts
                   SET status='interrupted',reason_code='core_restarted',updated_at=?
                   WHERE status IN ('accepted','running') AND owner_instance_id<>?""",
                (utc_timestamp(), current_owner_instance_id),
            )
            return result.rowcount


def _validate_conversation_ids(notebook_id: str, conversation_id: str) -> None:
    validate_id(notebook_id)
    validate_id(conversation_id)


def _validate_attempt_owner(owner_instance_id: str) -> None:
    # The application passes its "core-<uuid>" instance identity, not a row ID.
    if not owner_instance_id.strip():
        raise ValueError("question owner instance must not be empty")


def _require_notebook(connection: sqlite3.Connection, notebook_id: str) -> None:
    if connection.execute("SELECT 1 FROM notebooks WHERE id=?", (notebook_id,)).fetchone() is None:
        raise ConversationUnavailable()


def _require_conversation(
    connection: sqlite3.Connection, notebook_id: str, conversation_id: str
) -> sqlite3.Row:
    row = connection.execute(
        "SELECT * FROM qa_conversations WHERE notebook_id=? AND id=?",
        (notebook_id, conversation_id),
    ).fetchone()
    if row is None:
        raise ConversationUnavailable()
    return row


def _require_attempt(
    connection: sqlite3.Connection, notebook_id: str, conversation_id: str, attempt_id: str
) -> sqlite3.Row:
    row = connection.execute(
        "SELECT * FROM qa_attempts WHERE notebook_id=? AND conversation_id=? AND id=?",
        (notebook_id, conversation_id, attempt_id),
    ).fetchone()
    if row is None:
        raise ConversationUnavailable()
    return row


def _visible_answer(
    connection: sqlite3.Connection, notebook_id: str, conversation_id: str, answer_id: str
) -> sqlite3.Row:
    answer = connection.execute(
        """SELECT a.* FROM qa_visible_answers a
           JOIN qa_conversations c ON c.id=a.conversation_id
           WHERE c.notebook_id=? AND c.id=? AND a.id=?""",
        (notebook_id, conversation_id, answer_id),
    ).fetchone()
    if answer is None:
        raise ConversationUnavailable()
    return answer


def _visible_messages(
    connection: sqlite3.Connection, conversation_id: str, through_ordinal: int
) -> tuple[ConversationMessage, ...]:
    messages = connection.execute(
        """SELECT m.id,m.ordinal,m.role,m.user_text,m.created_at,
                  q.id,q.status,q.reason_code,m.answer_id
           FROM qa_visible_messages m LEFT JOIN qa_attempts q
               ON q.question_message_id=m.id AND q.conversation_id=m.conversation_id
           WHERE m.conversation_id=? AND m.ordinal<=?
           ORDER BY m.ordinal""",
        (conversation_id, through_ordinal),
    )
    return tuple(ConversationMessage(*message) for message in messages)


def _attempt_sources(
    connection: sqlite3.Connection, attempt_id: str
) -> tuple[ReadyQuestionPdf, ...]:
    rows = connection.execute(
        "SELECT * FROM qa_attempt_sources WHERE attempt_id=? ORDER BY ordinal", (attempt_id,)
    )
    return tuple(
        ReadyQuestionPdf(
            row["source_id"],
            row["source_version_id"],
            row["import_id"],
            row["extraction_version_id"],
            row["review_generation"],
            row["manifest_id"],
            tuple(json.loads(row["index_version_ids_json"])),
        )
        for row in rows
    )


def _set_attempt_status(
    connection: sqlite3.Connection, attempt_id: str, status: str, reason: str | None
) -> sqlite3.Row:
    # The caller owns the write transaction and has checked the previous status.
    return connection.execute(
        """UPDATE qa_attempts SET status=?,reason_code=?,updated_at=?
           WHERE id=? RETURNING *""",
        (status, reason, utc_timestamp(), attempt_id),
    ).fetchone()


def _versions_are_current(
    connection: sqlite3.Connection, attempt: sqlite3.Row, saved: Sequence[ReadyQuestionPdf]
) -> bool:
    if len(saved) != attempt["selected_source_count"]:
        return False
    # Publishing a new index for the same PDF or switching the notebook model
    # does not replace the evidence recorded for this attempt.
    return saved_question_selection_is_current(connection, attempt["notebook_id"], saved)


def _picker_ids(connection: sqlite3.Connection, conversation_id: str) -> tuple[str, ...]:
    return tuple(
        row["source_id"]
        for row in connection.execute(
            "SELECT source_id FROM qa_picker_sources WHERE conversation_id=? ORDER BY ordinal",
            (conversation_id,),
        )
    )


def _conversation(row: sqlite3.Row) -> Conversation:
    return Conversation(
        row["id"],
        row["notebook_id"],
        row["title"],
        row["picker_revision"],
        row["created_at"],
        row["updated_at"],
    )


def _retry_may_repeat_charge(connection: sqlite3.Connection, row: sqlite3.Row) -> bool:
    if row["may_have_prior_charge"]:
        return True
    # Even a cancelled receipt can follow a provider response and a retry delay.
    # Until the provider can prove no send in the logical call, warn conservatively.
    return (
        connection.execute(
            """SELECT 1 FROM model_call_usage
           WHERE parent_request_id=? AND call_type <> 'settings_test' LIMIT 1""",
            (row["id"],),
        ).fetchone()
        is not None
    )


def _attempt(connection: sqlite3.Connection, row: sqlite3.Row) -> QuestionAttempt:
    return QuestionAttempt(
        row["id"],
        row["conversation_id"],
        row["question_message_id"],
        row["owner_instance_id"],
        row["history_through_ordinal"],
        row["status"],
        row["reason_code"],
        row["created_at"],
        row["updated_at"],
        bool(row["generation_started"]),
        bool(row["checking_started"]),
        row["retry_of_attempt_id"],
        bool(row["may_have_prior_charge"]),
        _retry_may_repeat_charge(connection, row),
    )


def _submission_fingerprint(
    text: str,
    picker_revision: int,
    selected: Sequence[SelectedPdf],
    retry_of_attempt_id: str | None,
) -> str:
    payload = [text, picker_revision, [[pdf.source_id, pdf.source_version_id] for pdf in selected]]
    if retry_of_attempt_id is not None:
        payload.append(retry_of_attempt_id)
    return hashlib.sha256(json.dumps(payload, separators=(",", ":")).encode("utf-8")).hexdigest()


def _save_selection(
    connection: sqlite3.Connection,
    notebook_id: str,
    attempt_id: str,
    selected: Sequence[ReadyQuestionPdf],
) -> None:
    connection.executemany(
        """INSERT INTO qa_attempt_sources(
               attempt_id,notebook_id,source_id,source_version_id,ordinal,import_id,
               extraction_version_id,review_generation,manifest_id,index_version_ids_json
           ) VALUES(?,?,?,?,?,?,?,?,?,?)""",
        (
            (
                attempt_id,
                notebook_id,
                pdf.source_id,
                pdf.source_version_id,
                ordinal,
                pdf.import_id,
                pdf.extraction_version_id,
                pdf.review_generation,
                pdf.manifest_id,
                json.dumps(pdf.index_version_ids),
            )
            for ordinal, pdf in enumerate(selected)
        ),
    )
