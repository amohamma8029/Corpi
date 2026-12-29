"""Question ownership through the production core's API, workers and database."""

import asyncio
import json
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from functools import partial
from threading import Barrier, Event
from time import monotonic, sleep

import anyio
import httpx
import pytest
from pdf_fixtures import native_text_pdf
from test_publication_finalization import publication_runtime
from test_question_conversations import admit_checking, record_fixture_provider_call
from test_question_startup import (
    FIXTURE_KEY,
    TOKEN,
    candidate_json,
    claim_json,
    create_chat,
    interaction_response,
    original,
    provider_models,
    publish_import,
    request_kind,
    run_core,
    save_provider,
    store,
    support_json,
    upload,
)

from core.extract.supervisor import run_extraction
from core.jobs import steps
from core.persistence.models import new_id
from core.questions.citations import SavedPassageRef
from core.questions.conversations import ConversationStore
from core.questions.selection import SelectedPdf

# Pytest discovers these fixtures in this module; run_core and original also use store.
__all__ = ["original", "publication_runtime", "run_core", "store"]

WAIT = 15


def _prepare_provider(client):
    save_provider(client, FIXTURE_KEY)
    assert client.get("/provider/models").raise_for_status().json()["discovered"]


def _models_or_count_tokens(request):
    if request.url.path.endswith("/models"):
        return provider_models()
    if request.url.path.endswith(":countTokens"):
        return httpx.Response(200, json={"totalTokens": 100})
    assert request.url.path.endswith("/interactions")
    return None


def _events(response):
    response.raise_for_status()
    assert response.headers["content-type"] == "application/x-ndjson"
    return [json.loads(line) for line in response.text.splitlines()]


def _wait_until_ready(client, notebook, pdf):
    """Observe publication by the live runner without waiting for a fixed duration."""
    expected = {"source_id": pdf.source_id, "source_version_id": pdf.source_version_id}
    deadline = monotonic() + WAIT
    while True:
        ready = client.get(f"/notebooks/{notebook}/questions/ready-pdfs").raise_for_status().json()
        if expected in ready:
            return expected
        assert monotonic() < deadline, f"PDF {pdf.id} did not become ready: {ready}"
        sleep(0.02)


def test_simultaneous_submissions_share_one_result_and_reopen_with_saved_pickers(
    original, run_core, store, monkeypatch
):
    notebook, ingest_client, old = original
    run, embeddings = run_core
    other_pdf = native_text_pdf("A separate rainfall report describes the nearby river station.")
    other = publish_import(store, upload(ingest_client, notebook, other_pdf), other_pdf)
    request_id = new_id()
    simultaneous = Barrier(2, timeout=WAIT)
    duplicate_returned, sent, release = Event(), Event(), Event()
    text = "What is the original rainfall evidence?"
    other_text = "Is there a separate report from the river station?"
    calls = []
    submit_question = ConversationStore.submit_question

    def submit_at_barrier(self, *args, submission_id, **kwargs):
        if submission_id == request_id and not duplicate_returned.is_set():
            simultaneous.wait()
        return submit_question(self, *args, submission_id=submission_id, **kwargs)

    monkeypatch.setattr(ConversationStore, "submit_question", submit_at_barrier)

    async def provider(request):
        response = _models_or_count_tokens(request)
        if response is not None:
            return response
        body = json.loads(request.content)
        assert request_kind(body["system_instruction"]) == "generation"
        calls.append(body["input"])
        if body["input"].startswith(f"Question:\n{text}"):
            sent.set()
            assert await anyio.to_thread.run_sync(release.wait, WAIT)
        return interaction_response(candidate_json("no_answer"))

    def ask(client):
        _prepare_provider(client)
        path, picker = create_chat(client, notebook, old.item.source_id)
        other_path, other_picker = create_chat(client, notebook, other.item.source_id)
        other_accepted, other_result = _events(
            client.post(
                f"{other_path}/questions",
                json={**other_picker, "submission_id": new_id(), "text": other_text},
            )
        )
        assert other_result["status"] == "completed"
        assert other_result["id"] == other_accepted["id"]
        other_view = client.get(other_path).raise_for_status().json()
        payload = {**picker, "submission_id": request_id, "text": text}
        with ThreadPoolExecutor(max_workers=2) as executor:
            submissions = [
                executor.submit(client.post, f"{path}/questions", json=payload) for _ in range(2)
            ]
            try:
                assert sent.wait(WAIT)
                completed, pending = wait(submissions, timeout=WAIT, return_when=FIRST_COMPLETED)
                [duplicate] = completed
                [owner] = pending
                [observed] = _events(duplicate.result())
                duplicate_returned.set()
                attempt_url = f"{path}/questions/{observed['id']}"
                assert client.get(attempt_url).raise_for_status().json()["status"] == "running"
                assert client.get(f"{other_path}/questions/{observed['id']}").status_code == 404
                assert client.get(other_path).raise_for_status().json() == other_view
                changed = (
                    client.put(
                        f"{path}/picker",
                        json={
                            "expected_revision": picker["picker_revision"],
                            "source_ids": [other.item.source_id, old.item.source_id],
                        },
                    )
                    .raise_for_status()
                    .json()
                )
                assert changed["picker_revision"] == picker["picker_revision"] + 1
            finally:
                release.set()
            accepted, result = _events(owner.result(timeout=WAIT))
        assert accepted["status"] == "accepted"
        assert accepted["id"] == observed["id"] == result["id"]
        assert result["status"] == "completed"
        assert _events(client.post(f"{path}/questions", json=payload)) == [result]
        conflict = client.post(
            f"{path}/questions", json={**payload, "text": "A different question"}
        )
        assert conflict.status_code == 409 and "different question" in conflict.json()["detail"]
        view = client.get(path).raise_for_status().json()
        assert view["selected_source_ids"] == [other.item.source_id, old.item.source_id]
        assert other_view["selected_source_ids"] == [other.item.source_id]
        assert [message["role"] for message in view["messages"]] == ["user", "assistant"]
        assert view["messages"][0]["user_text"] == text
        assert view["messages"][0]["attempt_id"] == result["id"]
        assert other_view["messages"][0]["user_text"] == other_text
        # The current picker changed, but the result still belongs to the original PDF.
        return (path, view), (other_path, other_view), payload, result

    first, second, payload, result = run(ask, provider)

    def reopen(client):
        for path, expected in (second, first):
            assert client.get(path).raise_for_status().json() == expected
        assert _events(client.post(f"{first[0]}/questions", json=payload)) == [result]

    def unexpected_provider(request):
        pytest.fail(f"Restart or a duplicate contacted the provider: {request.url.path}")

    run(reopen, unexpected_provider)
    assert embeddings == [other_text, text]
    other_input, first_input = calls
    assert f"source_version {other.item.source_version_id}" in other_input
    assert f"source_version {old.item.source_version_id}" in first_input
    assert other_text not in first_input and other.item.source_version_id not in first_input
    questions = ConversationStore(store)
    saved, (selected,) = questions.load_attempt(notebook, result["conversation_id"], result["id"])
    assert saved.history_through_ordinal == 0
    assert (selected.source_version_id, selected.import_id, selected.index_version_ids) == (
        old.item.source_version_id,
        old.item.id,
        (old.index,),
    )


def test_stop_reaps_the_checker_while_production_pdf_extraction_continues(
    original, run_core, store, monkeypatch, publication_runtime
):
    notebook, _, old = original
    run, _ = run_core
    page_received, continue_import = Event(), Event()
    checking, reaping, release_checker, checker_exited = Event(), Event(), Event(), Event()
    passage = store.load_extraction_report(old.extraction).passages[0]
    reference = SavedPassageRef(old.item.source_id, old.item.source_version_id, passage.id)
    calls = []
    pages = []

    def extract_with_page_barrier(path, **kwargs):
        def on_page(number):
            pages.append(number)
            if number == 1:
                page_received.set()
                assert continue_import.wait(WAIT)

        return run_extraction(path, on_page=on_page, **kwargs)

    monkeypatch.setattr(
        steps,
        "build_pdf_extract_steps",
        partial(steps.build_pdf_extract_steps, extract=extract_with_page_barrier),
    )

    async def provider(request):
        response = _models_or_count_tokens(request)
        if response is not None:
            return response
        kind = request_kind(json.loads(request.content)["system_instruction"])
        calls.append(kind)
        if kind == "generation":
            return interaction_response(
                candidate_json("full", claim_json("claim-1", passage.text.strip(), reference))
            )
        assert kind == "support_check"
        checking.set()
        try:
            with anyio.fail_after(WAIT):
                await anyio.sleep_forever()
        except asyncio.CancelledError:
            with anyio.CancelScope(shield=True):
                reaping.set()
                assert await anyio.to_thread.run_sync(release_checker.wait, WAIT)
            return interaction_response(support_json("fully_supported"))
        finally:
            checker_exited.set()

    def check(client):
        _prepare_provider(client)
        path, picker = create_chat(client, notebook, old.item.source_id)
        second_page = "The rain gauge was moved to the school garden in spring."
        new_pdf = native_text_pdf("Stormwater readings were gathered every week.", second_page)
        try:
            imported = store.load_pdf_import(upload(client, notebook, new_pdf))
            assert page_received.wait(WAIT)
            with store.database.connect() as connection:
                (job_id,) = connection.execute(
                    "SELECT id FROM jobs WHERE source_version_id=? AND kind='pdf-extract'",
                    (imported.source_version_id,),
                ).fetchone()
            job_url = f"/jobs/{job_id}"
            assert client.get(job_url).raise_for_status().json()["job"]["status"] == "running"
            with ThreadPoolExecutor(max_workers=1) as executor:
                pending = executor.submit(
                    client.post,
                    f"{path}/questions",
                    json={**picker, "submission_id": new_id(), "text": "What does the PDF say?"},
                )
                try:
                    assert checking.wait(WAIT)
                    [message] = client.get(path).raise_for_status().json()["messages"]
                    attempt_url = f"{path}/questions/{message['attempt_id']}"
                    stopped = client.post(f"{attempt_url}/stop").raise_for_status().json()
                    assert (stopped["status"], stopped["reason_code"]) == (
                        "stopped",
                        "user_stopped",
                    )
                    assert stopped["checking_started"] and stopped["retry_may_repeat_charge"]
                    assert reaping.wait(WAIT)
                    assert not pending.done() and not checker_exited.is_set()
                    assert client.get(attempt_url).raise_for_status().json() == stopped
                finally:
                    release_checker.set()
                accepted, terminal = _events(pending.result(timeout=WAIT))
                assert accepted["id"] == stopped["id"] and terminal == stopped
                assert checker_exited.is_set()
            assert client.get(job_url).raise_for_status().json()["job"]["status"] == "running"
            assert client.get(path).raise_for_status().json()["messages"] == [
                {**message, "attempt_status": "stopped", "attempt_reason_code": "user_stopped"}
            ]
        finally:
            continue_import.set()
        _wait_until_ready(client, notebook, imported)
        job = client.get(job_url).raise_for_status().json()
        assert job["job"]["status"] == "completed", job
        assert pages == [1, 2]
        [committed] = store.load_job_steps(job_id)
        extraction_id = committed.output_extraction_version_id
        assert extraction_id is not None
        report = store.load_extraction_report(extraction_id)
        assert any(second_page in item.text for item in report.passages)
        assert any(
            second_page in chunk for batch in publication_runtime.document_calls for chunk in batch
        )

    run(check, provider)
    assert calls == ["generation", "support_check"]


def test_only_the_owning_connection_disconnects_and_its_late_reply_cannot_win(
    original, run_core, store
):
    notebook, _, old = original
    run, embeddings = run_core
    passage = store.load_extraction_report(old.extraction).passages[0]
    reference = SavedPassageRef(old.item.source_id, old.item.source_version_id, passage.id)
    provider_entered, reaping, release_reply = asyncio.Event(), asyncio.Event(), asyncio.Event()
    calls = []
    text = "What is saved in this PDF?"

    async def provider(request):
        response = _models_or_count_tokens(request)
        if response is not None:
            return response
        kind = request_kind(json.loads(request.content)["system_instruction"])
        calls.append(kind)
        assert kind == "generation"
        if len(calls) == 1:
            provider_entered.set()
            try:
                await anyio.sleep_forever()
            except asyncio.CancelledError:
                with anyio.CancelScope(shield=True):
                    reaping.set()
                    await release_reply.wait()
                return interaction_response(
                    candidate_json("full", claim_json("claim-1", passage.text.strip(), reference))
                )
        return interaction_response(candidate_json("no_answer"))

    def check(client):
        _prepare_provider(client)
        path, picker = create_chat(client, notebook, old.item.source_id)
        other_path, _ = create_chat(client, notebook, old.item.source_id)
        payload = {**picker, "submission_id": new_id(), "text": text}
        assert client.portal is not None
        client.portal.call(scenario, client, path, other_path, payload, picker)

    async def scenario(client, path, other_path, payload, picker):
        def request_events():
            events = asyncio.Queue()
            events.put_nowait({"type": "http.request", "body": json.dumps(payload).encode()})
            return events

        owner_events, observer_events = request_events(), request_events()
        owner_messages, observer_messages = [], []
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": f"{path}/questions",
            "root_path": "",
            "query_string": b"",
            "headers": [
                (b"host", b"127.0.0.1"),
                (b"authorization", f"Bearer {TOKEN}".encode()),
                (b"content-type", b"application/json"),
            ],
        }

        async def send_to_owner(message):
            owner_messages.append(message)

        async def send_to_observer(message):
            observer_messages.append(message)
            if message.get("body"):
                # Make the observer close its connection while the response is still open.
                observer_events.put_nowait({"type": "http.disconnect"})
                await anyio.sleep_forever()

        observer_transport = httpx.ASGITransport(app=client.app)
        accepted = interrupted = retry = attempt_url = None
        async with httpx.AsyncClient(
            transport=observer_transport, base_url="http://127.0.0.1", headers=client.headers
        ) as api:
            with anyio.fail_after(WAIT):
                async with anyio.create_task_group() as group:
                    group.start_soon(client.app, scope, owner_events.get, send_to_owner)
                    try:
                        await provider_entered.wait()
                        assert owner_messages[0]["status"] == 200
                        accepted = json.loads(owner_messages[1]["body"])
                        attempt_url = f"{path}/questions/{accepted['id']}"
                        await client.app(scope, observer_events.get, send_to_observer)
                        assert observer_messages[0]["status"] == 200
                        duplicate = json.loads(observer_messages[1]["body"])
                        assert duplicate["status"] == "running"
                        assert duplicate["id"] == accepted["id"]
                        other_view = (await api.get(other_path)).raise_for_status().json()
                        assert other_view["messages"] == []
                        running = (await api.get(attempt_url)).raise_for_status().json()
                        assert running["status"] == "running" and not reaping.is_set()
                        owner_events.put_nowait({"type": "http.disconnect"})
                        await reaping.wait()
                        interrupted = (await api.get(attempt_url)).raise_for_status().json()
                        assert (interrupted["status"], interrupted["reason_code"]) == (
                            "interrupted",
                            "client_disconnected",
                        )
                        assert interrupted["retry_may_repeat_charge"]
                        receipt, retry = _events(
                            await api.post(
                                f"{attempt_url}/ask-again",
                                json={**picker, "submission_id": new_id()},
                            )
                        )
                        assert receipt["retry_of_attempt_id"] == accepted["id"]
                        assert receipt["may_have_prior_charge"] and retry["status"] == "completed"
                        assert retry["id"] != accepted["id"]
                    finally:
                        release_reply.set()
                        owner_events.put_nowait({"type": "http.disconnect"})
                assert attempt_url is not None and interrupted is not None
                assert (await api.get(attempt_url)).raise_for_status().json() == interrupted
                observed = (await api.get(path)).raise_for_status().json()["messages"]
        assert accepted is not None and retry is not None
        assert [message["role"] for message in observed] == ["user", "user", "assistant"]
        assert observed[0]["attempt_id"] == accepted["id"]
        assert observed[0]["attempt_status"] == "interrupted"
        assert observed[1]["attempt_id"] == retry["id"]
        assert observed[1]["attempt_status"] == "completed"

    run(check, provider)
    assert calls == ["generation", "generation"], "The late first result must never reach checking"
    assert embeddings == [text, text]


def test_startup_recovers_possibly_sent_question_without_resending_and_retry_uses_current_pdf(
    original, run_core, store, publication_runtime
):
    notebook, _, old = original
    run, embeddings = run_core
    text = "Which rainfall evidence is available now?"

    def prepare(client):
        path, picker = create_chat(client, notebook, old.item.source_id)
        conversation_id = path.rsplit("/", 1)[1]
        questions = ConversationStore(store)
        abandoned = questions.submit_question(
            notebook,
            conversation_id,
            owner_instance_id=client.app.state.question_execution.owner_instance_id,
            submission_id=new_id(),
            picker_revision=picker["picker_revision"],
            selected=(SelectedPdf(old.item.source_id, old.item.source_version_id),),
            text=text,
        ).attempt
        assert questions.begin_attempt(
            notebook, conversation_id, abandoned.id, owner_instance_id=abandoned.owner_instance_id
        )
        # Seed the durable state left after a send when the core cannot settle the receipt.
        admit_checking(questions, notebook, conversation_id, abandoned, ())
        record_fixture_provider_call(
            store, parent_request_id=abandoned.id, call_type="support_check", outcome="pending"
        )
        # The usage fixture also sets placeholder model names; configure the real API seam.
        _prepare_provider(client)
        assert store.list_model_call_usage()[0].outcome == "pending"
        return path, picker, abandoned

    def provider_before_restart(request):
        assert request.url.path.endswith("/models")
        return provider_models()

    path, picker, abandoned = run(prepare, provider_before_restart)
    calls = []

    def provider_after_restart(request):
        calls.append(request)
        response = _models_or_count_tokens(request)
        if response is not None:
            return response
        assert request_kind(json.loads(request.content)["system_instruction"]) == "generation"
        return interaction_response(candidate_json("no_answer"))

    def recover(client):
        attempt_url = f"{path}/questions/{abandoned.id}"
        interrupted = client.get(attempt_url).raise_for_status().json()
        assert (interrupted["status"], interrupted["reason_code"]) == (
            "interrupted",
            "core_restarted",
        )
        assert interrupted["retry_may_repeat_charge"]
        [old_usage] = client.get("/provider/usage").raise_for_status().json()
        assert (old_usage["parent_request_id"], old_usage["outcome"]) == (abandoned.id, "unknown")
        assert calls == [] and embeddings == []
        replacement = native_text_pdf("New rainfall measurements were collected in May.")
        import_id = upload(client, notebook, replacement, old.item.source_id)
        current = store.load_pdf_import(import_id)
        selected = _wait_until_ready(client, notebook, current)
        receipt, retry = _events(
            client.post(
                f"{attempt_url}/ask-again",
                json={
                    "submission_id": new_id(),
                    "picker_revision": picker["picker_revision"],
                    "selected": [selected],
                },
            )
        )
        assert receipt["retry_of_attempt_id"] == abandoned.id and receipt["may_have_prior_charge"]
        assert retry["status"] == "completed" and retry["id"] != abandoned.id
        assert client.get(attempt_url).raise_for_status().json() == interrupted
        stopped = client.post(f"{path}/questions/{retry['id']}/stop").raise_for_status().json()
        assert stopped == retry
        interactions = [request for request in calls if request.url.path.endswith("/interactions")]
        [generation] = interactions
        packed = json.loads(generation.content)["input"]
        assert f"source_version {current.source_version_id}" in packed
        assert old.item.source_version_id not in packed

    run(recover, provider_after_restart)
    assert embeddings == [text]
