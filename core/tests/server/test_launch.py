import os
import subprocess
import sys
import threading
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest

CORE_ROOT = Path(__file__).resolve().parents[2]
TOKEN = "launch-contract-token"
READY_MARKER = "CORPI_CORE_READY"


def wait_for_ready_line(process: subprocess.Popen[str], timeout: float = 30.0) -> str:
    """Read output until READY with a real wall-clock bound.

    A blocking readline in the main thread cannot be interrupted by a timeout,
    so the read runs in a helper thread that the test can abandon safely.
    """
    result: dict[str, str] = {}

    def read() -> None:
        assert process.stdout is not None
        for _ in range(400):
            line = process.stdout.readline()
            if line.startswith(READY_MARKER) or line == "":
                result["line"] = line.strip()
                return
        result["line"] = ""

    thread = threading.Thread(target=read, daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        raise AssertionError("timed out waiting for the core's READY line")
    return result.get("line", "")


@pytest.fixture()
def core_server(tmp_path: Path) -> Iterator[int]:
    """Launch the real server entry point and yield its OS-assigned port."""
    env = os.environ.copy()
    env["CORPI_CORE_TOKEN"] = TOKEN
    env["CORPI_DATA_DIR"] = str(tmp_path / "corpi-data")
    process = subprocess.Popen(
        [sys.executable, "-m", "core.api.server"],
        cwd=CORE_ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    try:
        ready_line = wait_for_ready_line(process)
        if not ready_line.startswith(READY_MARKER):
            raise AssertionError(f"core server did not report ready: {ready_line!r}")
        fields = dict(part.split("=", 1) for part in ready_line.split()[1:])
        yield int(fields["port"])
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def test_health_requires_token(core_server: int) -> None:
    response = httpx.get(f"http://127.0.0.1:{core_server}/health")
    assert response.status_code == 401


def test_health_accepts_launch_token(core_server: int) -> None:
    response = httpx.get(
        f"http://127.0.0.1:{core_server}/health",
        headers={"Authorization": f"Bearer {TOKEN}"},
    )
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_startup_serves_conversations_and_provider_usage(core_server: int) -> None:
    with httpx.Client(
        base_url=f"http://127.0.0.1:{core_server}",
        headers={"Authorization": f"Bearer {TOKEN}"},
    ) as client:
        notebook = client.post("/notebooks", json={"title": "Question library"})
        assert notebook.status_code == 201
        path = f"/notebooks/{notebook.json()['id']}/conversations"
        conversation = client.post(path, json={"title": "Saved conversation"})
        assert conversation.status_code == 201
        assert client.get(path).json() == [conversation.json()]
        usage = client.get("/provider/usage")
        assert usage.status_code == 200
        assert usage.json() == []


def test_non_local_host_is_rejected(core_server: int) -> None:
    response = httpx.get(
        f"http://127.0.0.1:{core_server}/health",
        headers={"Authorization": f"Bearer {TOKEN}", "Host": "metadata.evil.internal"},
    )
    assert response.status_code == 403


def test_ready_line_means_immediately_listening(core_server: int) -> None:
    """The first request right after READY must succeed — the marker may only
    print once the socket is accepting connections (no retry allowed here)."""
    response = httpx.get(
        f"http://127.0.0.1:{core_server}/health",
        headers={"Authorization": f"Bearer {TOKEN}"},
    )
    assert response.status_code == 200


def test_stdin_close_shuts_down_when_watching(tmp_path: Path) -> None:
    """With the shell's opt-in watcher enabled, closing the core's stdin must
    stop the server (the portable shutdown signal)."""
    env = os.environ.copy()
    env["CORPI_CORE_TOKEN"] = TOKEN
    env["CORPI_CORE_WATCH_STDIN"] = "1"
    env["CORPI_DATA_DIR"] = str(tmp_path / "stdin-launch-data")
    process = subprocess.Popen(
        [sys.executable, "-m", "core.api.server"],
        cwd=CORE_ROOT,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    try:
        ready_line = wait_for_ready_line(process)
        if not ready_line.startswith(READY_MARKER):
            raise AssertionError(f"core server did not report ready: {ready_line!r}")
        fields = dict(part.split("=", 1) for part in ready_line.split()[1:])
        port = int(fields["port"])

        assert process.stdin is not None
        process.stdin.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            raise AssertionError("core did not exit after its stdin closed") from None

        # The server exited: the port must no longer answer. Any transport
        # failure counts (Windows may time out rather than refuse on a
        # just-closed loopback port).
        with pytest.raises(httpx.TransportError):
            httpx.get(
                f"http://127.0.0.1:{port}/health",
                headers={"Authorization": f"Bearer {TOKEN}"},
                timeout=2,
            )
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


def test_invalid_existing_database_fails_before_ready(tmp_path: Path) -> None:
    data_dir = tmp_path / "corpi-data"
    data_dir.mkdir()
    database_path = data_dir / "corpi.sqlite3"
    database_path.write_bytes(b"not a Corpi database")
    original = database_path.read_bytes()
    env = os.environ.copy()
    env["CORPI_CORE_TOKEN"] = TOKEN
    env["CORPI_DATA_DIR"] = str(data_dir)

    result = subprocess.run(
        [sys.executable, "-m", "core.api.server"],
        cwd=CORE_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=10,
    )

    assert result.returncode == 2
    assert result.stdout.strip() == "CORPI_CORE_ERROR code=unsupported_schema"
    assert "CORPI_CORE_READY" not in result.stdout
    assert database_path.read_bytes() == original


def test_missing_data_directory_setting_fails_before_ready() -> None:
    env = os.environ.copy()
    env["CORPI_CORE_TOKEN"] = TOKEN
    env.pop("CORPI_DATA_DIR", None)

    result = subprocess.run(
        [sys.executable, "-m", "core.api.server"],
        cwd=CORE_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=10,
    )

    assert result.returncode == 2
    assert result.stdout.strip() == "CORPI_CORE_ERROR code=invalid_data_dir"
    assert "CORPI_CORE_READY" not in result.stdout


def test_authenticated_notebook_routes_work_over_the_live_socket(core_server: int) -> None:
    base = f"http://127.0.0.1:{core_server}"
    headers = {"Authorization": f"Bearer {TOKEN}"}
    listed = httpx.get(f"{base}/notebooks", headers=headers)
    assert listed.status_code == 200
    assert listed.json() == []

    created = httpx.post(f"{base}/notebooks", headers=headers, json={"title": "Live core notebook"})
    assert created.status_code == 201
    notebook_id = created.json()["id"]
    reopened = httpx.get(f"{base}/notebooks/{notebook_id}", headers=headers)
    assert reopened.status_code == 200
    assert reopened.json()["title"] == "Live core notebook"
