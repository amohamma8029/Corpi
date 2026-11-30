"""Resolve the exact ready PDFs a question may record at submission."""

import json
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from core.search.representation import selected as selected_search_representation

SelectionFailure = Literal[
    "no_sources_selected",
    "no_ready_sources",
    "duplicate_source",
    "selected_source_unavailable",
    "selected_version_changed",
]


class QuestionSelectionError(ValueError):
    def __init__(self, code: SelectionFailure, source_id: str | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.source_id = source_id


@dataclass(frozen=True, slots=True)
class SelectedPdf:
    source_id: str
    source_version_id: str


@dataclass(frozen=True, slots=True)
class ReadyQuestionPdf:
    source_id: str
    source_version_id: str
    import_id: str
    extraction_version_id: str
    review_generation: int | None
    manifest_id: str
    index_version_ids: tuple[str, ...]


# Match M1 search eligibility, with the additional requirement that the ready
# version is the current PDF. The readiness publication records whether it can
# be searched; retrying processing can change pdf.state without replacing that
# publication. Pending imports and model choices must not change the selection.
_READY_PDFS = """
    SELECT s.id AS source_id, ready.source_version_id, pdf.id AS import_id,
           i.extraction_version_id, r.generation AS review_generation,
           g.manifest_id, i.id AS index_version_id, g.settings_json
    FROM sources s
    JOIN source_pdf_state p ON p.source_id=s.id
    JOIN pdf_imports pdf ON pdf.id=p.current_import_id AND pdf.source_id=s.id
    JOIN source_readiness ready ON ready.source_id=s.id
        AND ready.source_version_id=pdf.source_version_id
    JOIN source_readiness_indexes ri ON ri.source_id=s.id
    JOIN index_versions i ON i.id=ri.index_version_id
        AND i.source_version_id=ready.source_version_id
    JOIN search_generations g ON g.index_version_id=i.id
    JOIN notebook_profiles n ON n.notebook_id=s.notebook_id AND n.active_manifest_id=g.manifest_id
    JOIN extraction_outcomes o ON o.extraction_version_id=i.extraction_version_id
    LEFT JOIN extraction_reviews r ON r.extraction_version_id=i.extraction_version_id
    WHERE s.notebook_id=?
      AND (o.outcome='complete' OR (o.outcome='partial' AND r.state='confirmed'))
      AND i.extraction_version_id=(SELECT e.id FROM extraction_versions e
          WHERE e.source_version_id=i.source_version_id
          ORDER BY e.created_at DESC,e.rowid DESC LIMIT 1)
      AND NOT EXISTS(SELECT 1 FROM source_trash t WHERE t.source_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM pdf_import_trash t WHERE t.import_id=pdf.id)
      AND NOT EXISTS(SELECT 1 FROM job_status j WHERE j.job_id=ready.published_by_job_id
          AND (j.status IN ('failed','cancelled') OR j.superseded_by_job_id IS NOT NULL))
"""


def _supports_saved_search_settings(settings_json: str) -> bool:
    try:
        settings = json.loads(settings_json)
        if not isinstance(settings, dict):
            return False
        selected_search_representation(settings)
    except ValueError:
        return False
    return True


def saved_question_selection_is_current(
    connection: sqlite3.Connection,
    notebook_id: str,
    selection: Sequence[ReadyQuestionPdf],
) -> bool:
    """Check the saved source/import/review and published readiness without the active model.

    A retry can move the current PDF to pending or failed while its published
    readiness and index remain valid, so the current PDF state is deliberately
    not part of this check.
    """
    for pdf in selection:
        row = connection.execute(
            """SELECT 1 FROM sources s
               JOIN source_pdf_state state
                 ON state.source_id=s.id AND state.current_import_id=?
               JOIN pdf_imports pdf
                 ON pdf.id=state.current_import_id AND pdf.source_id=s.id
               JOIN source_readiness ready
                 ON ready.source_id=s.id AND ready.source_version_id=pdf.source_version_id
               JOIN extraction_outcomes o ON o.extraction_version_id=?
               LEFT JOIN extraction_reviews r ON r.extraction_version_id=?
               WHERE s.id=? AND s.notebook_id=? AND pdf.source_version_id=?
                 AND (o.outcome='complete' OR (o.outcome='partial' AND r.state='confirmed'))
                 AND ((? IS NULL AND r.generation IS NULL) OR r.generation=?)
                 AND ?=(SELECT e.id FROM extraction_versions e
                        WHERE e.source_version_id=pdf.source_version_id
                        ORDER BY e.created_at DESC,e.rowid DESC LIMIT 1)
                 AND NOT EXISTS(SELECT 1 FROM source_trash t WHERE t.source_id=s.id)
                 AND NOT EXISTS(SELECT 1 FROM pdf_import_trash t WHERE t.import_id=pdf.id)
                 AND NOT EXISTS(SELECT 1 FROM job_status j
                    WHERE j.job_id=ready.published_by_job_id
                    AND (j.status IN ('failed','cancelled')
                         OR j.superseded_by_job_id IS NOT NULL))""",
            (
                pdf.import_id,
                pdf.extraction_version_id,
                pdf.extraction_version_id,
                pdf.source_id,
                notebook_id,
                pdf.source_version_id,
                pdf.review_generation,
                pdf.review_generation,
                pdf.extraction_version_id,
            ),
        ).fetchone()
        if row is None:
            return False
    return True


def saved_question_indexes_are_available(
    connection: sqlite3.Connection, selection: Sequence[ReadyQuestionPdf]
) -> bool:
    """Check retained generation metadata without substituting the active index."""
    for pdf in selection:
        generations = connection.execute(
            """SELECT g.settings_json FROM search_generations g
               JOIN index_versions i ON i.id=g.index_version_id
               WHERE i.id IN (SELECT value FROM json_each(?))
                 AND i.source_id=? AND i.source_version_id=? AND i.extraction_version_id=?
                 AND g.manifest_id=? AND i.embedding_revision=g.manifest_id
                 AND (SELECT count(*) FROM search_components c WHERE c.index_version_id=i.id)=2""",
            (
                json.dumps(pdf.index_version_ids),
                pdf.source_id,
                pdf.source_version_id,
                pdf.extraction_version_id,
                pdf.manifest_id,
            ),
        ).fetchall()
        if (
            not generations
            or len(generations) != len(pdf.index_version_ids)
            or any(not _supports_saved_search_settings(row["settings_json"]) for row in generations)
        ):
            return False
    return True


def saved_question_indexes_have_search_rows(
    connection: sqlite3.Connection, selection: Sequence[ReadyQuestionPdf]
) -> bool:
    """Check actual row presence on a read snapshot, without loading text or vectors."""
    return all(
        connection.execute(
            """SELECT 1 FROM search_generations g WHERE g.index_version_id=?
               AND (SELECT count(*) FROM search_rows r WHERE r.index_version_id=g.index_version_id)
                   =g.expected_chunks
               AND NOT EXISTS (
                   SELECT 1 FROM search_rows r WHERE r.index_version_id=g.index_version_id AND (
                       NOT EXISTS (SELECT 1 FROM search_words w WHERE w.rowid=r.row_id)
                       OR NOT EXISTS (SELECT 1 FROM search_vectors v WHERE v.rowid=r.row_id)
                   )
               )""",
            (index_id,),
        ).fetchone()
        is not None
        for pdf in selection
        for index_id in pdf.index_version_ids
    )


def resolve_question_selection(
    connection: sqlite3.Connection,
    notebook_id: str,
    selected: Sequence[SelectedPdf],
) -> tuple[ReadyQuestionPdf, ...]:
    """Resolve all selections or reject the question without substituting a PDF.

    Use the caller's Corpi database transaction so resolution and acceptance can
    commit together. The order matches the caller's selection, not query order.
    """
    source_ids: set[str] = set()
    for pdf in selected:
        if pdf.source_id in source_ids:
            raise QuestionSelectionError("duplicate_source", pdf.source_id)
        source_ids.add(pdf.source_id)

    by_source = _ready_matches(connection, notebook_id, source_ids) if source_ids else {}

    if not by_source:
        has_ready_pdf = connection.execute(
            f"SELECT EXISTS({_READY_PDFS})", (notebook_id,)
        ).fetchone()[0]
        if not has_ready_pdf:
            raise QuestionSelectionError("no_ready_sources")
        if not selected:
            raise QuestionSelectionError("no_sources_selected")

    result: list[ReadyQuestionPdf] = []
    for pdf in selected:
        matches = by_source.get(pdf.source_id)
        if not matches:
            raise QuestionSelectionError("selected_source_unavailable", pdf.source_id)
        current = matches[0]
        if current["source_version_id"] != pdf.source_version_id:
            raise QuestionSelectionError("selected_version_changed", pdf.source_id)
        # A publication can survive a runtime upgrade that makes its stored
        # representation unreadable. Use the same rule check as notebook search.
        if any(not _supports_saved_search_settings(row["settings_json"]) for row in matches):
            raise QuestionSelectionError("selected_source_unavailable", pdf.source_id)
        result.append(
            ReadyQuestionPdf(
                source_id=pdf.source_id,
                source_version_id=pdf.source_version_id,
                import_id=current["import_id"],
                extraction_version_id=current["extraction_version_id"],
                review_generation=current["review_generation"],
                manifest_id=current["manifest_id"],
                index_version_ids=tuple(row["index_version_id"] for row in matches),
            )
        )
    return tuple(result)


def list_ready_question_pdfs(
    connection: sqlite3.Connection, notebook_id: str
) -> tuple[SelectedPdf, ...]:
    """Expose current eligible PDF identities for the picker; submit rechecks them."""
    return tuple(
        SelectedPdf(source_id, matches[0]["source_version_id"])
        for source_id, matches in _ready_matches(connection, notebook_id).items()
        if all(_supports_saved_search_settings(row["settings_json"]) for row in matches)
    )


def _ready_matches(
    connection: sqlite3.Connection, notebook_id: str, source_ids: set[str] | None = None
) -> dict[str, list[sqlite3.Row]]:
    query = _READY_PDFS
    parameters = (notebook_id,)
    if source_ids is not None:
        query += " AND s.id IN (SELECT value FROM json_each(?))"
        parameters += (json.dumps(list(source_ids)),)
    matches: dict[str, list[sqlite3.Row]] = {}
    for row in connection.execute(query + " ORDER BY s.id,i.id", parameters):
        matches.setdefault(row["source_id"], []).append(row)
    return matches
