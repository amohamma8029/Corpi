"""Immutable follow-up context and the provenance needed to remove it."""

import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass

from core.persistence.errors import ConflictingWriteError
from core.persistence.models import decode_json, new_id, utc_timestamp, validate_id


@dataclass(frozen=True, slots=True)
class FollowUpContext:
    id: str
    through_ordinal: int
    schema_version: int
    payload_json: str


@dataclass(frozen=True, slots=True)
class HistoryMessage:
    id: str
    ordinal: int
    role: str
    user_text: str | None
    created_at: str
    answer_id: str | None


def history_messages(
    connection: sqlite3.Connection, conversation_id: str, through_ordinal: int
) -> tuple[HistoryMessage, ...]:
    return tuple(
        HistoryMessage(*row)
        for row in connection.execute(
            """SELECT id,ordinal,role,user_text,created_at,answer_id FROM qa_visible_messages
               WHERE conversation_id=? AND ordinal<=? ORDER BY ordinal""",
            (conversation_id, through_ordinal),
        )
    )


def load_context(
    connection: sqlite3.Connection, conversation_id: str, context_id: str
) -> FollowUpContext | None:
    row = connection.execute(
        """SELECT id,through_ordinal,schema_version,payload_json
           FROM qa_visible_follow_up_contexts WHERE conversation_id=? AND id=?""",
        (conversation_id, context_id),
    ).fetchone()
    return None if row is None else FollowUpContext(*row)


def latest_context_id(
    connection: sqlite3.Connection, conversation_id: str, through_ordinal: int
) -> str | None:
    row = connection.execute(
        """SELECT id FROM qa_visible_follow_up_contexts
           WHERE conversation_id=? AND through_ordinal<=?
           ORDER BY through_ordinal DESC,revision DESC LIMIT 1""",
        (conversation_id, through_ordinal),
    ).fetchone()
    return None if row is None else row["id"]


def history_answer_versions(
    connection: sqlite3.Connection,
    conversation_id: str,
    through_ordinal: int,
    answer_ids: Sequence[str],
) -> set[tuple[str, str]]:
    versions: set[tuple[str, str]] = set()
    for answer_id in dict.fromkeys(answer_ids):
        validate_id(answer_id)
        answer = connection.execute(
            """SELECT a.attempt_id FROM qa_visible_answers a
               JOIN qa_messages m ON m.id=a.message_id
               WHERE a.id=? AND a.conversation_id=? AND m.ordinal<=?""",
            (answer_id, conversation_id, through_ordinal),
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
    return versions


def context_versions(
    connection: sqlite3.Connection, attempt: sqlite3.Row, context_id: str
) -> set[tuple[str, str]]:
    if (
        context_id != attempt["history_context_id"]
        or load_context(connection, attempt["conversation_id"], context_id) is None
    ):
        raise ConflictingWriteError("The saved follow-up context is no longer available.")
    return {
        (row["source_id"], row["source_version_id"])
        for row in connection.execute(
            """SELECT source_id,source_version_id FROM qa_follow_up_versions WHERE context_id=?""",
            (context_id,),
        )
    }


def save_follow_up_context(
    connection: sqlite3.Connection,
    attempt: sqlite3.Row,
    *,
    through_ordinal: int,
    schema_version: int,
    payload_json: str,
    history_answer_ids: Sequence[str],
    reused_context_id: str | None,
) -> FollowUpContext:
    if not 0 <= through_ordinal <= attempt["history_through_ordinal"]:
        raise ConflictingWriteError("Follow-up context cannot include later conversation messages.")
    if schema_version < 1 or not isinstance(decode_json(payload_json), dict):
        raise ValueError("Follow-up context requires a versioned JSON object.")
    conversation_id = attempt["conversation_id"]
    versions = history_answer_versions(
        connection, conversation_id, through_ordinal, history_answer_ids
    )
    if reused_context_id is not None:
        previous = load_context(connection, conversation_id, reused_context_id)
        if previous is None or previous.through_ordinal > through_ordinal:
            raise ConflictingWriteError("Reused follow-up context is outside the history boundary.")
        versions.update(context_versions(connection, attempt, reused_context_id))
    context_id = new_id()
    connection.execute(
        """INSERT INTO qa_follow_up_contexts(
               id,conversation_id,through_ordinal,schema_version,payload_json,created_at
           ) VALUES(?,?,?,?,?,?)""",
        (
            context_id,
            conversation_id,
            through_ordinal,
            schema_version,
            payload_json,
            utc_timestamp(),
        ),
    )
    connection.executemany(
        """INSERT INTO qa_follow_up_versions(context_id,source_id,source_version_id)
           VALUES(?,?,?)""",
        ((context_id, source, version) for source, version in versions),
    )
    return FollowUpContext(context_id, through_ordinal, schema_version, payload_json)
