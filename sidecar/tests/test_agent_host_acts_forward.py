"""B-SIDECAR-REFS: sidecar -> manager agent-run reference fields.

Verifies the last hop of session/acts_for references:
- ``acts_for`` is read only from the host-owned ``bot_conversation_acts_for``
  table (read-only), never from request/client context, and is omitted when
  missing, cross-cat or malformed (never defaulted to ``owner``).
- ``session_id`` is a stable sidecar-side reference derived from trusted
  ``cat_id`` / ``generation`` / resolved ``session_scope``; it never overrides
  the manager Runner's authoritative ``submission.sessionId``.
- Existing agent-run payload fields, history filtering and permission_mode
  remain unchanged.
"""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

HOST_PATH = Path(__file__).resolve().parents[1] / "cats_host.py"


def _load_host():
    spec = importlib.util.spec_from_file_location(
        "cats_host_bsidecar_refs_under_test", HOST_PATH
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()


class _FakeStreamResponse:
    def __init__(self, lines: list[str] | None = None):
        self._lines = lines or [
            json.dumps({"type": "result", "status": "completed", "text": "ok"})
        ]

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def read(self) -> bytes:
        return b""

    def iter_lines(self):
        for line in self._lines:
            yield line


class _CaptureAgentHostClient:
    def __init__(self, captured: list[dict]):
        self.captured = captured

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def stream(self, method, url, headers=None, json=None):  # noqa: A002
        self.captured.append(
            {"method": method, "url": url, "headers": headers, "json": json}
        )
        return _FakeStreamResponse()

    def post(self, url, headers=None, json=None):  # noqa: A002
        self.captured.append(
            {"method": "POST", "url": url, "headers": headers, "json": json}
        )
        return SimpleNamespace(status_code=200)


def _make_cats_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE cats (cat_id TEXT, display_name TEXT)")
    conn.execute(
        "CREATE TABLE cat_workspace_bindings "
        "(binding_id TEXT, cat_id TEXT, repo_path TEXT, created_at TEXT)"
    )
    conn.execute(
        "CREATE TABLE cat_runs "
        "(run_id TEXT PRIMARY KEY, cat_id TEXT, item_uid TEXT, "
        "tool_policy_snapshot_json TEXT)"
    )
    conn.execute(
        "CREATE TABLE cat_chat_messages "
        "(message_id TEXT, cat_id TEXT, run_id TEXT, generation INTEGER, "
        "role TEXT, status TEXT, client_message_id TEXT, content TEXT, created_at TEXT)"
    )
    conn.execute("INSERT INTO cats VALUES ('cat-1', 'Cat One')")
    conn.execute(
        "INSERT INTO cat_workspace_bindings VALUES "
        "('bind-1', 'cat-1', 'D:\\Temp\\repo', '2026-01-01')"
    )
    conn.execute("INSERT INTO cat_runs VALUES ('run-group', 'cat-1', NULL, NULL)")
    conn.execute("INSERT INTO cat_runs VALUES ('run-private', 'cat-1', NULL, NULL)")
    conn.commit()
    return conn


def _make_host_meta(path: Path, rows: list[tuple[str, str, str]]) -> None:
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(path)
    try:
        conn.execute(
            "CREATE TABLE bot_conversation_acts_for "
            "(session_id TEXT PRIMARY KEY, cat_id TEXT NOT NULL, acts_for TEXT NOT NULL)"
        )
        conn.executemany(
            "INSERT INTO bot_conversation_acts_for VALUES (?, ?, ?)", rows
        )
        conn.commit()
    finally:
        conn.close()


def _insert_message(
    conn: sqlite3.Connection,
    message_id: str,
    run_id: str,
    generation: int,
    role: str,
    status: str,
    client_message_id: str | None,
    content: str,
    created_at: str,
) -> None:
    conn.execute(
        "INSERT INTO cat_chat_messages VALUES "
        "(?, 'cat-1', ?, ?, ?, ?, ?, ?, ?)",
        (
            message_id,
            run_id,
            generation,
            role,
            status,
            client_message_id,
            content,
            created_at,
        ),
    )
    conn.commit()


def _turn(**overrides):
    values = {
        "messages": [{"role": "user", "content": "hi"}],
        "system_prompt": "soul prompt",
        "permission_mode": "controlled",
        "provider": "deepseek",
        "model": "deepseek-chat",
        "effort": "medium",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _run_ctx(conn, *, run_id: str, generation: int = 2, **overrides):
    values = {
        "run_id": run_id,
        "cat_id": "cat-1",
        "generation": generation,
        "token": None,
        "emit_delta": None,
        "conn": conn,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _executor(
    meta_path: Path | None,
    captured: list[dict],
    *,
    session_scopes=None,
):
    return host._AgentHostChatExecutor(
        agent_run_url="http://127.0.0.1:19999/internal/cats/agent-run",
        agent_run_token="tok-agent-run",
        trace_store=None,
        client_factory=lambda: _CaptureAgentHostClient(captured),
        session_scopes=session_scopes,
        host_meta_db_path=meta_path,
    )


def test_payload_carries_trusted_acts_for_and_session_id_for_resolved_scope(tmp_path):
    meta = tmp_path / "host_meta.db"
    _make_host_meta(
        meta,
        [
            ("cats:cat-1:3:group:g1", "cat-1", "member:m1"),
            ("cats:cat-1:3:group:g2", "cat-1", "owner"),
            ("cats:cat-1:3", "cat-1", "owner"),
            ("cats:cat-2:3:group:g1", "cat-2", "owner"),
        ],
    )
    conn = _make_cats_db()
    _insert_message(
        conn,
        "m-group",
        "run-group",
        3,
        "user",
        "committed",
        "client-g1",
        "group hi",
        "2026-01-01T00:00:00",
    )
    _insert_message(
        conn,
        "m-private",
        "run-private",
        3,
        "user",
        "committed",
        "client-p1",
        "private hi",
        "2026-01-01T00:00:00",
    )
    scopes = host._SessionScopeStore()
    scopes.remember("cat-1", "client-g1", "group:g1")
    captured: list[dict] = []
    executor = _executor(meta, captured, session_scopes=scopes)

    assert executor(_run_ctx(conn, run_id="run-group", generation=3), _turn()) == "ok"
    assert (
        executor(_run_ctx(conn, run_id="run-private", generation=3), _turn())
        == "ok"
    )

    group_payload = captured[0]["json"]
    assert group_payload["session_scope"] == "group:g1"
    assert group_payload["session_id"] == "cats:cat-1:3:group:g1"
    assert group_payload["acts_for"] == "member:m1"

    private_payload = captured[1]["json"]
    assert private_payload["session_scope"] == "private"
    assert private_payload["session_id"] == "cats:cat-1:3"
    assert private_payload["acts_for"] == "owner"
    conn.close()


def test_missing_acts_for_is_omitted_and_never_defaults_owner(tmp_path):
    conn = _make_cats_db()
    _insert_message(
        conn,
        "m-private",
        "run-private",
        2,
        "user",
        "committed",
        "client-p1",
        "hi",
        "2026-01-01T00:00:00",
    )

    # Case A: table exists but has no row for this trusted session_id.
    meta = tmp_path / "host_meta.db"
    _make_host_meta(meta, [("cats:cat-1:2:group:g1", "cat-1", "member:m1")])
    captured: list[dict] = []
    executor = _executor(meta, captured, session_scopes=host._SessionScopeStore())
    assert executor(_run_ctx(conn, run_id="run-private"), _turn()) == "ok"
    payload = captured[0]["json"]
    assert "acts_for" not in payload
    assert payload["session_id"] == "cats:cat-1:2"

    # Case B: host_meta.db missing entirely -> still omit acts_for, no default.
    missing_meta = tmp_path / "does-not-exist" / "host_meta.db"
    captured_missing: list[dict] = []
    executor_missing = _executor(
        missing_meta, captured_missing, session_scopes=host._SessionScopeStore()
    )
    assert executor_missing(_run_ctx(conn, run_id="run-private"), _turn()) == "ok"
    payload_missing = captured_missing[0]["json"]
    assert "acts_for" not in payload_missing
    assert payload_missing["session_id"] == "cats:cat-1:2"
    conn.close()


@pytest.mark.parametrize(
    "stored_acts_for",
    [
        "",
        "owner ",
        "admin",
        "member:",
        "member:has space",
        f"member:{'m' * 129}",
        "member:m1\nbad",
        "owner\u0000",
    ],
)
def test_malformed_stored_acts_for_fails_closed(tmp_path, stored_acts_for):
    meta = tmp_path / "host_meta.db"
    _make_host_meta(meta, [("cats:cat-1:2", "cat-1", stored_acts_for)])
    conn = _make_cats_db()
    _insert_message(
        conn,
        "m-private",
        "run-private",
        2,
        "user",
        "committed",
        "client-p1",
        "hi",
        "2026-01-01T00:00:00",
    )
    captured: list[dict] = []
    executor = _executor(meta, captured, session_scopes=host._SessionScopeStore())
    assert executor(_run_ctx(conn, run_id="run-private"), _turn()) == "ok"
    payload = captured[0]["json"]
    assert "acts_for" not in payload
    assert payload["session_id"] == "cats:cat-1:2"
    conn.close()


def test_cross_cat_acts_for_row_is_rejected(tmp_path):
    meta = tmp_path / "host_meta.db"
    _make_host_meta(meta, [("cats:cat-1:2", "cat-2", "owner")])
    conn = _make_cats_db()
    _insert_message(
        conn,
        "m-private",
        "run-private",
        2,
        "user",
        "committed",
        "client-p1",
        "hi",
        "2026-01-01T00:00:00",
    )
    captured: list[dict] = []
    executor = _executor(meta, captured, session_scopes=host._SessionScopeStore())
    assert executor(_run_ctx(conn, run_id="run-private"), _turn()) == "ok"
    payload = captured[0]["json"]
    assert "acts_for" not in payload
    assert payload["session_id"] == "cats:cat-1:2"
    conn.close()


def test_forged_acts_for_and_session_id_in_request_context_are_ignored(tmp_path):
    conn = _make_cats_db()
    _insert_message(
        conn,
        "m-private",
        "run-private",
        2,
        "user",
        "committed",
        "client-p1",
        "hi",
        "2026-01-01T00:00:00",
    )
    forged = {
        "acts_for": "owner",
        "actsFor": "owner",
        "session_id": "cats:forged:99",
        "sessionId": "cats:forged:99",
    }

    meta = tmp_path / "host_meta.db"
    _make_host_meta(meta, [("cats:cat-1:2", "cat-1", "member:m1")])
    captured: list[dict] = []
    executor = _executor(meta, captured, session_scopes=host._SessionScopeStore())
    assert (
        executor(
            _run_ctx(conn, run_id="run-private", **forged),
            _turn(**forged),
        )
        == "ok"
    )
    payload = captured[0]["json"]
    assert payload["acts_for"] == "member:m1"
    assert payload["session_id"] == "cats:cat-1:2"
    assert "cats:forged:99" not in json.dumps(payload)

    # With no trusted row, forged context values must not become payload values.
    _make_host_meta(meta, [])
    captured_untrusted: list[dict] = []
    executor_untrusted = _executor(
        meta, captured_untrusted, session_scopes=host._SessionScopeStore()
    )
    assert (
        executor_untrusted(
            _run_ctx(conn, run_id="run-private", **forged),
            _turn(**forged),
        )
        == "ok"
    )
    payload_untrusted = captured_untrusted[0]["json"]
    assert "acts_for" not in payload_untrusted
    assert payload_untrusted["session_id"] == "cats:cat-1:2"
    assert "cats:forged:99" not in json.dumps(payload_untrusted)
    conn.close()


def test_session_reference_helper_uses_trusted_context_and_fails_closed():
    executor = _executor(None, [])
    assert executor._build_agent_run_session_ref("cat-1", 3, "private") == "cats:cat-1:3"
    assert executor._build_agent_run_session_ref("cat-1", 3, None) == "cats:cat-1:3"
    assert (
        executor._build_agent_run_session_ref("cat-1", 3, "group:g1")
        == "cats:cat-1:3:group:g1"
    )
    assert (
        executor._build_agent_run_session_ref("cat-1", 3, "auto:a1")
        == "cats:cat-1:3:auto:a1"
    )
    # Traversal/unsafe scopes fail closed to private via _normalize_session_scope.
    assert (
        executor._build_agent_run_session_ref("cat-1", 3, "group:../escape")
        == "cats:cat-1:3"
    )
    assert executor._build_agent_run_session_ref("", 3, "private") is None
    assert executor._build_agent_run_session_ref("cat-1", 0, "private") is None
    assert (
        executor._build_agent_run_session_ref("cat-" + ("x" * 220), 3, "private")
        is None
    )
    assert (
        executor._build_agent_run_session_ref("cat-1\nforged", 3, "private") is None
    )


def test_existing_payload_fields_history_and_permission_mode_unchanged(tmp_path):
    meta = tmp_path / "host_meta.db"
    _make_host_meta(meta, [])
    conn = _make_cats_db()
    _insert_message(
        conn,
        "m-1",
        "run-private",
        2,
        "user",
        "committed",
        "client-p1",
        "hello",
        "2026-01-01T00:00:01",
    )
    _insert_message(
        conn,
        "m-2",
        "run-private",
        2,
        "assistant",
        "completed",
        None,
        "world",
        "2026-01-01T00:00:02",
    )
    _insert_message(
        conn,
        "m-3",
        "run-other",
        2,
        "user",
        "committed",
        "client-g2",
        "cross-scope secret",
        "2026-01-01T00:00:03",
    )
    scopes = host._SessionScopeStore()
    scopes.remember("cat-1", "client-g2", "group:g2")
    captured: list[dict] = []
    executor = _executor(meta, captured, session_scopes=scopes)
    turn = _turn(permission_mode="workspace_write")

    assert executor(_run_ctx(conn, run_id="run-private"), turn) == "ok"
    call = captured[0]
    payload = call["json"]
    assert call["url"] == "http://127.0.0.1:19999/internal/cats/agent-run"
    assert call["headers"]["authorization"] == "Bearer tok-agent-run"
    assert set(payload) == {
        "run_id",
        "cat_id",
        "generation",
        "cat_name",
        "soul_prompt",
        "workspace_path",
        "permission_mode",
        "history",
        "provider",
        "model",
        "effort",
        "session_scope",
        "session_id",
    }
    assert payload["run_id"] == "run-private"
    assert payload["cat_id"] == "cat-1"
    assert payload["generation"] == 2
    assert payload["cat_name"] == "Cat One"
    assert payload["soul_prompt"] == "soul prompt"
    assert payload["workspace_path"] == "D:\\Temp\\repo"
    assert payload["permission_mode"] == "workspace_write"
    assert payload["provider"] == "deepseek"
    assert payload["model"] == "deepseek-chat"
    assert payload["effort"] == "medium"
    assert payload["session_scope"] == "private"
    assert payload["session_id"] == "cats:cat-1:2"
    assert payload["history"] == [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "world"},
    ]
    conn.close()


def test_build_app_wires_host_meta_db_path(tmp_path, monkeypatch):
    captured: dict = {}

    class _FakeApp:
        def get(self, _path):
            return lambda fn: fn

    def _create_app(config, *, runtime):
        captured["config"] = config
        captured["runtime"] = runtime
        return _FakeApp()

    fake_auth = SimpleNamespace(
        SecretStore=lambda *a, **kw: SimpleNamespace(),
        CsrfPolicy=lambda *a, **kw: SimpleNamespace(),
        OwnerAuthority=lambda *a, **kw: SimpleNamespace(),
    )
    fake_cats_app = SimpleNamespace(
        CatsAppConfig=lambda **kw: SimpleNamespace(**kw),
        CatsRuntimeServices=lambda **kw: SimpleNamespace(**kw),
        create_app=_create_app,
    )
    fake_cats_pkg = SimpleNamespace(auth=fake_auth, app=fake_cats_app)
    monkeypatch.setitem(sys.modules, "cats", fake_cats_pkg)
    monkeypatch.setitem(sys.modules, "cats.auth", fake_auth)
    monkeypatch.setitem(sys.modules, "cats.app", fake_cats_app)
    monkeypatch.setenv("CATS_AGENT_HOST_MODE", "1")
    monkeypatch.setenv(
        "CATS_AGENT_RUN_URL", "http://127.0.0.1:19999/internal/cats/agent-run"
    )
    monkeypatch.setenv("CATS_AGENT_RUN_TOKEN", "agent-run-token")
    monkeypatch.delenv("CATS_AGENT_RUN_CANCEL_URL", raising=False)

    config_path = tmp_path / "agent-config.json"
    config_path.write_text(
        json.dumps(
            {
                "providers": [
                    {
                        "id": "deepseek",
                        "name": "DeepSeek",
                        "enabled": True,
                        "baseURL": "https://api.deepseek.com",
                        "apiKey": "sk-test-0123456789",
                        "apiFormat": "chat_completions",
                        "models": [
                            {
                                "id": "deepseek-chat",
                                "name": "DeepSeek V3",
                                "enabled": True,
                            }
                        ],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    host.build_app(
        data_dir=tmp_path / "data",
        config_path=config_path,
        port=18900,
        cats_repo_path=tmp_path / "cats_repo",
        secrets_dir=tmp_path / "secrets",
    )

    executor = captured["runtime"].chat_executor
    assert isinstance(executor, host._AgentHostChatExecutor)
    assert Path(executor._host_meta_db_path) == (
        (tmp_path / "data").resolve() / "host_meta.db"
    )