"""Exercise the server entry point with real search, answer checks and saved files."""

import json
from collections.abc import Callable, Coroutine
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
from threading import Event
from typing import Any

import anyio
import httpx
import pytest
import uvicorn
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pdf_fixtures import native_text_pdf
from test_import_expiry import TOKEN, VECTOR, publish_import
from test_question_answering import (
    candidate_json,
    claim_json,
    interaction_response,
    request_kind,
    support_json,
)
from test_replacement_safety import original as original
from test_replacement_safety import upload

from core.api import app, server
from core.persistence.database import Database, DatabaseConfig
from core.persistence.models import new_id
from core.persistence.store import PersistenceStore
from core.providers.credentials import InMemoryCredentialStore
from core.providers.gemini import GeminiClient
from core.providers.service import (
    DEFAULT_CHECKER_MODEL,
    DEFAULT_GENERATION_MODEL,
    ProviderService,
)
from core.questions.citations import SavedPassageRef
from core.questions.conversations import ConversationStore
from core.questions.selection import SelectedPdf
from core.search import install
from core.search.profiles import ModelProfile
from core.search.query import QueryService

FIXTURE_KEY = "synthetic-provider-key"
PRIVATE_RESPONSE = "synthetic-provider-payload-that-must-not-leak"


@pytest.fixture
def store(tmp_path: Path) -> PersistenceStore:
    database = Database(DatabaseConfig(tmp_path / "question-startup"))
    database.initialize()
    return PersistenceStore(database)


@pytest.fixture
def run_core(store: PersistenceStore, monkeypatch: pytest.MonkeyPatch):
    """Run production main and lifespan; replace only the socket and external I/O."""
    data_dir = store.database.config.data_dir
    embeddings: list[str] = []
    queries: list[QueryService] = []
    credentials = InMemoryCredentialStore()

    class Session:
        def __init__(self, path: Path, profile: ModelProfile, **_options: Any) -> None:
            assert path == data_dir / "models" / profile.identity
            assert profile.id == "minilm-en"
            self.profile = profile

        def __enter__(self):
            return self

        def __exit__(self, *_error: object) -> None:
            pass

        def embed(self, texts: list[str], *, query: bool, timeout: float) -> list[bytes]:
            assert query and timeout > 0
            embeddings.extend(texts)
            return [VECTOR for _ in texts]

    def query_service(*args):
        service = QueryService(*args, session_factory=Session)
        queries.append(service)
        return service

    def verify_model(_path: Path, profile: ModelProfile) -> None:
        if profile.id != "minilm-en":
            raise ValueError("model_not_installed")

    monkeypatch.setenv("CORPI_CORE_TOKEN", TOKEN)
    monkeypatch.setenv("CORPI_DATA_DIR", str(data_dir))
    monkeypatch.delenv(server.WATCH_STDIN_ENV, raising=False)
    monkeypatch.setattr(server, "pick_free_port", lambda: 12345)
    monkeypatch.setattr(server, "print_ready_when_listening", lambda *_: None)
    monkeypatch.setattr(server, "KeyringCredentialStore", lambda: credentials)
    monkeypatch.setattr(install, "verify_installation", verify_model)
    monkeypatch.setattr(server, "QueryService", query_service)
    monkeypatch.setattr(app, "QueryService", query_service)

    def run[Result](
        visit: Callable[[TestClient], Result],
        handler: Callable[[httpx.Request], httpx.Response]
        | Callable[[httpx.Request], Coroutine[None, None, httpx.Response]],
    ) -> Result:
        monkeypatch.setattr(
            server,
            "ProviderService",
            partial(
                ProviderService,
                client_factory=lambda key: GeminiClient(
                    key, transport=httpx.MockTransport(handler)
                ),
            ),
        )
        results: list[Result] = []

        def visit_app(uvicorn_server: uvicorn.Server) -> None:
            core_app = uvicorn_server.config.app
            assert isinstance(core_app, FastAPI)
            with TestClient(
                core_app,
                base_url="http://127.0.0.1",
                headers={"Authorization": f"Bearer {TOKEN}"},
            ) as client:
                results.append(visit(client))

        monkeypatch.setattr(uvicorn.Server, "run", visit_app)
        before = len(queries)
        server.main()
        assert len(queries) == before + 1, "Library and Chat must share one QueryService"
        return results[0]

    return run, embeddings


def provider_models() -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "models": [
                {
                    "name": f"models/{model}",
                    "supportedGenerationMethods": ["generateContent"],
                    "inputTokenLimit": 10_000,
                    "outputTokenLimit": 2048,
                }
                for model in (DEFAULT_GENERATION_MODEL, DEFAULT_CHECKER_MODEL)
            ]
        },
    )


def save_provider(client: TestClient, key: str | None = None) -> None:
    client.put(
        "/provider/settings",
        json={
            "generation_model": DEFAULT_GENERATION_MODEL,
            "checker_model": DEFAULT_CHECKER_MODEL,
            "free_tier_acknowledged": True,
            **({"api_key": key} if key is not None else {}),
        },
    ).raise_for_status()


def create_chat(client: TestClient, notebook: str, source_id: str) -> tuple[str, dict[str, Any]]:
    folder = f"/notebooks/{notebook}"
    conversation = (
        client.post(f"{folder}/conversations", json={"title": "Rainfall notes"})
        .raise_for_status()
        .json()
    )
    path = f"{folder}/conversations/{conversation['id']}"
    picker = (
        client.put(f"{path}/picker", json={"expected_revision": 0, "source_ids": [source_id]})
        .raise_for_status()
        .json()
    )
    sources = client.get(f"{folder}/questions/ready-pdfs").raise_for_status().json()
    selected = [source for source in sources if source["source_id"] == source_id]
    assert len(selected) == 1
    return path, {"picker_revision": picker["picker_revision"], "selected": selected}


def submit(client: TestClient, path: str, picker: dict[str, Any], text: str) -> dict[str, Any]:
    with client.stream(
        "POST",
        f"{path}/questions",
        json={**picker, "submission_id": new_id(), "text": text},
    ) as response:
        if response.is_error:
            response.read()
        response.raise_for_status()
        assert response.headers["content-type"] == "application/x-ndjson"
        lines = list(response.iter_lines())
    assert all(PRIVATE_RESPONSE not in line and FIXTURE_KEY not in line for line in lines)
    accepted, terminal = map(json.loads, lines)
    assert accepted["status"] == "accepted"
    assert accepted["id"] == terminal["id"]
    saved = client.get(f"{path}/questions/{terminal['id']}").raise_for_status().json()
    assert saved == terminal
    return terminal


def test_startup_answers_then_reopens_a_note_and_its_exact_pdf(store, original, run_core):
    notebook, ingest_client, old = original
    run, embeddings = run_core
    source_id = old.item.source_id
    passage = store.load_extraction_report(old.extraction).passages[0]
    reference = SavedPassageRef(source_id, old.item.source_version_id, passage.id)
    decoy_text = "Unselected rainfall records describe a storm in November."
    decoy_content = native_text_pdf(decoy_text)
    decoy = publish_import(store, upload(ingest_client, notebook, decoy_content), decoy_content)
    first_question = "What is the original rainfall evidence?"
    follow_up = "Does it name a month for that observation?"
    claim_text = "Keep the original rainfall evidence if a replacement fails."
    calls: list[tuple[str, str]] = []

    def provider(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models"):
            return provider_models()
        if request.url.path.endswith(":countTokens"):
            return httpx.Response(200, json={"totalTokens": 100})
        assert request.url.path.endswith("/interactions")
        body = json.loads(request.content)
        kind = request_kind(body["system_instruction"])
        packed = body["input"]
        calls.append((kind, packed))
        if kind == "support_check":
            assert passage.text.strip() in packed
            return interaction_response(support_json("fully_supported"))
        assert kind == "generation"
        assert decoy_text not in packed
        assert f"source_version {reference.source_version_id}" in packed
        assert passage.id in packed
        assert passage.text.strip() in packed
        if packed.startswith(f"Question:\n{first_question}"):
            return interaction_response(
                candidate_json("full", claim_json("claim-1", claim_text, reference))
            )
        assert packed.startswith(f"Question:\n{follow_up}")
        assert "Recent conversation:" in packed and first_question in packed
        assert f"2 (assistant): {claim_text}" in packed
        return interaction_response(candidate_json("no_answer"))

    def ask(client: TestClient):
        save_provider(client, FIXTURE_KEY)
        assert client.get("/provider/models").raise_for_status().json()["discovered"]
        library = (
            client.post(
                f"/notebooks/{notebook}/search", json={"query": "rainfall", "mode": "meaning"}
            )
            .raise_for_status()
            .json()
        )
        assert {result["source_id"] for result in library["results"]} == {
            source_id,
            decoy.item.source_id,
        }
        path, picker = create_chat(client, notebook, source_id)
        first = submit(client, path, picker, first_question)
        assert first["status"] == "completed" and first["checking_started"], (first, calls)
        still_complete = (
            client.post(f"{path}/questions/{first['id']}/stop").raise_for_status().json()
        )
        assert still_complete == first
        history = client.get(path).raise_for_status().json()["messages"]
        assert [item["role"] for item in history] == ["user", "assistant"]
        answer_path = f"{path}/answers/{history[1]['answer_id']}"
        answer = client.get(answer_path).raise_for_status().json()
        assert answer["message_id"] == history[1]["id"]
        checked = answer["checked"]
        assert checked["schema_version"] == checked["rendering_version"] == 1
        payload = json.loads(checked["payload_json"])
        assert payload["answer_coverage"] == "full"
        assert payload["claims"][0]["support"] == "fully_supported"
        assert checked["citations"] == [
            {
                "source_id": source_id,
                "source_version_id": old.item.source_version_id,
                "passage_id": passage.id,
                "text_range": None,
            }
        ]
        retrieval = json.loads(checked["retrieval_settings_json"])
        assert retrieval["index_version_ids"] == [old.index]
        note = client.post(f"{answer_path}/note").raise_for_status().json()

        second = submit(client, path, picker, follow_up)
        assert second["status"] == "completed", (second, calls)
        messages = client.get(path).raise_for_status().json()["messages"]
        second_answer = (
            client.get(f"{path}/answers/{messages[-1]['answer_id']}").raise_for_status().json()
        )
        second_payload = json.loads(second_answer["checked"]["payload_json"])
        assert second_payload["answer_coverage"] == "no_answer"
        assert second_payload["claims"] == []
        usage = client.get("/provider/usage").raise_for_status().json()
        assert {(row["parent_request_id"], row["call_type"], row["outcome"]) for row in usage} == {
            (first["id"], "generation", "completed"),
            (first["id"], "support_check", "completed"),
            (second["id"], "generation", "completed"),
        }
        return path, note, answer, picker["picker_revision"]

    path, note, answer, picker_revision = run(ask, provider)
    assert embeddings == ["rainfall", first_question, follow_up]
    assert [kind for kind, _ in calls] == ["generation", "support_check", "generation"]
    replacement = native_text_pdf("New rainfall notes cite a different, later observation.")
    new = publish_import(
        store, upload(ingest_client, notebook, replacement, source_id), replacement
    )
    conversation_id = path.rsplit("/", 1)[1]
    abandoned = (
        ConversationStore(store)
        .submit_question(
            notebook,
            conversation_id,
            submission_id=new_id(),
            owner_instance_id="old-core-instance",
            text="This request must not be replayed.",
            picker_revision=picker_revision,
            selected=(SelectedPdf(source_id, new.item.source_version_id),),
        )
        .attempt
    )

    def reopen(client: TestClient) -> None:
        recovered = client.get(f"{path}/questions/{abandoned.id}").raise_for_status().json()
        assert (recovered["status"], recovered["reason_code"]) == ("interrupted", "core_restarted")
        ready = client.get(f"/notebooks/{notebook}/questions/ready-pdfs").raise_for_status().json()
        ready_versions = {pdf["source_id"]: pdf["source_version_id"] for pdf in ready}
        assert ready_versions[source_id] == new.item.source_version_id
        reopened = client.get(f"/notebooks/{notebook}/notes/{note['id']}").raise_for_status().json()
        assert reopened == {"note": note, "answer": answer, "conversation_id": conversation_id}
        citation_path = f"{path}/answers/{reopened['answer']['id']}/citations/0"
        citation = client.get(citation_path).raise_for_status().json()
        assert citation["import_id"] == old.item.id
        assert citation["quote"].strip() == passage.text.strip()
        pdf = client.get(f"{citation_path}/pdf").raise_for_status()
        assert pdf.headers["content-type"] == "application/pdf"
        assert pdf.content == old.content and pdf.content != replacement

    def unexpected_provider(request: httpx.Request) -> httpx.Response:
        pytest.fail(f"Restart unexpectedly contacted the provider: {request.url.path}")

    run(reopen, unexpected_provider)


def test_startup_stream_preserves_safe_failure_reasons(original, run_core, caplog):
    notebook, _, old = original
    run, _ = run_core
    mode = "unconfigured"

    def provider(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models"):
            return provider_models()
        if request.url.path.endswith(":countTokens"):
            if mode == "preflight_limit":
                return httpx.Response(
                    429,
                    json={"error": {"message": f"rate limit: {PRIVATE_RESPONSE}"}},
                )
            if mode == "budget":
                return httpx.Response(200, json={"totalTokens": 20_000})
            assert mode in {"generation_limit", "invalid_response"}
            return httpx.Response(200, json={"totalTokens": 100})
        assert request.url.path.endswith("/interactions")
        if mode == "generation_limit":
            return httpx.Response(
                429,
                json={"error": {"message": f"daily quota exhausted: {PRIVATE_RESPONSE}"}},
            )
        assert mode == "invalid_response"
        body = json.loads(request.content)
        assert request_kind(body["system_instruction"]) == "generation"
        return httpx.Response(200, content=PRIVATE_RESPONSE)

    def check(client: TestClient) -> None:
        nonlocal mode
        path, picker = create_chat(client, notebook, old.item.source_id)

        def expect_failure(reason: str, *, generation_started: bool = False) -> None:
            terminal = submit(client, path, picker, "What does the rainfall evidence say?")
            assert (terminal["status"], terminal["reason_code"]) == ("failed", reason)
            assert terminal["generation_started"] is generation_started
            assert terminal["retry_may_repeat_charge"] is generation_started
            messages = client.get(path).raise_for_status().json()["messages"]
            assert all(message["role"] == "user" for message in messages)
            assert messages[-1]["attempt_reason_code"] == reason

        expect_failure("free_tier_acknowledgement_required")
        save_provider(client)
        expect_failure("credential_missing")  # No catalog and no OS keyring access.
        save_provider(client, FIXTURE_KEY)
        expect_failure("model_limit_unknown")
        assert client.get("/provider/models").raise_for_status().json()["discovered"]
        mode = "preflight_limit"
        expect_failure("rate_limited")
        mode = "budget"
        expect_failure("budget_exceeded")
        mode = "generation_limit"
        expect_failure("quota_exhausted", generation_started=True)
        mode = "invalid_response"
        expect_failure("question_processing_failed", generation_started=True)

    run(check, provider)
    assert PRIVATE_RESPONSE not in caplog.text and FIXTURE_KEY not in caplog.text


def test_stop_cancels_the_startup_worker_during_generation(original, run_core):
    notebook, _, old = original
    run, _ = run_core
    sent = Event()
    cancelled = Event()

    async def provider(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models"):
            return provider_models()
        if request.url.path.endswith(":countTokens"):
            return httpx.Response(200, json={"totalTokens": 100})
        assert request.url.path.endswith("/interactions")
        assert not sent.is_set(), "Stop must not let another interaction start"
        sent.set()
        try:
            with anyio.fail_after(15):
                await anyio.sleep_forever()
        except anyio.get_cancelled_exc_class():
            cancelled.set()
            raise
        raise AssertionError("The in-flight call was not cancelled")

    def check(client: TestClient) -> None:
        save_provider(client, FIXTURE_KEY)
        assert client.get("/provider/models").raise_for_status().json()["discovered"]
        path, picker = create_chat(client, notebook, old.item.source_id)
        with ThreadPoolExecutor(max_workers=1) as executor:
            pending = executor.submit(submit, client, path, picker, "What does the PDF say?")
            assert sent.wait(10)
            question = client.get(path).raise_for_status().json()["messages"][0]
            stop = (
                client.post(f"{path}/questions/{question['attempt_id']}/stop")
                .raise_for_status()
                .json()
            )
            assert (stop["status"], stop["reason_code"]) == ("stopped", "user_stopped")
            assert pending.result(timeout=5) == stop
        assert cancelled.is_set()
        assert stop["generation_started"] and not stop["checking_started"]
        assert stop["retry_may_repeat_charge"]
        assert client.get(path).raise_for_status().json()["messages"] == [
            {**question, "attempt_status": "stopped", "attempt_reason_code": "user_stopped"}
        ]
        [usage] = client.get("/provider/usage").raise_for_status().json()
        assert usage["parent_request_id"] == stop["id"]
        assert usage["call_type"] == "generation" and usage["outcome"] == "unknown"

    run(check, provider)
