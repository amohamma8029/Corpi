"""Store checked results and their evidence on the question's transaction."""

import json
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass

from core.persistence.errors import ConflictingWriteError
from core.persistence.models import decode_json, new_id, validate_id
from core.questions.citations import SavedPassageRef, lookup_saved_pdf_passage
from core.questions.selection import ReadyQuestionPdf


@dataclass(frozen=True, slots=True)
class CheckedAnswer:
    """Internal result of answer checking; never constructed from an HTTP request."""

    attempt_id: str
    schema_version: int
    rendering_version: int
    payload_json: str
    retrieval_settings_json: str
    citations: tuple[SavedPassageRef, ...]


@dataclass(frozen=True, slots=True)
class SavedAnswer:
    id: str
    message_id: str
    checked: CheckedAnswer


@dataclass(frozen=True, slots=True)
class Note:
    id: str
    answer_id: str
    created_at: str


@dataclass(frozen=True, slots=True)
class OpenNote:
    note: Note
    answer: SavedAnswer


def record_check_inputs(
    connection: sqlite3.Connection,
    attempt: sqlite3.Row,
    selection: Sequence[ReadyQuestionPdf],
    passages: Sequence[SavedPassageRef],
    history_answer_ids: Sequence[str],
) -> None:
    """Record direct input and dependencies of the saved answers actually reused."""
    attempt_id = attempt["id"]
    selected_extractions = {
        (pdf.source_id, pdf.source_version_id): pdf.extraction_version_id for pdf in selection
    }
    direct: dict[tuple[str, str, str], list[tuple[int, int] | None]] = {}
    for reference in passages:
        version = (reference.source_id, reference.source_version_id)
        if version not in selected_extractions:
            raise ConflictingWriteError(
                "A checking input is outside the question's saved selection."
            )
        passage = lookup_saved_pdf_passage(connection, attempt["notebook_id"], reference)
        if passage.extraction_version_id != selected_extractions[version]:
            raise ConflictingWriteError(
                "A checking input is outside the question's saved extraction."
            )
        ranges = direct.setdefault((*version, reference.passage_id), [])
        if reference.text_range not in ranges:
            ranges.append(reference.text_range)

    versions = {(source_id, version_id) for source_id, version_id, _ in direct}
    for answer_id in dict.fromkeys(history_answer_ids):
        validate_id(answer_id)
        answer = connection.execute(
            """SELECT a.attempt_id FROM qa_visible_answers a
               JOIN qa_messages m ON m.id=a.message_id
               WHERE a.id=? AND a.conversation_id=? AND m.ordinal<=?""",
            (answer_id, attempt["conversation_id"], attempt["history_through_ordinal"]),
        ).fetchone()
        if answer is None:
            raise ConflictingWriteError(
                "A reused answer is outside the question's visible history."
            )
        versions.update(
            (row["source_id"], row["source_version_id"])
            for row in connection.execute(
                "SELECT source_id,source_version_id FROM qa_used_versions WHERE attempt_id=?",
                (answer["attempt_id"],),
            )
        )

    connection.executemany(
        """INSERT INTO qa_used_versions(attempt_id,source_id,source_version_id) VALUES(?,?,?)""",
        ((attempt_id, source_id, version_id) for source_id, version_id in versions),
    )
    connection.executemany(
        """INSERT INTO qa_checked_passages(
               attempt_id,source_id,source_version_id,passage_id,ranges_json
           ) VALUES(?,?,?,?,?)""",
        ((attempt_id, *reference, json.dumps(ranges)) for reference, ranges in direct.items()),
    )


def has_unavailable_used_version(connection: sqlite3.Connection, attempt_id: str) -> bool:
    return (
        connection.execute(
            "SELECT 1 FROM qa_unavailable_used_versions WHERE attempt_id=? LIMIT 1",
            (attempt_id,),
        ).fetchone()
        is not None
    )


def save_checked_answer(
    connection: sqlite3.Connection, attempt: sqlite3.Row, answer: CheckedAnswer, now: str
) -> SavedAnswer:
    """Write only after the caller wins the attempt's guarded completion."""
    if not isinstance(decode_json(answer.payload_json), dict) or not isinstance(
        decode_json(answer.retrieval_settings_json), dict
    ):
        raise ValueError("Checked answer and retrieval settings must be JSON objects.")
    available = {
        (row["source_id"], row["source_version_id"], row["passage_id"]): json.loads(
            row["ranges_json"]
        )
        for row in connection.execute(
            """SELECT source_id,source_version_id,passage_id,ranges_json FROM qa_checked_passages
               WHERE attempt_id=?""",
            (answer.attempt_id,),
        )
    }
    for reference in answer.citations:
        ranges = available.get(
            (reference.source_id, reference.source_version_id, reference.passage_id), ()
        )
        cited = reference.text_range
        if not any(
            sent is None or (cited is not None and sent[0] <= cited[0] and cited[1] <= sent[1])
            for sent in ranges
        ):
            raise ConflictingWriteError("A final citation was not supplied for this question.")
        lookup_saved_pdf_passage(connection, attempt["notebook_id"], reference)

    conversation_id = attempt["conversation_id"]
    ordinal = connection.execute(
        """UPDATE qa_conversations SET last_message_ordinal=last_message_ordinal+1,updated_at=?
           WHERE id=? RETURNING last_message_ordinal""",
        (now, conversation_id),
    ).fetchone()[0]
    message_id, answer_id = new_id(), new_id()
    connection.execute(
        """INSERT INTO qa_messages(id,conversation_id,ordinal,role,created_at)
           VALUES(?,?,?,'assistant',?)""",
        (message_id, conversation_id, ordinal, now),
    )
    connection.execute(
        """INSERT INTO qa_answers(id,attempt_id,conversation_id,message_id,schema_version,
                                  rendering_version,payload_json,retrieval_settings_json)
           VALUES(?,?,?,?,?,?,?,?)""",
        (
            answer_id,
            answer.attempt_id,
            conversation_id,
            message_id,
            answer.schema_version,
            answer.rendering_version,
            answer.payload_json,
            answer.retrieval_settings_json,
        ),
    )
    connection.executemany(
        """INSERT INTO qa_answer_citations(answer_id,attempt_id,ordinal,source_id,
                                         source_version_id,passage_id,start_offset,end_offset)
           VALUES(?,?,?,?,?,?,?,?)""",
        (
            (
                answer_id,
                answer.attempt_id,
                ordinal,
                reference.source_id,
                reference.source_version_id,
                reference.passage_id,
                *(reference.text_range or (None, None)),
            )
            for ordinal, reference in enumerate(answer.citations)
        ),
    )
    return SavedAnswer(answer_id, message_id, answer)


def read_checked_answer(connection: sqlite3.Connection, answer: sqlite3.Row) -> SavedAnswer:
    citations = connection.execute(
        """SELECT source_id,source_version_id,passage_id,start_offset,end_offset
           FROM qa_answer_citations WHERE answer_id=? ORDER BY ordinal""",
        (answer["id"],),
    )
    return SavedAnswer(
        answer["id"],
        answer["message_id"],
        CheckedAnswer(
            answer["attempt_id"],
            answer["schema_version"],
            answer["rendering_version"],
            answer["payload_json"],
            answer["retrieval_settings_json"],
            tuple(
                SavedPassageRef(
                    row["source_id"],
                    row["source_version_id"],
                    row["passage_id"],
                    (row["start_offset"], row["end_offset"])
                    if row["start_offset"] is not None
                    else None,
                )
                for row in citations
            ),
        ),
    )
