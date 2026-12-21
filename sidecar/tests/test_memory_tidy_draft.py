"""Wave 6A B-TIDY-BRIDGE sidecar tests for POST /api/cats/{cat_id}/tidy-up/draft.

Covers the host-produced draft path of CatMemoryTidyService (deterministic
mode, no generator), unchanged sentinel, invalid drafts with zero byte writes,
minimal idempotency on run_id, and the HTTP route (audience 403, body 400,
service exception mapping, busy lock, redaction).
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

HOST_PATH = Path(__file__).resolve().parents[1] / "cats_host.py"
CATS_ROOT = Path(r"D:\workspace\nexuscode\cats") / "cats"
SECRET = "sk-draft-secret-0123456789abcdef"


def _load_host():
    spec = importlib.util.spec_from_file_location("cats_host_w6a_draft_test", HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()


def _load_real_cats_modules(monkeypatch):
    memory_path = CATS_ROOT / "memory_files.py"
    tidy_path = CATS_ROOT / "tidy_up.py"
    assert memory_path.exists() and tidy_path.exists()
    memory_spec = importlib.util.spec_from_file_location("cats_memory_files_w6a", memory_path)
    memory_mod = importlib.util.module_from_spec(memory_spec)
    sys.modules[memory_spec.name] = memory_mod
    memory_spec.loader.exec_module(memory_mod)
    monkeypatch.setitem(sys.modules, "cats.memory_files", memory_mod)

    existing_cats = sys.modules.get("cats")
    pkg = types.ModuleType("cats")
    pkg.__path__ = [str(CATS_ROOT)]
    setattr(pkg, "memory_files", memory_mod)
    sys.modules["cats"] = pkg
    try:
        tidy_spec = importlib.util.spec_from_file_location("cats_tidy_up_w6a", tidy_path)
        tidy_mod = importlib.util.module_from_spec(tidy_spec)
        sys.modules[tidy_spec.name] = tidy_mod
        tidy_spec.loader.exec_module(tidy_mod)
    finally:
        if existing_cats is None:
            sys.modules.pop("cats", None)
        else:
            sys.modules["cats"] = existing_cats
    monkeypatch.setitem(sys.modules, "cats.tidy_up", tidy_mod)
    return memory_mod, tidy_mod


def _snapshot(memory_dir: Path) -> dict[str, str]:
    result = {}
    for path in sorted(memory_dir.rglob("*")):
        if path.is_file() and ".memory" not in path.parts:
            result[path.relative_to(memory_dir).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


def _seed(memory_mod, memory_dir: Path, texts):
    files = memory_mod.MemoryFiles(memory_dir, ensure=True)
    for index, text in enumerate(texts):
        files.add_fact(
            text,
            source_ref=f"ext:{index}",
            actor="tidy-test",
            actor_kind="llm",
        )
    return files


def _audit(memory_dir: Path):
    return host._read_memory_tidy_runs(memory_dir)


def _memory_block(lines):
    return "BEGIN MEMORY.md\n" + "\n".join(lines) + "\nEND MEMORY.md"


def _draft_req(draft, *, run_id=None, cat_id="cat-t"):
    return host.MemoryTidyRequest(
        cat_id=cat_id,
        automation_id="tidy_up_turn",
        trigger="host_turn",
        idempotency_key=run_id,
        draft_text=draft,
    )


def _draft_service(memory_dir: Path, **kwargs):
    # Deterministic environment: llm_enabled=False and no generator injected.
    kwargs.setdefault("llm_enabled", False)
    kwargs.setdefault("protocol", "auto")
    return host.CatMemoryTidyService(memory_dir, **kwargs)


@pytest.fixture(autouse=True)
def _clean_tidy_env(monkeypatch):
    monkeypatch.delenv("CATS_MEMORY_TIDY_PROTOCOL", raising=False)
    monkeypatch.delenv("CATS_MEMORY_TIDY_MODE", raising=False)
    host._TIDY_ACTIVE_CATS.clear()
    yield
    host._TIDY_ACTIVE_CATS.clear()


def _multi_file_draft(memory_mod, files):
    keep_fact, move_fact = list(files.read_memory().facts)
    new_topic_fact = memory_mod.make_fact("New topic fact", "ext:newtopic")
    draft = (
        _memory_block([keep_fact.to_line()])
        + "\nBEGIN memory/preferences.md\n"
        + move_fact.to_line()
        + "\n"
        + new_topic_fact.to_line()
        + "\nEND memory/preferences.md\n"
        + "BEGIN REPLACED\n"
        + move_fact.to_line()
        + "\nEND REPLACED"
    )
    return draft, keep_fact, move_fact, new_topic_fact


# --------------------------------------------------------------------------- #
# Service: draft_text path
# --------------------------------------------------------------------------- #
def test_draft_block_applies_deterministic_without_generator_and_undo(tmp_path, monkeypatch):
    memory_mod, _ = _load_real_cats_modules(monkeypatch)
    memory_dir = tmp_path / "memory"
    files = _seed(memory_mod, memory_dir, ["Keep fact", "Move fact"])
    draft, keep_fact, move_fact, new_topic_fact = _multi_file_draft(memory_mod, files)
    baseline_memory_bytes = files.read_bytes("MEMORY.md")

    service = _draft_service(memory_dir)
    assert service.llm_enabled is False and service.generator is None
    result = service.run(_draft_req(draft, run_id="run-host-1"))

    assert result["ok"] is True, result
    assert result["applied"] is True
    assert result["status"] == "applied"
    assert result["protocol"] == "blocks"
    assert result["mode"] == "tidy_up"
    assert result["code"] is None and result["error"] is None

    # MEMORY.md / topic / archive all landed in the same compiled run.
    after = files.read_memory()
    assert [fact.fact_id for fact in after.facts] == [keep_fact.fact_id]
    topic_text = files.read_text("memory/preferences.md")
    assert move_fact.fact_id in topic_text and new_topic_fact.fact_id in topic_text
    archive_text = files.read_text("memory/archive.md")
    assert move_fact.to_line() in archive_text
    written_paths = [entry["path"] for entry in result["writes"]]
    assert "MEMORY.md" in written_paths
    assert "memory/preferences.md" in written_paths
    assert "memory/archive.md" in written_paths
    assert len(result["restore_targets"]) == 3
    assert result["ops_summary"] == {"remove": 0, "rewrite": 0, "file": 1, "add": 0}

    # Audit maps host run_id via idempotency_key and uses host_turn metadata.
    audit = _audit(memory_dir)
    run_rows = [row for row in audit if row.get("event") == "run"]
    assert len(run_rows) == 1
    row = run_rows[0]
    assert row["status"] == "applied"
    assert row["trigger"] == "host_turn"
    assert row["automation_id"] == "tidy_up_turn"
    assert row["idempotency_key"] == "run-host-1"
    assert row["run_id"] == result["run_id"]
    assert "idempotent_replay" not in result

    history = service.list_history("cat-t", limit=10)
    assert history and history[0]["protocol"] == "blocks"

    # Undo closure restores every touched file and removes newly created ones.
    undone = service.undo_last(cat_id="cat-t")
    assert undone["ok"] is True and undone["status"] == "undone", undone
    assert files.read_bytes("MEMORY.md") == baseline_memory_bytes
    assert not (memory_dir / "memory" / "preferences.md").exists()
    assert not (memory_dir / "memory" / "archive.md").exists()


def test_draft_unchanged_sentinel_zero_write_no_audit(tmp_path, monkeypatch):
    memory_mod, _ = _load_real_cats_modules(monkeypatch)
    memory_dir = tmp_path / "memory"
    _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    baseline = _snapshot(memory_dir)
    service = _draft_service(memory_dir)
    result = service.run(_draft_req("MEMORY.md unchanged", run_id="run-unchanged"))
    assert result["ok"] is True
    assert result["applied"] is False
    assert result["status"] == "unchanged"
    assert result["code"] == "memory_unchanged"
    assert result["writes"] == []
    assert _snapshot(memory_dir) == baseline
    assert _audit(memory_dir) == []


@pytest.mark.parametrize(
    ("draft", "expected_code"),
    [
        ("not a tidy reply at all", "tidyUpNoDraft"),
        ("BEGIN MEMORY.md\n- x\n", "tidyUpNoDraft"),
        ("END MEMORY.md\n- x", "tidyUpNoDraft"),
        ("BEGIN MEMORY.md\n# Title\nEND MEMORY.md", "tidyUpNotListLines"),
        ("BEGIN memory/Bad.md\n- x\nEND memory/Bad.md", "tidyUpBadTopic"),
        ("BEGIN memory/../start.md\n- x\nEND memory/../start.md", "tidyUpBadTopic"),
        ("MEMORY.md unchanged\nbut with extra text", "tidyUpNoDraft"),
        ("", "tidyUpNoDraft"),
        ("   \n\t  ", "tidyUpNoDraft"),
        ("x" * (host.TIDY_DRAFT_MAX_CHARS + 1), "tidyUpTooLong"),
        (12345, "tidyUpNoDraft"),
    ],
)
def test_draft_invalid_zero_write(tmp_path, monkeypatch, draft, expected_code):
    memory_mod, _ = _load_real_cats_modules(monkeypatch)
    memory_dir = tmp_path / "memory"
    _seed(memory_mod, memory_dir, ["User works in Wuhan", "User likes tea"])
    baseline = _snapshot(memory_dir)
    service = _draft_service(memory_dir)
    result = service.run(_draft_req(draft))
    assert result["ok"] is False
    assert result["applied"] is False
    assert result["status"] == "failed"
    assert result["code"] == expected_code, result
    assert result["failure_code"] == expected_code
    assert result["writes"] == []
    assert _snapshot(memory_dir) == baseline
    audit = _audit(memory_dir)
    assert len(audit) == 1 and audit[0]["status"] == "failed"
    assert audit[0]["trigger"] == "host_turn"
    assert audit[0]["automation_id"] == "tidy_up_turn"
    assert audit[0]["writes"] == []


def test_draft_error_text_never_echoes_draft_content(tmp_path, monkeypatch):
    memory_mod, _ = _load_real_cats_modules(monkeypatch)
    memory_dir = tmp_path / "memory"
    _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    baseline = _snapshot(memory_dir)
    draft = f"chat reply mentioning {SECRET} and Bearer abcdef123456"
    service = _draft_service(memory_dir)
    result = service.run(_draft_req(draft, run_id="run-redact"))
    assert result["ok"] is False and result["code"] == "tidyUpNoDraft"
    blob = json.dumps(result, ensure_ascii=False) + json.dumps(_audit(memory_dir), ensure_ascii=False)
    assert SECRET not in blob
    assert "Bearer abcdef123456" not in blob
    assert _snapshot(memory_dir) == baseline


def test_draft_idempotent_replay_same_run_id_no_second_write(tmp_path, monkeypatch):
    memory_mod, _ = _load_real_cats_modules(monkeypatch)
    memory_dir = tmp_path / "memory"
    files = _seed(memory_mod, memory_dir, ["User works in Wuhan", "User likes tea"])
    view = files.read_memory()
    first, second = view.facts
    added_one = memory_mod.make_fact("First added fact", "ext:one")
    added_two = memory_mod.make_fact("Another added fact", "ext:other")
    draft_a = _memory_block([first.to_line(), second.to_line(), added_one.to_line()])
    draft_b = _memory_block([first.to_line(), second.to_line(), added_one.to_line(), added_two.to_line()])
    service = _draft_service(memory_dir)
    first_result = service.run(_draft_req(draft_a, run_id="run-dup-1"))
    assert first_result["ok"] is True and first_result["applied"] is True
    assert first_result["ops_summary"] == {"remove": 0, "rewrite": 0, "file": 0, "add": 1}
    after_first = _snapshot(memory_dir)
    audit_after_first = _audit(memory_dir)
    assert len(audit_after_first) == 1

    # Same run_id with a different (valid) draft: replay, never a second write.
    replay = service.run(_draft_req(draft_b, run_id="run-dup-1"))
    assert replay["ok"] is True and replay["applied"] is True
    assert replay.get("idempotent_replay") is True
    assert replay["run_id"] == first_result["run_id"]
    assert replay["writes"] == first_result["writes"]
    assert replay["before_version"] == first_result["before_version"]
    assert replay["after_version"] == first_result["after_version"]
    assert _snapshot(memory_dir) == after_first
    assert len(_audit(memory_dir)) == len(audit_after_first)

    # A fresh run_id still applies normally.
    fresh = service.run(_draft_req(draft_b, run_id="run-dup-2"))
    assert fresh["ok"] is True and fresh["applied"] is True
    assert "idempotent_replay" not in fresh
    assert fresh["run_id"] != first_result["run_id"]
    assert _snapshot(memory_dir) != after_first
    assert len(_audit(memory_dir)) == 2


def test_draft_failed_run_is_not_deduped_and_can_be_retried(tmp_path, monkeypatch):
    memory_mod, _ = _load_real_cats_modules(monkeypatch)
    memory_dir = tmp_path / "memory"
    files = _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    fact = files.read_memory().facts[0]
    valid = _memory_block([fact.to_line(), memory_mod.make_fact("Retried fact", "ext:retry").to_line()])
    service = _draft_service(memory_dir)
    failed = service.run(_draft_req("prose only", run_id="run-retry"))
    assert failed["ok"] is False and failed["code"] == "tidyUpNoDraft"
    retried = service.run(_draft_req(valid, run_id="run-retry"))
    assert retried["ok"] is True and retried["applied"] is True
    assert "idempotent_replay" not in retried
    assert len([row for row in _audit(memory_dir) if row.get("status") == "applied"]) == 1


def test_non_draft_path_unchanged_when_draft_text_is_none(tmp_path, monkeypatch):
    memory_mod, _ = _load_real_cats_modules(monkeypatch)
    memory_dir = tmp_path / "memory"
    _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    service = _draft_service(memory_dir)
    disabled = service.run(
        host.MemoryTidyRequest(cat_id="cat-t", automation_id="auto-t", trigger="manual")
    )
    assert disabled["ok"] is False
    assert disabled["status"] == "disabled"
    assert disabled["code"] == "tidyUpCouldNotStart"


# --------------------------------------------------------------------------- #
# HTTP route: POST /api/cats/{cat_id}/tidy-up/draft
# --------------------------------------------------------------------------- #
def _route_harness(tmp_path, monkeypatch):
    tests_dir = str(Path(__file__).resolve().parent)
    if tests_dir not in sys.path:
        sys.path.insert(0, tests_dir)
    import test_cats_host as th

    wrapped, _app, conn, _chat_calls, data_dir = th._install_o2_app(monkeypatch, tmp_path)
    memory_mod, _tidy_mod = _load_real_cats_modules(monkeypatch)
    th.host._TIDY_ACTIVE_CATS.clear()
    monkeypatch.setenv("CATS_MEMORY_TIDY_MODE", "deterministic")
    monkeypatch.delenv("CATS_MEMORY_TIDY_PROTOCOL", raising=False)
    th.host._MEMORY_TIDY_GENERATOR = None
    return th, wrapped, conn, data_dir, memory_mod


def test_draft_route_applies_deterministic_dedupes_and_undoes(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    th, wrapped, conn, data_dir, memory_mod = _route_harness(tmp_path, monkeypatch)
    memory_dir = data_dir / "memory"
    files = _seed(memory_mod, memory_dir, ["User works in Wuhan", "User likes tea"])
    keep_fact, move_fact = list(files.read_memory().facts)
    new_topic_fact = memory_mod.make_fact("New topic fact", "ext:newtopic")
    draft = (
        _memory_block([keep_fact.to_line()])
        + "\nBEGIN memory/preferences.md\n"
        + move_fact.to_line()
        + "\n"
        + new_topic_fact.to_line()
        + "\nEND memory/preferences.md\n"
        + "BEGIN REPLACED\n"
        + move_fact.to_line()
        + "\nEND REPLACED"
    )
    client = TestClient(wrapped, raise_server_exceptions=False)
    try:
        payload = {
            "draft": draft,
            "run_id": "host-run-1",
            "session_id": "cats:cat-alpha:1",
            "extra_untrusted": f"ignored {SECRET}",
        }
        first = client.post("/api/cats/cat-alpha/tidy-up/draft", headers=th._O2_HEADERS, json=payload)
        assert first.status_code == 200, first.text
        body = first.json()
        assert body["ok"] is True and body["applied"] is True
        assert body["protocol"] == "blocks"
        assert body["audience"] == "scoped"
        assert body["run_id"].startswith("tidy_")
        assert body["code"] is None
        after_first = _snapshot(memory_dir)
        assert "memory/preferences.md" in after_first and "memory/archive.md" in after_first

        audit = _audit(memory_dir)
        assert len(audit) == 1
        assert audit[0]["trigger"] == "host_turn"
        assert audit[0]["automation_id"] == "tidy_up_turn"
        assert audit[0]["idempotency_key"] == "host-run-1"
        audit_blob = json.dumps(audit, ensure_ascii=False)
        assert SECRET not in audit_blob
        assert "extra_untrusted" not in audit_blob
        assert "cats:cat-alpha:1" not in audit_blob

        # Same run_id again (even with another draft) replays without writing.
        replay = client.post(
            "/api/cats/cat-alpha/tidy-up/draft",
            headers=th._O2_HEADERS,
            json={"draft": "MEMORY.md unchanged", "run_id": "host-run-1"},
        )
        assert replay.status_code == 200, replay.text
        assert replay.json()["applied"] is True
        assert replay.json().get("idempotent_replay") is True
        assert replay.json()["run_id"] == body["run_id"]
        assert _snapshot(memory_dir) == after_first
        assert len(_audit(memory_dir)) == 1

        runs = client.get("/api/cats/cat-alpha/tidy-up/runs", headers=th._O2_HEADERS).json()
        assert runs["count"] == 1 and runs["runs"][0]["undoable"] is True

        undone = client.post("/api/cats/cat-alpha/tidy-up/undo", headers=th._O2_HEADERS, json={})
        assert undone.status_code == 200, undone.text
        assert undone.json()["status"] == "undone"
        assert not (memory_dir / "memory" / "preferences.md").exists()
        assert not (memory_dir / "memory" / "archive.md").exists()
    finally:
        th.host._MEMORY_TIDY_GENERATOR = None
        th.host._TIDY_ACTIVE_CATS.clear()
        conn.close()


def test_draft_route_invalid_draft_returns_http_200_with_tidy_code(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    th, wrapped, conn, data_dir, memory_mod = _route_harness(tmp_path, monkeypatch)
    memory_dir = data_dir / "memory"
    _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    baseline = _snapshot(memory_dir)
    client = TestClient(wrapped, raise_server_exceptions=False)
    cases = [
        ("", "tidyUpNoDraft"),
        ("   \n ", "tidyUpNoDraft"),
        (f"no markers {SECRET}", "tidyUpNoDraft"),
        ("BEGIN MEMORY.md\n# heading\nEND MEMORY.md", "tidyUpNotListLines"),
        ("BEGIN memory/Bad.md\n- x\nEND memory/Bad.md", "tidyUpBadTopic"),
    ]
    try:
        for draft, expected in cases:
            resp = client.post(
                "/api/cats/cat-alpha/tidy-up/draft",
                headers=th._O2_HEADERS,
                json={"draft": draft, "run_id": f"run-{expected}"},
            )
            assert resp.status_code == 200, (draft, resp.text)
            body = resp.json()
            assert body["ok"] is False and body["applied"] is False
            assert body["code"] == expected, (draft, body)
            assert body["failure_code"] == expected
            assert body["writes"] == []
            assert body["audience"] == "scoped"
            assert SECRET not in resp.text
            assert _snapshot(memory_dir) == baseline
        audit_blob = json.dumps(_audit(memory_dir), ensure_ascii=False)
        assert SECRET not in audit_blob
        assert all(row["status"] == "failed" and row["writes"] == [] for row in _audit(memory_dir))
    finally:
        th.host._TIDY_ACTIVE_CATS.clear()
        conn.close()


@pytest.mark.parametrize(
    ("raw_body", "content_type"),
    [
        (None, None),
        (b"[]", "application/json"),
        (b'"just a string"', "application/json"),
        (b"{}", "application/json"),
        (b'{"draft": 123}', "application/json"),
        (b'{"draft": null}', "application/json"),
        (json.dumps({"draft": "x" * (host.TIDY_DRAFT_MAX_CHARS + 1)}).encode(), "application/json"),
        (b'{"draft": "MEMORY.md unchanged", "run_id": 5}', "application/json"),
        (b'{"draft": "MEMORY.md unchanged", "run_id": ""}', "application/json"),
        (b'{"draft": "MEMORY.md unchanged", "run_id": "   "}', "application/json"),
        (b'{"draft": "MEMORY.md unchanged", "run_id": "bad\\nid"}', "application/json"),
        (b'{"draft": "MEMORY.md unchanged", "session_id": 7}', "application/json"),
    ],
)
def test_draft_route_400_invalid_body_zero_write(tmp_path, monkeypatch, raw_body, content_type):
    from fastapi.testclient import TestClient

    th, wrapped, conn, data_dir, memory_mod = _route_harness(tmp_path, monkeypatch)
    memory_dir = data_dir / "memory"
    _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    baseline = _snapshot(memory_dir)
    client = TestClient(wrapped, raise_server_exceptions=False)
    try:
        headers = dict(th._O2_HEADERS)
        if content_type:
            headers["Content-Type"] = content_type
        if raw_body is None:
            resp = client.post("/api/cats/cat-alpha/tidy-up/draft", headers=headers)
        else:
            resp = client.post("/api/cats/cat-alpha/tidy-up/draft", headers=headers, content=raw_body)
        assert resp.status_code == 400, (raw_body, resp.status_code, resp.text)
        assert resp.json()["error"]["code"] == "invalid_request"
        assert _snapshot(memory_dir) == baseline
        assert _audit(memory_dir) == []
    finally:
        th.host._TIDY_ACTIVE_CATS.clear()
        conn.close()


def test_draft_route_403_non_owner_audience_zero_write(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    th, wrapped, conn, data_dir, memory_mod = _route_harness(tmp_path, monkeypatch)
    memory_dir = data_dir / "memory"
    files = _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    fact = files.read_memory().facts[0]
    draft = _memory_block([fact.to_line(), memory_mod.make_fact("Should not land", "ext:nope").to_line()])
    baseline = _snapshot(memory_dir)
    client = TestClient(wrapped, raise_server_exceptions=False)
    routes_mod = sys.modules["cats.routes_runtime"]
    original = routes_mod._owner_session
    try:
        for session in (
            SimpleNamespace(issuer="member:m1", acts_for="member:m1"),
            SimpleNamespace(issuer="anyone", acts_for="anyone"),
            SimpleNamespace(issuer="owner", acts_for="owner", is_owner=False),
        ):
            routes_mod._owner_session = lambda request, s=session: s
            denied = client.post(
                "/api/cats/cat-alpha/tidy-up/draft",
                headers=th._O2_HEADERS,
                json={"draft": draft, "run_id": "run-denied"},
            )
            assert denied.status_code == 403, denied.text
            assert denied.json()["error"]["code"] == "RPC_REFUSED"
            assert _snapshot(memory_dir) == baseline
            assert _audit(memory_dir) == []

        # Owner session is accepted after the denials.
        routes_mod._owner_session = lambda request: SimpleNamespace(issuer="owner", acts_for="owner")
        allowed = client.post(
            "/api/cats/cat-alpha/tidy-up/draft",
            headers=th._O2_HEADERS,
            json={"draft": draft, "run_id": "run-allowed"},
        )
        assert allowed.status_code == 200, allowed.text
        assert allowed.json()["ok"] is True and allowed.json()["applied"] is True
    finally:
        routes_mod._owner_session = original
        th.host._TIDY_ACTIVE_CATS.clear()
        conn.close()


def test_draft_route_service_exception_is_mapped_and_redacted(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    th, wrapped, conn, data_dir, memory_mod = _route_harness(tmp_path, monkeypatch)
    memory_dir = data_dir / "memory"
    _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    client = TestClient(wrapped, raise_server_exceptions=False)

    class _BoomService(th.host.CatMemoryTidyService):
        def run(self, request):  # noqa: D102
            raise RuntimeError(f"boom {SECRET} Bearer abcdef123456 /home/owner/secret.txt")

    original_cls = th.host.CatMemoryTidyService
    th.host.CatMemoryTidyService = _BoomService
    try:
        resp = client.post(
            "/api/cats/cat-alpha/tidy-up/draft",
            headers=th._O2_HEADERS,
            json={"draft": "MEMORY.md unchanged", "run_id": "run-boom"},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["ok"] is False and body["status"] == "failed"
        assert body["code"] == "tidyUpNotApplied"
        assert body["failure_code"] == "tidyUpNotApplied"
        assert body["error"]["detail_code"] == "RuntimeError"
        assert body["audience"] == "scoped"
        assert SECRET not in resp.text
        assert "Bearer abcdef123456" not in resp.text
        assert "/home/owner" not in resp.text
        assert _audit(memory_dir) == []
    finally:
        th.host.CatMemoryTidyService = original_cls
        th.host._TIDY_ACTIVE_CATS.clear()
        conn.close()


def test_draft_route_busy_returns_could_not_start(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    th, wrapped, conn, data_dir, memory_mod = _route_harness(tmp_path, monkeypatch)
    memory_dir = data_dir / "memory"
    _seed(memory_mod, memory_dir, ["User works in Wuhan"])
    baseline = _snapshot(memory_dir)
    client = TestClient(wrapped, raise_server_exceptions=False)
    th.host._TIDY_ACTIVE_CATS.add("cat-alpha")
    try:
        busy = client.post(
            "/api/cats/cat-alpha/tidy-up/draft",
            headers=th._O2_HEADERS,
            json={"draft": "MEMORY.md unchanged", "run_id": "run-busy"},
        )
        assert busy.status_code == 200, busy.text
        body = busy.json()
        assert body["ok"] is False and body["applied"] is False
        assert body["code"] == "tidyUpCouldNotStart"
        assert body["failure_code"] == "tidyUpCouldNotStart"
        assert body["error"]["kind"] == "tidy_busy"
        assert body["error"]["detail_code"] == "tidy_busy"
        assert body["audience"] == "scoped"
        assert _snapshot(memory_dir) == baseline
        assert _audit(memory_dir) == []
    finally:
        th.host._TIDY_ACTIVE_CATS.clear()

    # After the active marker is dropped, the same Cat accepts a draft again.
    try:
        ok = client.post(
            "/api/cats/cat-alpha/tidy-up/draft",
            headers=th._O2_HEADERS,
            json={"draft": "MEMORY.md unchanged", "run_id": "run-busy"},
        )
        assert ok.status_code == 200 and ok.json()["status"] == "unchanged"
    finally:
        th.host._TIDY_ACTIVE_CATS.clear()
        conn.close()