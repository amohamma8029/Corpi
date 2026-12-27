"""Queryable citation-check outcomes, including answers that never saved."""

import json
import sqlite3
from dataclasses import dataclass

from core.persistence.errors import ConflictingWriteError
from core.persistence.models import utc_timestamp, validate_id
from core.questions.citations import SavedPassageRef


@dataclass(frozen=True, slots=True)
class CitationCheckFailure:
    candidate_answer_id: str
    claim_id: str
    check_number: int
    reason_code: str
    citations: tuple[SavedPassageRef, ...]


def _reference_id(value: str, label: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 512 or not value.isprintable():
        raise ValueError(f"{label} must be a bounded printable identifier")
    return value


def save_citation_check_failure(
    connection: sqlite3.Connection, attempt_id: str, failure: CitationCheckFailure
) -> None:
    """Store identity and outcome only; attempted references need not have resolved."""
    validate_id(failure.candidate_answer_id)
    claim_id = _reference_id(failure.claim_id, "claim id")
    references_json = json.dumps(
        [
            {
                "source_id": _reference_id(citation.source_id, "source id"),
                "source_version_id": _reference_id(citation.source_version_id, "source version"),
                "passage_id": _reference_id(citation.passage_id, "passage id"),
            }
            for citation in failure.citations
        ],
        separators=(",", ":"),
    )
    identity = (attempt_id, failure.candidate_answer_id, claim_id, failure.check_number)
    stored = connection.execute(
        """INSERT INTO qa_citation_check_failures(
               attempt_id,candidate_answer_id,claim_id,check_number,reason_code,references_json,
               created_at
           ) VALUES(?,?,?,?,?,?,?)
           ON CONFLICT(attempt_id,candidate_answer_id,claim_id,check_number) DO NOTHING
           RETURNING check_number""",
        (*identity, failure.reason_code, references_json, utc_timestamp()),
    ).fetchone()
    if stored is None:
        previous = connection.execute(
            """SELECT reason_code,references_json FROM qa_citation_check_failures
               WHERE attempt_id=? AND candidate_answer_id=? AND claim_id=? AND check_number=?""",
            identity,
        ).fetchone()
        if tuple(previous) != (failure.reason_code, references_json):
            raise ConflictingWriteError("This citation check already has a different outcome.")
