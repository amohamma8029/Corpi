"""Question-specific guards for the existing PDF history cleanup."""

import sqlite3

from core.persistence.errors import ConflictingWriteError


def require_pdf_not_used_by_saved_work(connection: sqlite3.Connection, import_id: str) -> None:
    # Until the question migration is installed, M1 databases have no saved answers.
    installed = connection.execute(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='qa_answers'"
    ).fetchone()
    if installed is None:
        return
    used = connection.execute(
        """SELECT 1 FROM pdf_imports p JOIN qa_used_versions u
               ON u.source_id=p.source_id AND u.source_version_id=p.source_version_id
           JOIN qa_answers a ON a.attempt_id=u.attempt_id
           WHERE p.id=? LIMIT 1""",
        (import_id,),
    ).fetchone()
    if used is not None:
        raise ConflictingWriteError("This PDF version is still needed by a saved answer.")
