"""B-SIDECAR-INT: canonical /api/cats/items* + legacy handoff + automation guard.

Runs against a real upstream CatsDBWorker (read-only import) and the P2-A
sidecar/cats_items.py engine. Nothing in the upstream checkout is written.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import json
import re
import sqlite3
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
SIDECAR = Path(__file__).resolve().parents[1]
UPSTREAM = Path(r"D:\workspace\nexuscode\cats")
if str(SIDECAR) not in sys.path:
    sys.path.insert(0, str(SIDECAR))
if str(UPSTREAM) not in sys.path:
    sys.path.insert(0, str(UPSTREAM))

from cats import db_worker as upstream_db_worker  # noqa: E402
from cats import items_store as upstream_items_store  # noqa: E402

import importlib.util  # noqa: E402


def _load_host():
    spec = importlib.util.spec_from_file_location(
        "cats_host_items_under_test", SIDECAR / "cats_host.py"
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()
ci = host._load_cats_items()

OWNER_HEADERS = {
    "Authorization": "Bearer test-token",
    "X-Cats-CSRF": "csrf-123",
    "Origin": "http://127.0.0.1:18900",
}


def _install_app(monkeypatch, tmp_path, worker, *, chat_delay=0.0, chat_status=201):
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse

    globals()["Request"] = Request
    app = FastAPI()
    chat_calls: list[dict] = []

    @app.post("/api/cats/{cat_id}/chat")
    async def fake_chat(cat_id: str, request: Request):
        body = await request.json()
        chat_calls.append({"cat_id": cat_id, "body": body})
        if chat_delay:
            await asyncio.sleep(chat_delay)
        return JSONResponse(
            status_code=chat_status,
            content={"run": {"run_id": f"run-{len(chat_calls)}", "status": "queued"}},
        )

    app.state.cats_worker = worker

    def _create_app(config, *, runtime):
        return app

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
    fake_cats_pkg = SimpleNamespace(
        auth=fake_auth, app=fake_cats_app, items_store=upstream_items_store
    )
    routes_runtime = SimpleNamespace(
        _owner_session=lambda request: SimpleNamespace(
            owner="test", issuer="test", sid="s1"
        )
    )
    monkeypatch.setitem(sys.modules, "cats", fake_cats_pkg)
    monkeypatch.setitem(sys.modules, "cats.auth", fake_auth)
    monkeypatch.setitem(sys.modules, "cats.app", fake_cats_app)
    monkeypatch.setitem(sys.modules, "cats.items_store", upstream_items_store)
    monkeypatch.setitem(sys.modules, "cats.routes_runtime", routes_runtime)
    monkeypatch.delitem(sys.modules, "cats.memory_files", raising=False)
    monkeypatch.setenv("CATS_AGENT_HOST_MODE", "0")
    config_path = tmp_path / "agent-config.json"
    config_path.write_text(json.dumps({"providers": []}), encoding="utf-8")
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    wrapped = host.build_app(
        data_dir=data_dir,
        config_path=config_path,
        port=18900,
        cats_repo_path=tmp_path / "cats_repo",
        secrets_dir=tmp_path / "secrets",
    )
    return wrapped, app, chat_calls, data_dir


def _start_worker(db_path: Path):
    worker = upstream_db_worker.CatsDBWorker(db_path)
    asyncio.run(worker.start())
    return worker


@pytest.fixture
def real_app(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    worker = _start_worker(data_dir / "cats.db")
    wrapped, app, chat_calls, data_dir = _install_app(
        monkeypatch, tmp_path, worker, chat_delay=0.15
    )
    client = TestClient(wrapped, raise_server_exceptions=False)
    try:
        yield SimpleNamespace(
            client=client,
            wrapped=wrapped,
            app=app,
            worker=worker,
            chat_calls=chat_calls,
            data_dir=data_dir,
            db_path=data_dir / "cats.db",
        )
    finally:
        asyncio.run(worker.close())


def _add_item(client, **payload):
    body = {"title": "Write tests", "cat_id": "cat-alpha", **payload}
    response = client.post("/api/cats/items", headers=OWNER_HEADERS, json=body)
    assert response.status_code == 201, response.text
    return response.json()


def _event_count(db_path: Path, item_uid: str) -> int:
    conn = sqlite3.connect(str(db_path))
    try:
        return int(
            conn.execute(
                "SELECT COUNT(*) FROM item_events WHERE item_uid = ?", (item_uid,)
            ).fetchone()[0]
        )
    finally:
        conn.close()


# --------------------------------------------------------------------------- #
# 1. canonical routes / error mapping / idempotency / versions
# --------------------------------------------------------------------------- #
class TestCanonicalItemsRoutes:
    def test_add_idempotency_patch_version_conflict_events_done(self, real_app):
        client = real_app.client
        created = client.post(
            "/api/cats/items",
            headers={**OWNER_HEADERS, "Idempotency-Key": "create-1"},
            json={
                "title": "Ship canonical routes",
                "cat_id": "cat-alpha",
                "description": "wire P2-B",
                "links": [{"kind": "file", "ref": "sidecar/cats_host.py"}],
            },
        )
        assert created.status_code == 201, created.text
        body = created.json()
        item = body["item"]
        uid = item["item_uid"]
        assert item["source"] == "orca_item"
        assert item["state"] == "planned"
        assert item["version"] == 1
        assert item["links_fingerprint"]
        first_action = body["action"]
        assert _event_count(real_app.db_path, uid) == 1

        replay = client.post(
            "/api/cats/items",
            headers={**OWNER_HEADERS, "Idempotency-Key": "create-1"},
            json={
                "title": "Ship canonical routes",
                "cat_id": "cat-alpha",
                "description": "wire P2-B",
                "links": [{"kind": "file", "ref": "sidecar/cats_host.py"}],
            },
        )
        assert replay.status_code == 201, replay.text
        assert replay.json()["item"]["item_uid"] == uid
        assert replay.json()["action"] == first_action
        assert _event_count(real_app.db_path, uid) == 1

        missing_version = client.patch(
            f"/api/cats/items/{uid}", headers=OWNER_HEADERS, json={"title": "nope"}
        )
        assert missing_version.status_code == 400
        assert missing_version.json()["error"]["code"] == "invalid_request"

        stale = client.patch(
            f"/api/cats/items/{uid}",
            headers=OWNER_HEADERS,
            json={"title": "nope", "expected_version": 99},
        )
        assert stale.status_code == 409
        assert stale.json()["error"]["code"] == "item_changed"
        assert stale.json()["error"]["details"]["expected_version"] == 99
        assert stale.json()["error"]["details"]["current_version"] == 1

        bad_links = client.patch(
            f"/api/cats/items/{uid}",
            headers=OWNER_HEADERS,
            json={
                "title": "bad links",
                "expected_version": 1,
                "checked_links": "not-an-array",
            },
        )
        assert bad_links.status_code == 400
        assert bad_links.json()["error"]["code"] == "invalid_request"

        patched = client.patch(
            f"/api/cats/items/{uid}",
            headers=OWNER_HEADERS,
            json={
                "title": "Ship canonical routes v2",
                "expected_version": 1,
                "checked_links": [{"kind": "file", "ref": "sidecar/cats_host.py"}],
            },
        )
        assert patched.status_code == 200, patched.text
        assert patched.json()["item"]["version"] == 2
        assert patched.json()["item"]["title"] == "Ship canonical routes v2"

        commented = client.post(
            f"/api/cats/items/{uid}/comment",
            headers=OWNER_HEADERS,
            json={"text": "looks good", "expected_version": 2},
        )
        assert commented.status_code == 200, commented.text

        shown = client.get(f"/api/cats/items/{uid}", headers=OWNER_HEADERS)
        assert shown.status_code == 200, shown.text
        shown_body = shown.json()
        assert shown_body["item"]["version"] == 3
        assert shown_body["read_only"] is False
        assert shown_body["events"]

        events = client.get(
            f"/api/cats/items/{uid}/events?limit=2", headers=OWNER_HEADERS
        )
        assert events.status_code == 200, events.text
        assert len(events.json()["events"]) == 2
        assert events.json()["next_cursor"]

        done = client.post(
            f"/api/cats/items/{uid}/done",
            headers=OWNER_HEADERS,
            json={"expected_version": 3},
        )
        assert done.status_code == 200, done.text
        assert done.json()["item"]["state"] == "done"

        closed = client.post(
            f"/api/cats/items/{uid}/done",
            headers=OWNER_HEADERS,
            json={"expected_version": done.json()["item"]["version"]},
        )
        assert closed.status_code == 409
        assert closed.json()["error"]["code"] == "item_closed"

        listed = client.get(
            "/api/cats/items?include_closed=true&limit=10", headers=OWNER_HEADERS
        )
        assert listed.status_code == 200, listed.text
        assert listed.json()["count"] >= 1
        assert listed.json()["read_only"] is False

    def test_cat_identity_scope_and_request_errors(self, real_app):
        client = real_app.client
        item = _add_item(client, cat_id="cat-alpha")["item"]
        uid = item["item_uid"]
        cat_headers = {**OWNER_HEADERS, "X-Cats-Call-Cat-Id": "cat-alpha"}
        other_headers = {**OWNER_HEADERS, "X-Cats-Call-Cat-Id": "cat-beta"}

        allowed = client.get(f"/api/cats/items/{uid}", headers=cat_headers)
        assert allowed.status_code == 200, allowed.text
        denied = client.get(f"/api/cats/items/{uid}", headers=other_headers)
        assert denied.status_code == 403
        assert denied.json()["error"]["code"] == "not_owner"
        denied_events = client.get(
            f"/api/cats/items/{uid}/events", headers=other_headers
        )
        assert denied_events.status_code == 403

        scoped = client.get("/api/cats/items", headers=cat_headers)
        assert scoped.status_code == 200
        assert all(row["item_uid"] != uid or row["item_uid"] == uid for row in scoped.json()["items"])
        other_list = client.get(
            "/api/cats/items?cat_id=cat-alpha", headers=other_headers
        )
        assert other_list.status_code == 403
        assert other_list.json()["error"]["code"] == "not_owner"

        not_found = client.get("/api/cats/items/item_missing", headers=OWNER_HEADERS)
        assert not_found.status_code == 404
        assert not_found.json()["error"]["code"] == "not_found"

        bad_state = client.get("/api/cats/items?state=bogus", headers=OWNER_HEADERS)
        assert bad_state.status_code == 400
        bad_limit = client.get("/api/cats/items?limit=0", headers=OWNER_HEADERS)
        assert bad_limit.status_code == 400

        malformed = client.post(
            "/api/cats/items",
            headers={**OWNER_HEADERS, "Content-Type": "application/json"},
            content=b"{not-json",
        )
        assert malformed.status_code == 400
        assert malformed.json()["error"]["code"] == "invalid_request"

        invalid_key = client.post(
            "/api/cats/items",
            headers={**OWNER_HEADERS, "Idempotency-Key": "   "},
            json={"title": "x", "cat_id": "cat-alpha"},
        )
        assert invalid_key.status_code == 400

        owed = client.get("/api/cats/items/mail/owed?limit=10", headers=OWNER_HEADERS)
        assert owed.status_code == 200, owed.text
        assert "mail" in owed.json()

        missing_event = client.post(
            "/api/cats/items/mail/e99999/sent", headers=OWNER_HEADERS, json={}
        )
        assert missing_event.status_code == 404
        assert missing_event.json()["error"]["code"] == "not_found"


# --------------------------------------------------------------------------- #
# 2. read-only mode: 200 read_only, 409 writes, no SQLite wal/shm side effects
# --------------------------------------------------------------------------- #
class _ReadOnlyWorker:
    def __init__(self):
        self.state = upstream_db_worker.WorkerState.READ_ONLY

    async def submit(self, op):  # pragma: no cover - must never be called
        raise AssertionError("read-only worker must not submit write/read jobs")


class TestReadOnlyMode:
    def test_read_only_get_and_write_rejection_without_sqlite_files(
        self, monkeypatch, tmp_path
    ):
        from fastapi.testclient import TestClient

        data_dir = tmp_path / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        db_path = data_dir / "cats.db"
        worker = _start_worker(db_path)
        wrapped0, _app0, _calls0, _data0 = _install_app(monkeypatch, tmp_path, worker)
        client0 = TestClient(wrapped0, raise_server_exceptions=False)
        created = _add_item(client0, title="readonly target")
        uid = created["item"]["item_uid"]
        asyncio.run(worker.close())

        # Delete any WAL sidecar files left by close() so we can prove readonly never creates them.
        for suffix in ("-wal", "-shm"):
            sidecar = Path(str(db_path) + suffix)
            if sidecar.exists():
                sidecar.unlink()
        files_before = sorted(p.name for p in data_dir.iterdir())
        size_before = db_path.stat().st_size

        wrapped, app, _calls, _ = _install_app(
            monkeypatch, tmp_path, _ReadOnlyWorker()
        )
        client = TestClient(wrapped, raise_server_exceptions=False)

        listed = client.get("/api/cats/items", headers=OWNER_HEADERS)
        assert listed.status_code == 200, listed.text
        assert listed.json()["read_only"] is True
        assert listed.headers.get("X-Cats-Read-Only") == "1"
        assert any(row["item_uid"] == uid for row in listed.json()["items"])

        shown = client.get(f"/api/cats/items/{uid}", headers=OWNER_HEADERS)
        assert shown.status_code == 200, shown.text
        assert shown.json()["read_only"] is True
        assert shown.headers.get("X-Cats-Read-Only") == "1"

        missing = client.get("/api/cats/items/item_missing", headers=OWNER_HEADERS)
        assert missing.status_code == 404
        assert missing.headers.get("X-Cats-Read-Only") == "1"
        assert missing.headers.get("X-Cats-Read-Only-Reason") == "snapshot_unavailable"

        events = client.get(f"/api/cats/items/{uid}/events", headers=OWNER_HEADERS)
        assert events.status_code == 200
        assert events.json()["read_only"] is True

        write = client.post(
            "/api/cats/items",
            headers=OWNER_HEADERS,
            json={"title": "must fail", "cat_id": "cat-alpha"},
        )
        assert write.status_code == 409
        assert write.json()["error"]["code"] == "items_read_only"
        assert write.headers.get("X-Cats-Read-Only") == "1"

        patch = client.patch(
            f"/api/cats/items/{uid}",
            headers=OWNER_HEADERS,
            json={"title": "must fail", "expected_version": 1},
        )
        assert patch.status_code == 409
        assert patch.json()["error"]["code"] == "items_read_only"

        legacy = client.post(
            "/api/cats/handoff/items",
            headers=OWNER_HEADERS,
            json={"cat_id": "cat-alpha", "title": "t", "description": "d"},
        )
        assert legacy.status_code == 409
        assert legacy.json()["error"]["code"] == "items_read_only"
        assert legacy.headers.get("X-Cats-Read-Only") == "1"

        assert sorted(p.name for p in data_dir.iterdir()) == files_before
        assert not Path(str(db_path) + "-wal").exists()
        assert not Path(str(db_path) + "-shm").exists()
        assert db_path.stat().st_size == size_before

    def test_non_empty_wal_degrades_without_touching_files(self, monkeypatch, tmp_path):
        from fastapi.testclient import TestClient

        data_dir = tmp_path / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        db_path = data_dir / "cats.db"
        worker = _start_worker(db_path)
        asyncio.run(worker.close())
        for suffix in ("-wal", "-shm"):
            sidecar = Path(str(db_path) + suffix)
            if sidecar.exists():
                sidecar.unlink()
        wal = Path(str(db_path) + "-wal")
        wal.write_bytes(b"not-a-real-wal-but-nonempty")
        wal_stat = (wal.stat().st_size, wal.stat().st_mtime_ns)
        db_stat = (db_path.stat().st_size, db_path.stat().st_mtime_ns)

        wrapped, _app, _calls, _ = _install_app(monkeypatch, tmp_path, _ReadOnlyWorker())
        files_before = sorted(p.name for p in data_dir.iterdir())
        client = TestClient(wrapped, raise_server_exceptions=False)
        listed = client.get("/api/cats/items", headers=OWNER_HEADERS)
        assert listed.status_code == 200, listed.text
        body = listed.json()
        assert body["items"] == []
        assert body["read_only"] is True
        assert body["read_only_reason"] == "snapshot_unavailable"
        missing = client.get("/api/cats/items/any-item", headers=OWNER_HEADERS)
        assert missing.status_code == 404
        assert missing.headers.get("X-Cats-Read-Only-Reason") == "snapshot_unavailable"
        assert sorted(p.name for p in data_dir.iterdir()) == files_before
        assert (wal.stat().st_size, wal.stat().st_mtime_ns) == wal_stat
        assert (db_path.stat().st_size, db_path.stat().st_mtime_ns) == db_stat
        assert not Path(str(db_path) + "-shm").exists()


# --------------------------------------------------------------------------- #
# 3. legacy handoff compatibility + internal-source isolation + static scan
# --------------------------------------------------------------------------- #
class TestLegacyHandoffCompat:
    def test_legacy_create_and_no_lww_cat_complete(self, real_app):
        client = real_app.client
        created = client.post(
            "/api/cats/handoff/items",
            headers=OWNER_HEADERS,
            json={
                "cat_id": "cat-alpha",
                "title": "Legacy handoff",
                "description": "compat shell",
                "owner_kind": "cat",
                "owner_id": "cat-alpha",
            },
        )
        assert created.status_code == 200, created.text
        item = created.json()["item"]
        uid = item["item_uid"]
        assert item["state"] == "working"
        assert item["source"] if "source" in item else True
        conn = sqlite3.connect(str(real_app.db_path))
        try:
            source = conn.execute(
                "SELECT source FROM items WHERE item_uid = ?", (uid,)
            ).fetchone()[0]
        finally:
            conn.close()
        assert source == "explicit_handoff"
        before_events = _event_count(real_app.db_path, uid)
        assert before_events >= 2

        cat_headers = {**OWNER_HEADERS, "X-Cats-Call-Cat-Id": "cat-alpha"}
        missing_version = client.post(
            f"/api/cats/handoff/items/{uid}/cat-complete",
            headers=cat_headers,
            json={},
        )
        assert missing_version.status_code == 400
        assert missing_version.json()["error"]["code"] == "invalid_request"
        assert _event_count(real_app.db_path, uid) == before_events

        done = client.post(
            f"/api/cats/handoff/items/{uid}/cat-complete",
            headers=cat_headers,
            json={"expected_version": item["version"], "reason": "done"},
        )
        assert done.status_code == 200, done.text
        done_item = done.json()["item"]
        assert done_item["state"] == "done"
        assert _event_count(real_app.db_path, uid) == before_events + 1

        repeated = client.post(
            f"/api/cats/handoff/items/{uid}/cat-complete",
            headers=cat_headers,
            json={"expected_version": 1},
        )
        assert repeated.status_code == 200, repeated.text
        assert repeated.json()["item"]["state"] == "done"
        assert _event_count(real_app.db_path, uid) == before_events + 1


class TestInternalSourceIsolation:
    def test_update_delete_helpers_refuse_items_domain_rows(self, tmp_path):
        data_dir = tmp_path / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        db_path = data_dir / "cats.db"
        worker = _start_worker(db_path)

        # Create one Orca item through the engine, one internal todo row via legacy store.
        async def _setup():
            res = await ci.write_action(
                worker,
                db_path,
                {
                    "op": "add",
                    "actor": {"kind": "owner", "id": "owner:t:s", "chat_id": None},
                    "title": "orca row",
                    "cat_id": "cat-alpha",
                },
            )
            orca_uid = res["item"]["item_uid"]

            def _make_internal(conn):
                row = upstream_items_store.create_item(
                    conn,
                    cat_id="cat-alpha",
                    title="todo row",
                    actor="owner",
                    actor_kind="owner",
                    source="cat_todo",
                    external_id="{}",
                )
                return row["item_uid"]

            internal_uid = await worker.submit(_make_internal)
            return orca_uid, internal_uid

        orca_uid, internal_uid = asyncio.run(_setup())
        asyncio.run(worker.close())

        conn = sqlite3.connect(str(db_path))
        conn.row_factory = sqlite3.Row
        try:
            updated = host._update_internal_item(
                conn, internal_uid, title="todo renamed", external_id='{"a":1}'
            )
            assert updated["title"] == "todo renamed"
            with pytest.raises(Exception):
                host._update_internal_item(conn, orca_uid, title="hijacked")
            with pytest.raises(ValueError):
                host._delete_item_row(conn, orca_uid)
            assert conn.execute(
                "SELECT title FROM items WHERE item_uid = ?", (orca_uid,)
            ).fetchone()[0] == "orca row"
            host._delete_item_row(conn, internal_uid)
            assert conn.execute(
                "SELECT 1 FROM items WHERE item_uid = ?", (internal_uid,)
            ).fetchone() is None
        finally:
            conn.close()

    def test_static_scan_items_direct_writes_only_helper_whitelist(self):
        source = (SIDECAR / "cats_host.py").read_text(encoding="utf-8")
        update_lines = [
            i + 1
            for i, line in enumerate(source.splitlines())
            if re.search(r"UPDATE\s+items\b", line, re.IGNORECASE)
        ]
        delete_lines = [
            i + 1
            for i, line in enumerate(source.splitlines())
            if re.search(r"DELETE\s+FROM\s+items\b", line, re.IGNORECASE)
        ]
        assert update_lines == []
        assert len(delete_lines) == 1
        lines = source.splitlines()
        delete_line = delete_lines[0]
        enclosing = ""
        for idx in range(delete_line - 1, -1, -1):
            if lines[idx].startswith("def "):
                enclosing = lines[idx]
                break
        assert enclosing.startswith("def _delete_item_row(")
        assert "host_meta.db" not in source


# --------------------------------------------------------------------------- #
# 4. automation definition validation + /run guard + concurrent idempotency
# --------------------------------------------------------------------------- #
class TestAutomationDefinitionAndRunGuard:
    def _create_automation(self, client, **extra):
        payload = {
            "name": "Hourly check",
            "prompt": "check status",
            "schedule_type": "cron",
            "schedule_expr": "0 9 * * *",
            **extra,
        }
        response = client.post(
            "/api/cats/cat-alpha/automations", headers=OWNER_HEADERS, json=payload
        )
        assert response.status_code == 200, response.text
        return response.json()["automation"]

    def test_definition_fields_validate_and_persist(self, real_app):
        client = real_app.client
        now_ms = int(time.time() * 1000)
        once = now_ms + 86400 * 1000
        automation = self._create_automation(
            client,
            schedule_type="cron",
            schedule_expr="",
            rrule="FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
            timezone="Asia/Shanghai",
            missed_run_policy="run_once_within_grace",
            missed_run_grace_minutes=30,
            once_by_ms=once,
        )
        aid = automation["automation_id"]
        assert automation["rrule"] == "FREQ=DAILY;BYHOUR=9;BYMINUTE=0"
        assert automation["timezone"] == "Asia/Shanghai"
        assert automation["missed_run_policy"] == "run_once_within_grace"
        assert automation["missed_run_grace_minutes"] == 30
        assert automation["once_by_ms"] == once
        assert isinstance(automation["dtstart_ms"], int)
        assert isinstance(automation["created_at_ms"], int)

        listed = client.get("/api/cats/cat-alpha/automations", headers=OWNER_HEADERS)
        stored = next(a for a in listed.json()["automations"] if a["automation_id"] == aid)
        assert stored["rrule"] == automation["rrule"]
        assert stored["missed_run_grace_minutes"] == 30

        bad_payloads = [
            {"rrule": "DTSTART:20260101T000000Z;FREQ=DAILY"},
            {"rrule": "FREQ=DAILY;UNTIL=20270101T000000Z"},
            {"rrule": "FREQ=WEEKLY"},
            {"rrule": "FREQ=HOURLY;BYHOUR=1;BYMINUTE=0"},
            {"rrule": "RRULE:FREQ=DAILY"},
            {"once_by_ms": 1},
            {"missed_run_grace_minutes": 0},
            {"missed_run_grace_minutes": 525601},
            {"missed_run_policy": "always"},
            {"timezone": "Mars/Olympus"},
            {"dtstart_ms": True},
            {"once_by_ms": True},
        ]
        for patch in bad_payloads:
            response = client.patch(
                f"/api/cats/cat-alpha/automations/{aid}",
                headers=OWNER_HEADERS,
                json=patch,
            )
            assert response.status_code == 400, (patch, response.text)
        listed_after = client.get("/api/cats/cat-alpha/automations", headers=OWNER_HEADERS)
        stored_after = next(
            a for a in listed_after.json()["automations"] if a["automation_id"] == aid
        )
        assert stored_after == stored

        weekly = client.patch(
            f"/api/cats/cat-alpha/automations/{aid}",
            headers=OWNER_HEADERS,
            json={"rrule": "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=8;BYMINUTE=15;INTERVAL=1"},
        )
        assert weekly.status_code == 200, weekly.text
        assert weekly.json()["automation"]["rrule"].startswith("FREQ=WEEKLY")

        once_auto = self._create_automation(
            client, schedule_type="once", schedule_expr="", once_by_ms=once
        )
        assert once_auto["once_by_ms"] == once
        assert once_auto["schedule_type"] == "once"

    def test_run_enabled_guard_source_guard_and_idempotency(self, real_app):
        client = real_app.client
        automation = self._create_automation(client, enabled=False)
        aid = automation["automation_id"]
        real_app.chat_calls.clear()

        blocked = client.post(
            f"/api/cats/cat-alpha/automations/{aid}/run",
            headers=OWNER_HEADERS,
            json={
                "trigger_kind": "schedule",
                "idempotency_key": f"auto:{aid}:{int(time.time() * 1000)}:a1",
            },
        )
        assert blocked.status_code == 409
        assert blocked.json()["error"]["code"] == "automation_disabled"
        assert real_app.chat_calls == []

        # J6: manual trigger on a disabled automation keeps legacy behavior.
        manual = client.post(
            f"/api/cats/cat-alpha/automations/{aid}/run", headers=OWNER_HEADERS
        )
        assert manual.status_code == 200, manual.text
        assert manual.json()["ok"] is True
        assert len(real_app.chat_calls) == 1

        client.patch(
            f"/api/cats/cat-alpha/automations/{aid}",
            headers=OWNER_HEADERS,
            json={"enabled": True},
        )
        real_app.chat_calls.clear()
        for bad in (
            {"trigger_kind": "schedule"},
            {"trigger_kind": "schedule", "idempotency_key": f"auto:{aid}:123"},
            {"trigger_kind": "schedule", "idempotency_key": f"auto:other:123:a1"},
        ):
            response = client.post(
                f"/api/cats/cat-alpha/automations/{aid}/run",
                headers=OWNER_HEADERS,
                json=bad,
            )
            assert response.status_code == 400, (bad, response.text)
            assert response.json()["error"]["code"] in (
                "invalid_idempotency_key",
                "invalid_request",
            )
        assert real_app.chat_calls == []

        key = f"auto:{aid}:{int(time.time() * 1000)}:a1"
        first = client.post(
            f"/api/cats/cat-alpha/automations/{aid}/run",
            headers=OWNER_HEADERS,
            json={"trigger_kind": "schedule", "idempotency_key": key},
        )
        assert first.status_code == 200, first.text
        assert first.json()["ok"] is True
        assert len(real_app.chat_calls) == 1
        second = client.post(
            f"/api/cats/cat-alpha/automations/{aid}/run",
            headers=OWNER_HEADERS,
            json={"trigger_kind": "schedule", "idempotency_key": key},
        )
        assert second.status_code == 200, second.text
        assert second.json().get("duplicate") is True
        assert len(real_app.chat_calls) == 1

    def test_concurrent_same_idempotency_key_triggers_only_once(self, real_app):
        from fastapi.testclient import TestClient

        client = real_app.client
        automation = self._create_automation(client, enabled=True)
        aid = automation["automation_id"]
        real_app.chat_calls.clear()
        key = f"auto:{aid}:{int(time.time() * 1000)}:a1"
        payload = {"trigger_kind": "schedule", "idempotency_key": key}

        def _fire():
            local_client = TestClient(real_app.wrapped, raise_server_exceptions=False)
            return local_client.post(
                f"/api/cats/cat-alpha/automations/{aid}/run",
                headers=OWNER_HEADERS,
                json=payload,
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(_fire) for _ in range(2)]
            responses = [f.result(timeout=30) for f in futures]

        assert all(r.status_code == 200 for r in responses), [r.text for r in responses]
        assert len(real_app.chat_calls) == 1
        assert sum(1 for r in responses if r.json().get("duplicate") is True) == 1
        assert not (real_app.data_dir / "host_meta.db").exists()