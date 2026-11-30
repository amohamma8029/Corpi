"""Evaluate M2.3 question retrieval over one fixed PDF benchmark run.

The M1.6 benchmark (``benchmark_pdf_search.py``) imports, extracts, and indexes a
public fixture. This script copies that run's database to a disposable directory,
migrates the copy, and reports word-only, meaning-only, and fused retrieval against
the fixed questions plus explicit multi-answer and absent-evidence cases. It never
changes the saved benchmark database or index.

The input run must be inactive: SQLite and its WAL are copied as separate files, so
copying a database that is still receiving writes can produce an inconsistent
snapshot.
"""

from __future__ import annotations

import argparse
import asyncio
import atexit
import json
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

from benchmark_pdf_search import coverage, expected_spans

from core.persistence.database import Database, DatabaseConfig
from core.persistence.models import new_id, utc_timestamp
from core.persistence.store import PersistenceStore
from core.questions.conversations import ConversationStore
from core.questions.retrieval import QuestionRetrieval
from core.search.install import ModelSetupService
from core.search.profiles import profiles
from core.search.query import QueryService
from core.search.representation import EncodedQuery, search_text, settings_for
from core.search.storage import SearchStorage
from core.search.supervisor import EmbeddingSession

CASES = Path(__file__).resolve().parents[1] / "benchmarks" / "retrieval_cases.json"
QUESTIONS = Path(__file__).resolve().parents[1] / "benchmarks" / "search_questions.json"


def preview(text: str, limit: int = 240) -> str:
    compact = " ".join(text.split())
    return compact if len(compact) <= limit else compact[: limit - 1] + "…"


def page_numbers(hit, passages: dict[str, Any]) -> list[int]:
    pages = set()
    for mapping in hit.mappings:
        passage = passages.get(mapping.passage_id)
        if passage is not None and isinstance(passage.location, dict):
            page = passage.location.get("page")
            if isinstance(page, int):
                pages.add(page)
    return sorted(pages)


def summarize(hits, expected, report) -> dict:
    passages = {passage.id: passage for passage in report.passages}
    passage_hit, span_covered = coverage(hits[:10], expected, report)
    return {
        "passage_hit": passage_hit,
        "span_covered": span_covered,
        "top_chunk_ids": [hit.chunk_id for hit in hits[:10]],
        "top_passages": [
            {
                "chunk_id": hit.chunk_id,
                "pages": page_numbers(hit, passages),
                "text": preview(hit.text),
            }
            for hit in hits[:3]
        ],
    }


def summarize_candidates(candidates, expected, report) -> dict:
    passages = {passage.id: passage for passage in report.passages}
    passage_hit, span_covered = coverage(candidates, expected, report)
    first_covered = None
    for rank in range(1, len(candidates) + 1):
        if coverage(candidates[:rank], expected, report)[1]:
            first_covered = rank
            break
    return {
        "passage_hit": passage_hit,
        "span_covered": span_covered,
        "first_covered_rank": first_covered,
        "candidate_count": len(candidates),
        "top_candidates": [
            {
                "chunk_id": candidate.chunk_id,
                "pages": page_numbers(candidate, passages),
                "keyword_rank": candidate.keyword_rank,
                "meaning_rank": candidate.meaning_rank,
                "score": candidate.score,
                "text": preview(candidate.text),
            }
            for candidate in candidates[:3]
        ],
    }


def negative_hits(hits, markers: list[str]) -> list[str]:
    folded = [(hit, hit.text.casefold()) for hit in hits[:10]]
    return [marker for marker in markers if any(marker.casefold() in text for _, text in folded)]


def single_notebook(store: PersistenceStore) -> str:
    with store.database.connect() as connection:
        return connection.execute("SELECT id FROM notebooks LIMIT 1").fetchone()[0]


def install_marker(store: PersistenceStore, profile_id: str) -> None:
    """Record the benchmark's verified local model files as an app installation."""
    profile = profiles()[profile_id]
    ModelSetupService(store).state(profile_id)
    with store._transaction() as connection:
        connection.execute(
            "UPDATE model_installations SET state='installed',updated_at=? WHERE manifest_id=?",
            (utc_timestamp(), profile.identity),
        )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--run-directory",
        type=Path,
        required=True,
        help="Completed M1.6 run directory; it must be inactive while copied.",
    )
    parser.add_argument("--models-directory", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    result = json.loads((args.run_directory / "result.json").read_text("utf-8"))
    profile_id = result["profile"]
    profile = profiles()[profile_id]
    # Evaluation creates conversations and attempts. Keep that write traffic off
    # the saved M1.6 run and migrate old runs on the disposable copy.
    work = tempfile.TemporaryDirectory(prefix="corpi-retrieval-")
    atexit.register(work.cleanup)
    work_directory = Path(work.name)
    for database_file in args.run_directory.glob("corpi.sqlite3*"):
        shutil.copy2(database_file, work_directory / database_file.name)
    if not (work_directory / "corpi.sqlite3").is_file():
        raise SystemExit("benchmark run has no corpi.sqlite3")
    database = Database(DatabaseConfig(work_directory))
    database.initialize()
    store = PersistenceStore(database)
    definitions = json.loads(QUESTIONS.read_text("utf-8"))
    extra = json.loads(CASES.read_text("utf-8"))
    source = result["pdf"]
    notebook_id = single_notebook(store)
    with store.database.connect() as connection:
        source_id = connection.execute(
            "SELECT id FROM sources WHERE notebook_id=? LIMIT 1", (notebook_id,)
        ).fetchone()[0]
    readiness = store.load_readiness(source_id)
    report = store.load_extraction_report_for_source(source_id)
    assert readiness is not None and report is not None
    install_marker(store, profile_id)

    questions = ConversationStore(store)
    ready = questions.ready_question_pdfs(notebook_id)
    assert [item.source_id for item in ready] == [source_id]
    conversation = questions.create_conversation(notebook_id, "Retrieval evaluation")
    conversation = questions.update_picker(
        notebook_id,
        conversation.id,
        expected_revision=conversation.picker_revision,
        source_ids=[source_id],
    )
    owner = f"retrieval-benchmark-{new_id()}"
    attempt = questions.submit_question(
        notebook_id,
        conversation.id,
        submission_id=new_id(),
        owner_instance_id=owner,
        text="Which passages answer the evaluation question?",
        picker_revision=conversation.picker_revision,
        selected=ready,
    ).attempt
    assert questions.begin_attempt(
        notebook_id, conversation.id, attempt.id, owner_instance_id=owner
    )
    _, selection = questions.load_retrieval_selection(
        notebook_id,
        conversation.id,
        attempt.id,
        owner_instance_id=owner,
    )
    index_ids = tuple(index for pdf in selection for index in pdf.index_version_ids)
    queries = QueryService(store, args.models_directory)
    retrieval = QuestionRetrieval(questions, queries)
    storage = SearchStorage(store)

    base_questions = [item for item in definitions["questions"] if item["source"] == source]
    expected_by_id = expected_spans(report, base_questions)
    multi = [item for item in extra["multi_answer"] if item["source"] == source]
    expected_by_id.update(expected_spans(report, multi))
    absent = [item for item in extra["absent"] if item["source"] == source]

    cases = []
    with EmbeddingSession(args.models_directory / profile.identity, profile) as session:
        for question in base_questions:
            language = definitions["pdfs"][source].get("language", "english")
            variants = [(question["id"], language, "same_language", question["query"])]
            if "french" in question:
                variants.extend(
                    [
                        (f"{question['id']}-fr", "french", "cross_language", question["french"]),
                        (f"{question['id']}-ar", "arabic", "cross_language", question["arabic"]),
                    ]
                )
            for case_id, case_language, group, query in variants:
                cases.append(
                    run_case(
                        case_id,
                        case_language,
                        group,
                        query,
                        expected_by_id[question["id"]],
                        report,
                        retrieval,
                        storage,
                        session,
                        notebook_id,
                        conversation.id,
                        attempt.id,
                        owner,
                        index_ids,
                        profile.identity,
                    )
                )
        for question in multi:
            cases.append(
                run_case(
                    question["id"],
                    question["language"],
                    "multi_answer",
                    question["query"],
                    expected_by_id[question["id"]],
                    report,
                    retrieval,
                    storage,
                    session,
                    notebook_id,
                    conversation.id,
                    attempt.id,
                    owner,
                    index_ids,
                    profile.identity,
                )
            )
        for question in absent:
            cases.append(
                run_absent(
                    question,
                    retrieval,
                    storage,
                    session,
                    report,
                    notebook_id,
                    conversation.id,
                    attempt.id,
                    owner,
                    index_ids,
                    profile.identity,
                )
            )

    scored = [entry for entry in cases if entry["group"] != "absent"]
    output = {
        "pdf": source,
        "profile": profile_id,
        "manifest": profile.identity,
        "source_id": source_id,
        "source_version_id": readiness.source_version_id,
        "index_version_ids": list(readiness.index_version_ids),
        "retrieval_settings": cases[0]["settings"] if cases else None,
        "cases": cases,
        "summary": {
            method: {
                "span_hits": sum(entry[method]["span_covered"] for entry in scored),
                "cases": len(scored),
                "passage_hits": sum(entry[method]["passage_hit"] for entry in scored),
            }
            for method in ("word", "meaning", "hybrid")
        },
        "multi_answer": {
            "span_hits": sum(
                entry["hybrid"]["span_covered"]
                for entry in cases
                if entry["group"] == "multi_answer"
            ),
            "cases": sum(entry["group"] == "multi_answer" for entry in cases),
        },
        "absent": {
            "cases": sum(entry["group"] == "absent" for entry in cases),
            "negative_marker_hits": sum(
                bool(entry["hybrid"]["negative_markers_found"])
                for entry in cases
                if entry["group"] == "absent"
            ),
        },
    }
    destination = args.output or args.run_directory / "retrieval-result.json"
    destination.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n", "utf-8")
    print(
        json.dumps(
            {
                "pdf": source,
                "cases": len(cases),
                "summary": output["summary"],
                "multi_answer": output["multi_answer"],
                "absent": output["absent"],
                "output": str(destination),
            },
            indent=2,
        )
    )


def rank_query(
    query,
    retrieval,
    storage,
    session,
    notebook_id,
    conversation_id,
    attempt_id,
    owner,
    index_ids,
    manifest_id,
):
    began = time.monotonic()
    fused = asyncio.run(
        retrieval.retrieve(
            notebook_id,
            conversation_id,
            attempt_id,
            owner_instance_id=owner,
            query=query,
        )
    )
    hybrid_seconds = time.monotonic() - began
    if len(fused.settings.representations) != 1:
        raise ValueError("benchmark run mixes saved representations")
    representation = fused.settings.representations[0].representation
    began = time.monotonic()
    word = storage.search_frozen_question(
        notebook_id,
        attempt_id,
        owner,
        index_ids,
        query=query,
        representation=representation,
    )
    word_seconds = time.monotonic() - began
    began = time.monotonic()
    vector = session.embed([search_text(query, representation)], query=True)[0]
    encoded = EncodedQuery(
        vector,
        manifest_id,
        representation,
        settings_for(representation).get("search_rule_sha256"),
    )
    meaning = storage.search_frozen_question(
        notebook_id,
        attempt_id,
        owner,
        index_ids,
        query=encoded,
        representation=representation,
    )
    meaning_seconds = time.monotonic() - began
    return (
        fused,
        word,
        meaning,
        {
            "word": word_seconds,
            "meaning": meaning_seconds,
            "hybrid": hybrid_seconds,
        },
    )


def run_case(
    case_id,
    language,
    group,
    query,
    expected,
    report,
    retrieval,
    storage,
    session,
    notebook_id,
    conversation_id,
    attempt_id,
    owner,
    index_ids,
    manifest_id,
):
    fused, word, meaning, latencies = rank_query(
        query,
        retrieval,
        storage,
        session,
        notebook_id,
        conversation_id,
        attempt_id,
        owner,
        index_ids,
        manifest_id,
    )
    return {
        "id": case_id,
        "language": language,
        "group": group,
        "query": query,
        "settings": fused.settings.payload(),
        "latency_seconds": latencies,
        "word": summarize(word, expected, report),
        "meaning": summarize(meaning, expected, report),
        "hybrid": summarize_candidates(fused.candidates, expected, report),
    }


def run_absent(
    question,
    retrieval,
    storage,
    session,
    report,
    notebook_id,
    conversation_id,
    attempt_id,
    owner,
    index_ids,
    manifest_id,
):
    fused, word, meaning, latencies = rank_query(
        question["query"],
        retrieval,
        storage,
        session,
        notebook_id,
        conversation_id,
        attempt_id,
        owner,
        index_ids,
        manifest_id,
    )
    passages = {passage.id: passage for passage in report.passages}
    return {
        "id": question["id"],
        "language": question["language"],
        "group": "absent",
        "query": question["query"],
        "settings": fused.settings.payload(),
        "latency_seconds": latencies,
        "word": {
            "negative_markers_found": negative_hits(word, question["must_not_contain"]),
            "top_passages": [
                {
                    "chunk_id": hit.chunk_id,
                    "pages": page_numbers(hit, passages),
                    "text": preview(hit.text),
                }
                for hit in word[:3]
            ],
        },
        "meaning": {
            "negative_markers_found": negative_hits(meaning, question["must_not_contain"]),
            "top_passages": [
                {
                    "chunk_id": hit.chunk_id,
                    "pages": page_numbers(hit, passages),
                    "text": preview(hit.text),
                }
                for hit in meaning[:3]
            ],
        },
        "hybrid": {
            "negative_markers_found": negative_hits(fused.candidates, question["must_not_contain"]),
            "top_passages": [
                {
                    "chunk_id": candidate.chunk_id,
                    "pages": page_numbers(candidate, passages),
                    "text": preview(candidate.text),
                }
                for candidate in fused.candidates[:3]
            ],
        },
    }


if __name__ == "__main__":
    main()
