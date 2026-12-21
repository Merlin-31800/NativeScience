"""Engine-level tests for sidecar/cats_items.py (B-ITEMS-P2A, P0A 6.1-6.5).

Run with the upstream cats venv from the repo root:
    python -m pytest sidecar/tests/test_cats_items_store.py -p no:cacheprovider

The upstream checkout (D:\\workspace\\nexuscode\\cats) is imported read-only to
build realistic v12 databases / a real CatsDBWorker; nothing there is written.
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import json
import shutil
import sqlite3
import sys
import time
from datetime import datetime, timedelta, timezone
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


def _load_items_module():
    name = "cats_items_under_test"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, SIDECAR / "cats_items.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


ci = _load_items_module()

from cats import db_worker as upstream_db_worker  # noqa: E402
from cats import items_store as upstream_items_store  # noqa: E402
from cats import migrations as upstream_migrations  # noqa: E402

SCHEMA_VERSION = upstream_migrations.SCHEMA_VERSION

T0 = "2026-03-10T12:00:00.000+00:00"
T0_DT = datetime(2026, 3, 10, 12, 0, 0, tzinfo=timezone.utc)
OWNER = {"kind": "owner", "id": "owner:test:s1", "chat_id": None}
ORCA = {"kind": "orca", "id": "orca", "chat_id": None}


def ts(seconds: float = 0, *, base: str = T0) -> str:
    dt = datetime.fromisoformat(base) + timedelta(seconds=seconds)
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def cat(cat_id: str = "cat_a", chat_id: str | None = None) -> dict:
    return {"kind": "cat", "id": cat_id, "chat_id": chat_id}


def make_db(tmp_path: Path, name: str = "cats.db") -> Path:
    path = tmp_path / name
    conn = sqlite3.connect(str(path), isolation_level=None)
    try:
        upstream_migrations.migrate(conn)
    finally:
        conn.close()
    return path


def connect(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(path), isolation_level=None)
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def write(conn: sqlite3.Connection, spec: dict, *, now: str | None = None) -> dict:
    return ci.apply_action(conn, spec, now=now or T0)


def add_item(
    conn: sqlite3.Connection,
    *,
    title: str = "Task",
    cat_id: str = "cat_a",
    chat_id: str | None = None,
    actor: dict | None = None,
    now: str | None = None,
    **extra,
) -> dict:
    spec = {
        "op": "add",
        "actor": actor or OWNER,
        "cat_id": cat_id,
        "title": title,
        "now": now or T0,
    }
    if chat_id is not None:
        spec["chat_id"] = chat_id
    spec.update(extra)
    return ci.apply_action(conn, spec)


def item_count(conn: sqlite3.Connection, uid: str) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM item_events WHERE item_uid = ?", (uid,)).fetchone()[0])


def max_event_id(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT COALESCE(MAX(event_id), 0) FROM item_events").fetchone()
    return int(row[0])


def insert_legacy_link(conn: sqlite3.Connection, uid: str, link_type: str, ref: str, *, now: str = T0) -> str:
    link_id = f"lnk_{link_type}_{abs(hash((uid, ref))) % 100000}"
    conn.execute(
        "INSERT INTO item_links(link_id, item_uid, link_type, target_ref, created_at, created_by, revoked_at) "
        "VALUES (?, ?, ?, ?, ?, 'owner', NULL)",
        (link_id, uid, link_type, ref, now),
    )
    conn.execute(
        "INSERT INTO active_item_links(link_type, target_ref, item_uid, link_id, activated_at) VALUES (?, ?, ?, ?, ?)",
        (link_type, ref, uid, link_id, now),
    )
    return link_id


def insert_cat_run(conn: sqlite3.Connection, run_id: str, cat_id: str, uid: str, status: str, *, now: str = T0) -> None:
    conn.execute(
        "INSERT INTO cat_runs(run_id, cat_id, item_uid, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        (run_id, cat_id, uid, status, now, now),
    )


# --------------------------------------------------------------------------- #
# 0. error taxonomy
# --------------------------------------------------------------------------- #
class TestErrors:
    def test_error_codes_status_headers(self):
        cases = [
            (ci.NotFoundError, "not_found", 404),
            (ci.ItemClosedError, "item_closed", 409),
            (ci.NotOwnerError, "not_owner", 403),
            (ci.ItemsReadOnlyError, "items_read_only", 409),
            (ci.ItemsUnavailableError, "items_unavailable", 503),
            (ci.ItemChangedError, "item_changed", 409),
            (ci.ItemHasOpenWorkError, "item_has_open_work", 409),
            (ci.QuestionClosedError, "question_closed", 409),
            (ci.InvalidRequestError, "invalid_request", 400),
        ]
        for cls, code, status in cases:
            err = cls("boom", reason="why")
            assert isinstance(err, ci.ItemsError)
            assert err.code == code
            assert err.status_code == status
            body = err.to_dict()
            assert body["error"]["code"] == code
            assert body["error"]["message"] == "boom"
            assert body["error"]["details"]["reason"] == "why"
        ro = ci.ItemsReadOnlyError(reason="adapter_schema_newer")
        assert ro.headers == {"X-Cats-Read-Only": "1"}
        assert ro.details["reason"] == "adapter_schema_newer"
        assert ci.ItemNotFoundError is ci.NotFoundError
        changed = ci.ItemChangedError(expected_version=3, current_version=4)
        assert changed.details == {"expected_version": 3, "current_version": 4}

    def test_spec_constants(self):
        assert len(ci.ORCA_EVENT_KINDS) == 9
        assert ci.STATES == ("planned", "working", "waiting", "needs_you", "done", "canceled")
        assert ci.LEGACY_EVENT_KIND_MAP == {
            "created": "made",
            "transition": "status",
            "reopened": "status",
            "owner_decision": "commented",
        }
        assert ci.LEGACY_LINK_KIND_MAP["work"] == "dispatch"
        assert ci.INTERNAL_SOURCES == frozenset(
            {"cat_mail", "cat_todo", "cat_connector", "cat_automation", "group_mention"}
        )


# --------------------------------------------------------------------------- #
# 1. schema / migration / backfill / floor / rollback
# --------------------------------------------------------------------------- #
class TestMigration:
    def test_fresh_migration_columns_tables_indexes_triggers_meta(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        res = ci.ensure_orca_items_schema(conn, now=T0)
        assert res.status == "applied" and res.writable is True and res.write_floor == 1
        assert res.read_only_reason is None
        item_cols = {r[1] for r in conn.execute("PRAGMA table_info(items)")}
        assert {
            "number",
            "assignee_kind",
            "description",
            "done_means",
            "chat_id",
            "made_by",
            "close_note",
            "snoozed_until",
            "last_activity_at",
            "others_last_event_id",
            "question_event",
            "wait_event",
            "owner_opened_at",
        } <= item_cols
        event_cols = {r[1] for r in conn.execute("PRAGMA table_info(item_events)")}
        assert {"orca_kind", "action", "actor_chat_id", "mail", "mail_chat_id", "mail_sent_at"} <= event_cols
        wait_cols = {r[1] for r in conn.execute("PRAGMA table_info(item_waiting_asks)")}
        assert "note" in wait_cols
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"orca_item_meta", "orca_item_links", "orca_active_item_links", "orca_item_idempotency"} <= tables
        indexes = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")}
        assert {
            "idx_items_cat_number",
            "idx_items_domain_updated",
            "idx_item_events_one_mail_per_action_chat",
            "idx_item_events_action",
        } <= indexes
        triggers = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='trigger'")}
        assert {
            "trg_item_events_orca_kind",
            "trg_item_events_orca_kind_update",
            "trg_item_events_orca_mail",
            "trg_item_events_orca_mail_update",
        } <= triggers
        meta = dict(conn.execute("SELECT key, value FROM orca_item_meta").fetchall())
        assert meta == {"adapter_version": "1", "write_floor": "1", "initialized": "1"}
        conn.close()

    def test_migration_is_idempotent_no_side_effects(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        first = ci.ensure_orca_items_schema(conn, now=T0)
        assert first.status == "applied"
        meta_before = conn.execute("SELECT key, value, updated_at FROM orca_item_meta ORDER BY key").fetchall()
        ddl_before = conn.execute("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").fetchall()
        cols_before = conn.execute("PRAGMA table_info(items)").fetchall()
        second = ci.ensure_orca_items_schema(conn, now=ts(3600))
        assert second.status == "ok" and second.writable is True and second.applied == ()
        assert conn.execute("SELECT key, value, updated_at FROM orca_item_meta ORDER BY key").fetchall() == meta_before
        assert conn.execute("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").fetchall() == ddl_before
        assert conn.execute("PRAGMA table_info(items)").fetchall() == cols_before
        conn.close()

    def test_legacy_backfill_handoff_description_chat_number(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        # Raw upstream rows created before the adapter schema exists.
        for i, (uid, cat_id, source, ext) in enumerate(
            [
                ("item_old_handoff_1", "bot_x", "explicit_handoff", json.dumps({"description": "legacy desc 1", "chat_id": "chat-9"})),
                ("item_old_orca_2", "bot_x", "orca_item", None),
                ("item_old_internal_3", "bot_x", "cat_todo", None),
                ("item_old_handoff_4", "bot_x", "explicit_handoff", "not-json-at-all"),
                ("item_old_other_5", "bot_y", "orca_item", None),
            ]
        ):
            conn.execute(
                "INSERT INTO items(item_uid, cat_id, title, state, version, last_event_id, pending_question_uid, "
                "source, external_id, created_at, updated_at, terminal_at) "
                "VALUES (?, ?, ?, 'planned', 1, NULL, NULL, ?, ?, ?, ?, NULL)",
                (uid, cat_id, f"t{i}", source, ext, ts(i), ts(i + 10)),
            )
        res = ci.ensure_orca_items_schema(conn, now=T0)
        assert res.writable
        rows = {
            r["item_uid"]: r
            for r in ci._fetchall_dicts(conn, "SELECT * FROM items ORDER BY item_uid")
        }
        h1 = rows["item_old_handoff_1"]
        assert h1["description"] == "legacy desc 1"
        assert h1["chat_id"] == "chat-9"
        assert h1["last_activity_at"] == h1["updated_at"]
        assert h1["assignee_kind"] == "bot"
        o2 = rows["item_old_orca_2"]
        assert o2["description"] == ""
        assert o2["chat_id"] == "bot_x"
        assert o2["last_activity_at"] == o2["updated_at"]
        internal = rows["item_old_internal_3"]
        assert internal["number"] is None  # internal rows are not numbered
        assert internal["chat_id"] == "bot_x"
        h4 = rows["item_old_handoff_4"]
        assert h4["description"] == "" and h4["chat_id"] == "bot_x"
        # Numbering per cat_id over domain rows only, ordered by created_at.
        assert h1["number"] == 1 and o2["number"] == 2 and h4["number"] == 3
        assert rows["item_old_other_5"]["number"] == 1
        # Read projection keeps the backfilled fields.
        rec = ci.show_item(conn, "item_old_handoff_1", now=T0)["item"]
        assert rec["description"] == "legacy desc 1" and rec["chat_id"] == "chat-9"
        assert rec["number"] == 1 and rec["assignee_kind"] == "bot"
        conn.close()

    def test_backfill_repairs_duplicate_legacy_numbers(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        conn.execute("ALTER TABLE items ADD COLUMN number INTEGER")
        for i, (uid, num) in enumerate([("item_a", 1), ("item_b", 1), ("item_c", None)]):
            conn.execute(
                "INSERT INTO items(item_uid, cat_id, title, state, version, last_event_id, pending_question_uid, "
                "source, external_id, created_at, updated_at, terminal_at, number) "
                "VALUES (?, 'bot_x', ?, 'planned', 1, NULL, NULL, 'orca_item', NULL, ?, ?, NULL, ?)",
                (uid, f"t{i}", ts(i), ts(i), num),
            )
        res = ci.ensure_orca_items_schema(conn, now=T0)
        assert res.writable
        rows = ci._fetchall_dicts(conn, "SELECT item_uid, number FROM items ORDER BY created_at")
        assert [r["number"] for r in rows] == [1, 2, 3]
        # Unique partial index is now enforced.
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE items SET number = 1 WHERE item_uid = 'item_b'")
        conn.close()

    def test_migration_rolls_back_on_conflicting_index_then_retries(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        conn.execute("CREATE INDEX idx_items_cat_number ON items(title)")
        with pytest.raises(ci.MigrationError) as excinfo:
            ci.ensure_orca_items_schema(conn, now=T0)
        assert excinfo.value.code == "items_unavailable"
        # Nothing from the partial migration survived.
        assert conn.in_transaction is False
        item_cols = {r[1] for r in conn.execute("PRAGMA table_info(items)")}
        assert "number" not in item_cols and "chat_id" not in item_cols
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert "orca_item_meta" not in tables and "orca_item_links" not in tables
        event_cols = {r[1] for r in conn.execute("PRAGMA table_info(item_events)")}
        assert "orca_kind" not in event_cols
        # Remove the conflicting index, retry succeeds.
        conn.execute("DROP INDEX idx_items_cat_number")
        res = ci.ensure_orca_items_schema(conn, now=T0)
        assert res.status == "applied" and res.writable
        assert "number" in {r[1] for r in conn.execute("PRAGMA table_info(items)")}
        conn.close()

    def test_migration_rolls_back_on_conflicting_table(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        conn.execute("CREATE TABLE orca_item_links (item_uid TEXT PRIMARY KEY)")
        with pytest.raises(ci.MigrationError):
            ci.ensure_orca_items_schema(conn, now=T0)
        assert "number" not in {r[1] for r in conn.execute("PRAGMA table_info(items)")}
        assert not conn.in_transaction
        conn.execute("DROP TABLE orca_item_links")
        assert ci.ensure_orca_items_schema(conn, now=T0).writable
        conn.close()

    def test_adapter_floor_higher_no_ddl_no_downgrade(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        # Only a newer adapter meta row exists (no adapter columns yet).
        conn.execute("CREATE TABLE orca_item_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)")
        conn.execute(
            "INSERT INTO orca_item_meta(key, value, updated_at) VALUES ('write_floor', '2', ?), ('adapter_version', '2', ?)",
            (T0, T0),
        )
        ddl_before = conn.execute("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").fetchall()
        res = ci.ensure_orca_items_schema(conn, now=ts(60))
        assert res.status == "read_only" and res.writable is False
        assert res.read_only_reason == "adapter_schema_newer"
        assert res.applied == ()
        assert "number" not in {r[1] for r in conn.execute("PRAGMA table_info(items)")}
        assert conn.execute("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").fetchall() == ddl_before
        meta = dict(conn.execute("SELECT key, value FROM orca_item_meta").fetchall())
        assert meta == {"write_floor": "2", "adapter_version": "2"}
        # Writes through the engine are refused with the read-only error.
        with pytest.raises(ci.ItemsReadOnlyError) as excinfo:
            add_item(conn, title="should not write")
        assert excinfo.value.details["reason"] == "adapter_schema_newer"
        assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 0
        conn.close()

    def test_migration_rolls_back_inside_caller_transaction(self, tmp_path):
        """If the caller owns the tx (worker), an error leaves rollback to it."""
        db = make_db(tmp_path)
        conn = connect(db)
        conn.execute("CREATE INDEX idx_items_cat_number ON items(title)")
        conn.execute("BEGIN IMMEDIATE")
        with pytest.raises(ci.MigrationError):
            ci.ensure_orca_items_schema(conn, now=T0)
        assert conn.in_transaction is True
        conn.execute("ROLLBACK")
        assert "number" not in {r[1] for r in conn.execute("PRAGMA table_info(items)")}
        conn.close()

    def test_triggers_reject_bad_kind_and_mail(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        assert ci.ensure_orca_items_schema(conn, now=T0).writable
        out = add_item(conn, title="t")
        uid = out["item"]["item_uid"]
        base = (
            "INSERT INTO item_events(item_uid, seq, event_type, from_state, to_state, version, actor, actor_kind, "
            "reason, payload, occurred_at, orca_kind, action, mail, mail_chat_id) "
            "VALUES (?, ?, 'transition', 'working', 'working', 2, 'x', 'system', NULL, '{}', ?, ?, ?, ?, ?)"
        )
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(base, (uid, 900, T0, "bogus_kind", 900, None, None))
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(base, (uid, 901, T0, "status", 901, "bogus_mail", "chat"))
        with pytest.raises(sqlite3.IntegrityError):
            # owed mail requires action and mail_chat_id
            conn.execute(base, (uid, 902, T0, "status", None, "owed", None))
        # update path trigger
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE item_events SET orca_kind = 'nope' WHERE event_id = 1")
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE item_events SET mail = 'nope' WHERE event_id = 1")
        conn.close()


# --------------------------------------------------------------------------- #
# 2. write flow, replay, legacy normalization, bypass detection
# --------------------------------------------------------------------------- #
class TestReplayAndLegacy:
    def _run_full_flow(self, conn):
        uid = "item_" + "0" * 32
        r = add_item(conn, item_uid=uid, title="Replay me", cat_id="bot_a", chat_id="home", now=ts(0))
        assert r["item"]["state"] == "planned" and r["version"] == 1 and r["action"] == "e1"
        r = write(
            conn,
            {
                "op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1,
                "title": "Replay me v2", "description": "desc", "done_means": "tests pass",
            },
            now=ts(60),
        )
        assert r["version"] == 2 and [e["kind"] for e in r["events"]] == ["edited"]
        r = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 2, "status": "working"}, now=ts(120))
        assert [e["kind"] for e in r["events"]] == ["status"]
        r = write(conn, {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 3, "text": "hello"}, now=ts(180))
        assert [e["kind"] for e in r["events"]] == ["commented"]
        r = write(conn, {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": 4, "kind": "pr", "ref": "https://example/pr/1"}, now=ts(240))
        assert [e["kind"] for e in r["events"]] == ["linked"]
        r = write(
            conn,
            {"op": "reassign", "actor": OWNER, "item_uid": uid, "expected_version": 5, "assignee_kind": "bot", "assignee_id": "bot_b"},
            now=ts(300),
        )
        assert r["item"]["cat_id"] == "bot_b" and r["item"]["assignee_kind"] == "bot"
        r = write(conn, {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 6, "days": 2}, now=ts(360))
        assert r["item"]["snoozed_until"] == ts(2 * 86400, base=ts(360))
        r = write(conn, {"op": "unsnooze", "actor": OWNER, "item_uid": uid, "expected_version": 7}, now=ts(420))
        assert r["item"]["snoozed_until"] is None
        r = write(
            conn,
            {
                "op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 8,
                "status": "waiting", "wait_note": "waiting on CI", "wait_until": ts(7200, base=ts(480)),
            },
            now=ts(480),
        )
        assert r["item"]["state"] == "waiting" and r["version"] == 9
        assert r["item"]["wait_event"] == int(r["event"]["id"][1:])
        r = write(
            conn,
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 9, "status": "working", "reason": "CI is green"},
            now=ts(540),
        )
        assert [e["kind"] for e in r["events"]] == ["status", "wait_ended"]
        assert r["events"][0]["action"] == r["events"][1]["action"] == r["action"]
        assert r["version"] == 10 and r["item"]["wait_event"] is None
        r = write(
            conn,
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 10, "status": "needs_you", "question": "Ship it?"},
            now=ts(600),
        )
        assert r["item"]["pending_question_uid"] is not None
        q_uid = r["item"]["pending_question_uid"]
        r = write(conn, {"op": "decide", "actor": OWNER, "item_uid": uid, "expected_version": 11, "decision": "approve", "reason": "yes"}, now=ts(660))
        approval = r["approval_event_id"]
        assert approval and approval.startswith("e")
        r = write(
            conn,
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 12, "status": "working", "approval_event_id": approval},
            now=ts(720),
        )
        assert r["item"]["pending_question_uid"] is None and r["item"]["state"] == "working"
        r = write(conn, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 13, "reason": "shipped"}, now=ts(780))
        assert r["item"]["state"] == "done" and r["item"]["close_note"] == "shipped"
        assert r["version"] == 14
        return uid, q_uid

    def test_nine_kinds_replay_equals_online_projection(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        uid, q_uid = self._run_full_flow(conn)
        read_now = ts(3600)
        online = ci.show_item(conn, uid, now=read_now)
        assert online["events"][0]["kind"] == "status"
        page1 = ci.list_events(conn, uid, limit=50)
        assert page1["next_cursor"] is None
        events = page1["events"]
        kinds = {e["kind"] for e in events}
        assert kinds == set(ci.ORCA_EVENT_KINDS) == {
            "made", "edited", "status", "commented", "linked", "reassigned", "snoozed", "unsnoozed", "wait_ended",
        }
        assert [e["kind"] for e in events] == [
            "made", "edited", "status", "commented", "linked", "reassigned", "snoozed", "unsnoozed",
            "status", "status", "wait_ended", "status", "commented", "status", "status",
        ]
        # every action id is the numeric id of the action's first event
        for idx, ev in enumerate(events):
            assert ev["action"] is not None and ev["action"].startswith("e")
        action_groups: dict[str, list[dict]] = {}
        for ev in events:
            action_groups.setdefault(ev["action"], []).append(ev)
        for action, group in action_groups.items():
            assert action == group[0]["id"]
            assert len({e["version"] for e in group}) == 1
        # version monotonic non-decreasing, strictly increasing per action
        versions = [e["version"] for e in events]
        assert versions == sorted(versions)
        # verify specific semantics
        wait_status = next(e for e in events if e["kind"] == "status" and e["data"].get("to") == "waiting")
        wait_ended = next(e for e in events if e["kind"] == "wait_ended")
        assert wait_status["data"]["from"] == "working" and wait_status["data"]["to"] == "waiting"
        assert wait_status["data"]["wait_note"] == "waiting on CI"
        leaving = next(e for e in events if e["kind"] == "status" and e["data"].get("from") == "waiting")
        assert wait_ended["action"] == leaving["action"] == leaving["id"]
        assert wait_ended["data"]["wait_event"] == wait_status["id"]
        needs = next(e for e in events if e["kind"] == "status" and e["data"].get("to") == "needs_you")
        assert needs["data"]["question_uid"] == q_uid and needs["data"]["question"] == "Ship it?"
        # replay equality against online projection
        replayed = ci.replay_item(events, item_uid=uid, now=read_now)
        assert replayed == online["item"]
        # and against a fresh connection (persistence)
        conn.close()
        conn2 = connect(db)
        online2 = ci.show_item(conn2, uid, now=read_now)
        assert ci.replay_item(ci.list_events(conn2, uid)["events"], item_uid=uid, now=read_now) == online2["item"]
        assert ci.detect_bypass_writes(conn2, uid, now=read_now) == []
        conn2.close()

    def test_replay_tolerates_descending_order_and_legacy_normalization(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        # Old upstream row + legacy event stream (orca_kind NULL).
        conn.execute(
            "INSERT INTO items(item_uid, cat_id, title, state, version, last_event_id, pending_question_uid, "
            "source, external_id, created_at, updated_at, terminal_at) "
            "VALUES ('item_legacy_1', 'bot_l', 'Legacy', 'working', 2, 3, NULL, 'explicit_handoff', ?, ?, ?, NULL)",
            (json.dumps({"description": "legacy body", "chat_id": "chat-legacy"}), ts(0), ts(90)),
        )
        legacy_events = [
            ("created", "owner", "owner:1", None, "planned", 1, {"cat_id": "bot_l", "source": "explicit_handoff", "external_id": json.dumps({"description": "legacy body", "chat_id": "chat-legacy"})}),
            ("transition", "system", "runner", "planned", "working", 2, {"from": "planned", "to": "working"}),
            ("owner_decision", "owner", "owner:1", "working", "working", 2, {"decision": "approve", "question_uid": "q_old"}),
        ]
        for seq, (etype, akind, actor, frm, to, ver, payload) in enumerate(legacy_events, start=1):
            conn.execute(
                "INSERT INTO item_events(item_uid, seq, event_type, from_state, to_state, version, actor, actor_kind, "
                "reason, payload, occurred_at) VALUES ('item_legacy_1', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
                (seq, etype, frm, to, ver, actor, akind, json.dumps(payload), ts(seq * 30)),
            )
        res = ci.ensure_orca_items_schema(conn, now=T0)
        assert res.writable
        item = ci.show_item(conn, "item_legacy_1", now=T0)["item"]
        assert item["description"] == "legacy body" and item["chat_id"] == "chat-legacy"
        assert item["last_activity_at"] == item["updated_at"]
        events = ci.list_events(conn, "item_legacy_1")["events"]
        assert [e["kind"] for e in events] == ["made", "status", "commented"]
        assert [e.get("legacy_event_type") for e in events] == ["created", "transition", "owner_decision"]
        assert all(e["action"] is None for e in events)
        assert events[2]["data"]["decision"] == "approve"
        assert events[1]["actor"]["kind"] == "orca"
        # Old transition event does not carry a question_uid; replay still keeps
        # description/chat_id from external_id JSON and state from to_state.
        replay = ci.replay_item(events[::-1], item_uid="item_legacy_1", now=T0)
        assert replay["description"] == "legacy body"
        assert replay["chat_id"] == "chat-legacy"
        assert replay["state"] == "working"
        assert replay["created_at"] == ts(30)
        conn.close()

    def test_events_pagination_and_limit_validation(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        out = add_item(conn, title="Many events")
        uid = out["item"]["item_uid"]
        version = 1
        for i in range(60):
            r = write(conn, {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": version, "text": f"c{i}"}, now=ts(i + 1))
            version = r["version"]
        assert item_count(conn, uid) == 61
        p1 = ci.list_events(conn, uid)
        assert len(p1["events"]) == 50 and p1["next_cursor"] is not None
        assert p1["events"][0]["id"] == "e1" and p1["events"][-1]["id"] == "e50"
        p2 = ci.list_events(conn, uid, cursor=p1["next_cursor"])
        assert len(p2["events"]) == 11 and p2["next_cursor"] is None
        assert p2["events"][0]["id"] == "e51" and p2["events"][-1]["id"] == "e61"
        all_ids = [e["id"] for e in p1["events"] + p2["events"]]
        assert len(set(all_ids)) == 61
        # descending page (show_item default) newest first
        show = ci.show_item(conn, uid, now=T0)
        assert show["events"][0]["id"] == "e61" and len(show["events"]) == 50
        assert show["next_cursor"] is not None
        show2 = ci.show_item(conn, uid, now=T0, events_cursor=show["next_cursor"])
        assert [e["id"] for e in show2["events"]][-1] == "e1" and len(show2["events"]) == 11
        for bad in (51, 0, -1, "10", True):
            with pytest.raises(ci.InvalidRequestError):
                ci.list_events(conn, uid, limit=bad)
            with pytest.raises(ci.InvalidRequestError):
                ci.show_item(conn, uid, events_limit=bad)
        with pytest.raises(ci.InvalidRequestError):
            ci.list_events(conn, uid, cursor="not-a-cursor")
        with pytest.raises(ci.NotFoundError):
            ci.list_events(conn, "item_missing")
        conn.close()

    def test_bypass_write_is_detected_and_never_fabricates_events(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        out = add_item(conn, title="honest")
        uid = out["item"]["item_uid"]
        r = write(conn, {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1, "text": "ok"}, now=ts(10))
        before_count = item_count(conn, uid)
        before_max = max_event_id(conn)
        assert ci.detect_bypass_writes(conn, uid, now=ts(20)) == []
        conn.execute("UPDATE items SET title = 'bypassed' WHERE item_uid = ?", (uid,))
        diff = ci.detect_bypass_writes(conn, uid, now=ts(20))
        fields = {d["field"] for d in diff}
        assert "title" in fields
        title_diff = next(d for d in diff if d["field"] == "title")
        assert title_diff["materialized"] == "bypassed" and title_diff["replayed"] == "honest"
        # No fake event was produced; version/last_event_id unchanged.
        assert item_count(conn, uid) == before_count
        assert max_event_id(conn) == before_max
        shown = ci.show_item(conn, uid, now=ts(20))
        assert shown["item"]["title"] == "bypassed"
        assert shown["item"]["version"] == r["version"]
        assert shown["item"]["last_event_id"] == int(r["action"][1:])
        assert [e["kind"] for e in shown["events"]][0] == "commented"
        conn.close()


# --------------------------------------------------------------------------- #
# 3. mail dedupe / actor rules / idempotency key / action identity
# --------------------------------------------------------------------------- #
class TestMailAndIdempotency:
    def test_multi_event_action_reserves_single_owed_mail(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        out = add_item(conn, title="mail test")
        uid = out["item"]["item_uid"]
        assert out["owed_mail"]["event_id"] == out["event"]["id"] == "e1"
        r = write(
            conn,
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "status": "working", "comment": "starting"},
            now=ts(10),
        )
        assert [e["kind"] for e in r["events"]] == ["status", "commented"]
        action = r["action"]
        assert action == r["events"][0]["id"] == "e2"
        assert r["events"][0]["action"] == r["events"][1]["action"] == action
        assert r["events"][0]["mail"] == "owed" and r["events"][1]["mail"] is None
        assert r["owed_mail"]["event_id"] == "e2" and r["owed_mail"]["action"] == action
        rows = ci._fetchall_dicts(conn, "SELECT event_id, action, mail, mail_chat_id FROM item_events WHERE action = ?", (int(action[1:]),))
        assert len(rows) == 2
        assert sum(1 for row in rows if row["mail"] == "owed") == 1
        # Unique partial index blocks a second reserved mail for the same (action, chat).
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                "UPDATE item_events SET mail = 'owed', mail_chat_id = 'cat_a' WHERE event_id = ?", (rows[1]["event_id"],)
            )
        # A different chat for the same action is allowed by the index.
        conn.execute(
            "UPDATE item_events SET mail = 'owed', mail_chat_id = 'other-chat' WHERE event_id = ?", (rows[1]["event_id"],)
        )
        assert conn.execute("SELECT mail_chat_id FROM item_events WHERE event_id = ?", (rows[1]["event_id"],)).fetchone()[0] == "other-chat"
        conn.close()

    def test_mail_trigger_and_last_activity_actor_rules(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        # 1) owner add -> owed
        a = add_item(conn, title="owner item", now=ts(0))
        uid = a["item"]["item_uid"]
        assert a["owed_mail"] is not None
        assert a["item"]["last_activity_at"] == ts(0)
        # 2) assignee cat acting with chat_id omitted (resolved to item chat) -> no mail, updates activity
        r = write(conn, {"op": "comment", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 1, "text": "cat here"}, now=ts(10))
        assert r["owed_mail"] is None
        assert all(e["mail"] is None for e in r["events"])
        assert r["events"][0]["actor"] == {"kind": "cat", "id": "cat_a", "chat_id": "cat_a"}
        assert r["item"]["last_activity_at"] == ts(10)
        # 3) orca actor write -> no mail, does NOT update last_activity_at
        r = write(conn, {"op": "comment", "actor": ORCA, "item_uid": uid, "expected_version": 2, "text": "automation note"}, now=ts(20))
        assert r["owed_mail"] is None
        assert r["item"]["last_activity_at"] == ts(10)
        assert r["item"]["updated_at"] == ts(20)
        assert r["events"][0]["actor"]["kind"] == "orca"
        # 4) snooze/unsnooze by owner -> owed mail but does NOT update last_activity_at
        r = write(conn, {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 3, "days": 1}, now=ts(30))
        assert r["owed_mail"] is not None
        assert r["item"]["last_activity_at"] == ts(10)
        r = write(conn, {"op": "unsnooze", "actor": OWNER, "item_uid": uid, "expected_version": 4}, now=ts(40))
        assert r["item"]["last_activity_at"] == ts(10)
        # 5) edit via set -> updates activity
        r = write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 5, "title": "renamed"}, now=ts(50))
        assert r["owed_mail"] is None
        assert r["item"]["last_activity_at"] == ts(50)
        # 6) cat acting from a DIFFERENT chat -> owed
        r = write(
            conn,
            {"op": "comment", "actor": cat("cat_a", chat_id="elsewhere"), "item_uid": uid, "expected_version": 6, "text": "from other chat"},
            now=ts(60),
        )
        assert r["owed_mail"] is not None and r["owed_mail"]["chat_id"] == "cat_a"
        assert r["events"][0]["actor"]["chat_id"] == "elsewhere"
        # 7) cat created item in another chat -> owed, made_by recorded
        c = add_item(conn, title="cat cross-chat", cat_id="cat_a", chat_id="other-chat", actor=cat("cat_a", chat_id="cat_z"), now=ts(70))
        assert c["owed_mail"] is not None and c["owed_mail"]["chat_id"] == "other-chat"
        assert c["item"]["made_by"] == {"kind": "cat", "id": "cat_a", "chat_id": "cat_z"}
        assert c["item"]["chat_id"] == "other-chat"
        # 8) cat creating in its own chat -> no mail
        c2 = add_item(conn, title="cat own chat", cat_id="cat_a", actor=cat("cat_a"), now=ts(80))
        assert c2["owed_mail"] is None and c2["item"]["chat_id"] == "cat_a"
        conn.close()

    def test_mark_mail_sent_idempotent_and_owed_list(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="owed item", cat_id="bot_1", chat_id="chat_x")
        uid = a["item"]["item_uid"]
        b = add_item(conn, title="second item", cat_id="bot_2", chat_id="chat_y")
        mail = ci.list_owed_mail(conn)
        assert mail["count"] == 2
        entries = {m["item_uid"]: m for m in mail["mail"]}
        entry = entries[uid]
        assert entry["mail_id"] == "e1" and entry["action"] == "e1" and entry["event_id"] == "e1"
        assert entry["owner_bot_id"] == "bot_1" and entry["chat_id"] == "chat_x" and entry["kind"] == "made"
        assert ci.list_owed_mail(conn, owner_bot_id="bot_2")["count"] == 1
        assert ci.list_owed_mail(conn, chat_id="chat_x")["count"] == 1
        for bad in (0, 101, "5", True):
            with pytest.raises(ci.InvalidRequestError):
                ci.list_owed_mail(conn, limit=bad)
        events_before = item_count(conn, uid)
        version_before = ci.show_item(conn, uid, now=T0)["item"]["version"]
        sent = write(conn, {"op": "mark_mail_sent", "actor": OWNER, "event_id": entry["mail_id"]}, now=ts(30))
        assert sent["mail"] == "sent" and sent["sent_at"] == ts(30)
        assert sent["event_id"] == "e1" and sent["action"] == "e1" and sent["chat_id"] == "chat_x"
        # idempotent replay keeps sent_at and does not write
        again = write(conn, {"op": "mark_mail_sent", "actor": OWNER, "event_id": entry["mail_id"]}, now=ts(90))
        assert again["mail"] == "sent" and again["sent_at"] == ts(30)
        assert item_count(conn, uid) == events_before
        shown = ci.show_item(conn, uid, now=T0)
        assert shown["item"]["version"] == version_before
        assert shown["item"]["mail_summary"] == {"owed": 0, "sent": 1, "last_owed_event": None}
        assert ci.list_owed_mail(conn)["count"] == 1
        # non-owed event -> 409 item_changed
        r = write(conn, {"op": "comment", "actor": cat("bot_1"), "item_uid": uid, "expected_version": 1, "text": "cat same chat"}, now=ts(100))
        assert r["owed_mail"] is None
        with pytest.raises(ci.ItemChangedError) as excinfo:
            write(conn, {"op": "mark_mail_sent", "actor": OWNER, "event_id": r["event"]["id"]}, now=ts(110))
        assert excinfo.value.details["reason"] == "mail_not_owed"
        # missing event -> 404 ; cat actor -> 403 ; bad id -> 400
        with pytest.raises(ci.NotFoundError):
            write(conn, {"op": "mark_mail_sent", "actor": OWNER, "event_id": "e99999"})
        with pytest.raises(ci.NotOwnerError):
            write(conn, {"op": "mark_mail_sent", "actor": cat("bot_1"), "event_id": entry["mail_id"]})
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "mark_mail_sent", "actor": OWNER, "event_id": "nope"})
        # second item's mail still owed and listed
        remaining = ci.list_owed_mail(conn)["mail"]
        assert [m["item_uid"] for m in remaining] == [b["item"]["item_uid"]]
        conn.close()

    def test_action_identity_is_not_business_id_and_persists(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="actions", item_uid="item_explicit_business_id")
        uid = a["item"]["item_uid"]
        r1 = write(conn, {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1, "text": "one"}, now=ts(10))
        r2 = write(conn, {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 2, "text": "two"}, now=ts(20))
        assert r1["action"] != r2["action"]
        assert r1["action"] == r1["events"][0]["id"] and r2["action"] == r2["events"][0]["id"]
        assert uid not in (r1["action"], r2["action"])
        assert int(r2["action"][1:]) > int(r1["action"][1:])
        raw_actions = [r["action"] for r in ci._fetchall_dicts(conn, "SELECT DISTINCT action FROM item_events WHERE item_uid = ? ORDER BY action", (uid,))]
        assert raw_actions == [1, int(r1["action"][1:]), int(r2["action"][1:])]
        actions = [ci._e(a) for a in raw_actions]
        assert actions == ["e1", r1["action"], r2["action"]]
        owed = ci.list_owed_mail(conn)["mail"]
        assert [m["action"] for m in owed] == actions
        assert len({m["action"] for m in owed}) == 3
        assert all(m["action"] == m["event_id"] and m["action"] != uid for m in owed)
        # persisted in the file, not just connection state
        conn.close()
        conn2 = connect(db)
        owed2 = ci.list_owed_mail(conn2)["mail"]
        assert [m["action"] for m in owed2] == actions
        conn2.close()

    def test_idempotency_key_same_body_replay_and_conflict(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="idem", idempotency_key="key-add-1")
        uid = a["item"]["item_uid"]
        events_after_add = item_count(conn, uid)
        replay = add_item(conn, title="idem", idempotency_key="key-add-1", now=ts(999))
        assert replay == a
        assert item_count(conn, uid) == events_after_add
        assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 1
        assert ci.list_owed_mail(conn)["count"] == 1
        # same key, different body -> item_changed
        with pytest.raises(ci.ItemChangedError) as excinfo:
            add_item(conn, title="different", idempotency_key="key-add-1")
        assert excinfo.value.details["reason"] == "idempotency_key_reused"
        # set with key: replay after the item is done still returns the original 200
        r1 = write(
            conn,
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "title": "idem v2", "idempotency_key": "key-set-1"},
            now=ts(10),
        )
        done = write(conn, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 2}, now=ts(20))
        assert done["item"]["state"] == "done"
        count_before = item_count(conn, uid)
        replay_set = write(
            conn,
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "title": "idem v2", "idempotency_key": "key-set-1"},
            now=ts(30),
        )
        assert replay_set == r1
        assert item_count(conn, uid) == count_before
        # same key with different checked_links/body -> conflict
        with pytest.raises(ci.ItemChangedError):
            write(
                conn,
                {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "title": "other", "idempotency_key": "key-set-1"},
                now=ts(40),
            )
        # explicit request_sha256 is honoured
        code = write(
            conn,
            {"op": "reopen", "actor": OWNER, "item_uid": uid, "expected_version": 3, "status": "planned", "idempotency_key": "key-reopen", "request_sha256": "abc123"},
            now=ts(50),
        )
        replay_reopen = write(
            conn,
            {"op": "reopen", "actor": OWNER, "item_uid": uid, "expected_version": 3, "status": "planned", "idempotency_key": "key-reopen", "request_sha256": "abc123"},
            now=ts(60),
        )
        assert replay_reopen == code
        row = conn.execute("SELECT request_sha256 FROM orca_item_idempotency WHERE key = 'key-reopen'").fetchone()
        assert row[0] == "abc123"
        conn.close()


# --------------------------------------------------------------------------- #
# 4. version / checked_links / closed guard / permissions / question / open work
# --------------------------------------------------------------------------- #
class TestVersionLinksPermissions:
    def test_version_conflict_has_no_side_effects(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="v")
        uid = a["item"]["item_uid"]
        r = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "title": "v2"}, now=ts(10))
        assert r["version"] == 2
        snapshot = ci.show_item(conn, uid, now=ts(10))
        before_events = item_count(conn, uid)
        before_owed = ci.list_owed_mail(conn)["count"]
        with pytest.raises(ci.ItemChangedError) as excinfo:
            write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "title": "v3"}, now=ts(20))
        assert excinfo.value.code == "item_changed" and excinfo.value.status_code == 409
        assert excinfo.value.details == {"expected_version": 1, "current_version": 2}
        after = ci.show_item(conn, uid, now=ts(10))
        assert after["item"] == snapshot["item"]
        assert len(after["events"]) == len(snapshot["events"]) == before_events
        assert ci.list_owed_mail(conn)["count"] == before_owed
        conn.close()

    def test_missing_or_invalid_expected_version(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="ev")
        uid = a["item"]["item_uid"]
        r = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "status": "working"}, now=ts(1))
        version = r["version"]
        bad_specs = [
            {"op": "set", "actor": OWNER, "item_uid": uid, "title": "x"},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 0, "title": "x"},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": -1, "title": "x"},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": "1", "title": "x"},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": True, "title": "x"},
            {"op": "comment", "actor": OWNER, "item_uid": uid, "text": "x"},
            {"op": "done", "actor": OWNER, "item_uid": uid},
            {"op": "cancel", "actor": OWNER, "item_uid": uid, "reason": "r"},
            {"op": "snooze", "actor": OWNER, "item_uid": uid, "days": 1},
            {"op": "link", "actor": OWNER, "item_uid": uid, "kind": "url", "ref": "u"},
        ]
        before_events = item_count(conn, uid)
        for spec in bad_specs:
            with pytest.raises(ci.InvalidRequestError):
                write(conn, spec, now=ts(5))
        assert item_count(conn, uid) == before_events
        assert ci.show_item(conn, uid, now=ts(5))["item"]["version"] == version
        # reopened/opened/decide also require valid version (opened is optional)
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "opened", "actor": OWNER, "item_uid": uid, "expected_version": 0})
        with pytest.raises(ci.NotFoundError):
            write(conn, {"op": "set", "actor": OWNER, "item_uid": "item_nope", "expected_version": 1, "title": "x"})
        conn.close()

    def test_checked_links_order_mismatch_and_drift(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="links", links=[{"kind": "url", "ref": "https://a"}, {"kind": "file", "ref": "/tmp/x"}])
        uid = a["item"]["item_uid"]
        assert [l["kind"] for l in a["links"]] == ["file", "url"]
        fingerprint = a["links_fingerprint"]
        # order/duplicates do not matter
        ok = write(
            conn,
            {
                "op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1, "text": "ok",
                "checked_links": [{"kind": "url", "ref": "https://a"}, {"kind": "file", "ref": "/tmp/x"}, {"kind": "url", "ref": "https://a"}],
            },
            now=ts(1),
        )
        assert ok["version"] == 2 and ok["links_fingerprint"] == fingerprint
        # add a third link
        r = write(conn, {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": 2, "kind": "pr", "ref": "pr/9"}, now=ts(2))
        old_checked = [{"kind": "url", "ref": "https://a"}, {"kind": "file", "ref": "/tmp/x"}]
        before = ci.show_item(conn, uid, now=ts(3))
        before_events = item_count(conn, uid)
        with pytest.raises(ci.ItemChangedError) as excinfo:
            write(
                conn,
                {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 3, "text": "stale", "checked_links": old_checked},
                now=ts(3),
            )
        assert excinfo.value.details["reason"] == "checked_links_mismatch"
        assert excinfo.value.details["current_version"] == 3
        assert item_count(conn, uid) == before_events
        after = ci.show_item(conn, uid, now=ts(3))
        assert after["item"]["version"] == before["item"]["version"]
        # extra non-existent ref also mismatches
        with pytest.raises(ci.ItemChangedError):
            write(
                conn,
                {
                    "op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 3, "text": "extra",
                    "checked_links": r["links"] + [{"kind": "automation", "ref": "ghost"}],
                },
                now=ts(4),
            )
        # current links pass
        ok2 = write(
            conn,
            {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 3, "text": "fresh", "checked_links": r["links"]},
            now=ts(5),
        )
        assert ok2["version"] == 4
        # ---- concurrency drift: link inserted without bumping version ----
        conn.execute(
            "INSERT INTO orca_active_item_links(item_uid, kind, ref, added_event, created_at) VALUES (?, 'automation', 'drift', NULL, ?)",
            (uid, ts(6)),
        )
        with pytest.raises(ci.ItemChangedError) as excinfo:
            write(
                conn,
                {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 4, "text": "drifted", "checked_links": r["links"]},
                now=ts(7),
            )
        assert excinfo.value.details["reason"] == "checked_links_mismatch"
        assert ci.show_item(conn, uid, now=ts(7))["item"]["version"] == 4
        # invalid shapes -> 400
        for bad in ("nope", [{"kind": "bogus", "ref": "x"}], [{"kind": "url", "ref": ""}], [{"kind": "url"}], {"kind": "url", "ref": "x"}):
            with pytest.raises(ci.InvalidRequestError):
                write(
                    conn,
                    {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 4, "text": "bad", "checked_links": bad},
                    now=ts(8),
                )
        # fingerprint is stable and ignores legacy/order
        links = ci.get_active_links(conn, uid)
        assert ci.links_fingerprint(links) == ci.links_fingerprint(list(reversed(links)))
        assert ci.links_fingerprint([("url", "https://a"), ("file", "/tmp/x")]) == ci.links_fingerprint(
            [{"kind": "file", "ref": "/tmp/x"}, {"kind": "url", "ref": "https://a"}]
        )
        conn.close()

    def test_link_unlink_duplicate_limit_and_legacy(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="link ops")
        uid = a["item"]["item_uid"]
        r = write(conn, {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": 1, "kind": "pr", "ref": "pr/1"}, now=ts(1))
        assert r["version"] == 2 and len(r["links"]) == 1
        assert r["link"] == {"kind": "pr", "ref": "pr/1", "legacy": False, "added_event": r["event"]["id"]}
        assert r["event"]["kind"] == "linked" and r["events"][0]["data"] == {"kind": "pr", "ref": "pr/1"}
        # duplicate active link -> idempotent 200, no event/version bump/mail
        count = item_count(conn, uid)
        owed = ci.list_owed_mail(conn)["count"]
        dup = write(conn, {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": 2, "kind": "pr", "ref": "pr/1"}, now=ts(2))
        assert dup["action"] is None and dup["events"] == [] and dup["version"] == 2
        assert dup["already_linked"] is True and dup["link"]["ref"] == "pr/1"
        assert item_count(conn, uid) == count and ci.list_owed_mail(conn)["count"] == owed
        # unlink removes it; event is linked with removed=true
        u = write(conn, {"op": "unlink", "actor": OWNER, "item_uid": uid, "expected_version": 2, "kind": "pr", "ref": "pr/1"}, now=ts(3))
        assert u["version"] == 3 and u["links"] == []
        assert u["events"][0]["kind"] == "linked" and u["events"][0]["data"]["removed"] is True
        with pytest.raises(ci.NotFoundError):
            write(conn, {"op": "unlink", "actor": OWNER, "item_uid": uid, "expected_version": 3, "kind": "pr", "ref": "pr/1"}, now=ts(4))
        # relink after unlink works (inactive row is replaced)
        rel = write(conn, {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": 3, "kind": "pr", "ref": "pr/1"}, now=ts(5))
        assert rel["version"] == 4 and len(rel["links"]) == 1
        # active (kind, ref) cannot be attached to a second item
        b = add_item(conn, title="other")
        uid2 = b["item"]["item_uid"]
        with pytest.raises(ci.ItemChangedError) as excinfo:
            write(conn, {"op": "link", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "kind": "pr", "ref": "pr/1"}, now=ts(6))
        assert excinfo.value.details["reason"] == "link_conflict"
        # legacy link view + unlink through mapped kind
        insert_legacy_link(conn, uid2, "work", "run/legacy-1", now=ts(7))
        shown = ci.show_item(conn, uid2, now=ts(7))["item"]
        legacy = [l for l in shown["links"] if l["legacy"]]
        assert legacy == [{"kind": "dispatch", "ref": "run/legacy-1", "legacy": True, "added_event": None}]
        ul = write(conn, {"op": "unlink", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "kind": "dispatch", "ref": "run/legacy-1"}, now=ts(8))
        assert ul["links"] == [] and ul["events"][0]["data"]["legacy"] is True
        assert conn.execute("SELECT COUNT(*) FROM active_item_links WHERE item_uid = ?", (uid2,)).fetchone()[0] == 0
        assert conn.execute("SELECT revoked_at FROM item_links WHERE item_uid = ?", (uid2,)).fetchone()[0] == ts(8)
        # 1001st link -> 400, no side effects
        for i in range(1000):
            conn.execute(
                "INSERT INTO orca_active_item_links(item_uid, kind, ref, added_event, created_at) VALUES (?, 'url', ?, NULL, ?)",
                (uid2, f"https://bulk/{i}", ts(9)),
            )
        count2 = item_count(conn, uid2)
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "link", "actor": OWNER, "item_uid": uid2, "expected_version": 2, "kind": "url", "ref": "https://one-too-many"}, now=ts(10))
        assert item_count(conn, uid2) == count2
        assert ci.show_item(conn, uid2, now=ts(10))["item"]["version"] == 2
        # bad kind / empty ref
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": 4, "kind": "bogus", "ref": "x"})
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": 4, "kind": "url", "ref": ""})
        conn.close()

    def test_closed_guard_and_reopen(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="closed")
        uid = a["item"]["item_uid"]
        done = write(conn, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 1, "reason": "finished"}, now=ts(10))
        assert done["item"]["state"] == "done" and done["item"]["terminal_at"] == ts(10)
        assert done["item"]["closed_at"] == ts(10) and done["item"]["close_note"] == "finished"
        version = done["item"]["version"]
        closed_ops = [
            {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": version, "text": "x"},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": version, "title": "y"},
            {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": version, "kind": "url", "ref": "u"},
            {"op": "unlink", "actor": OWNER, "item_uid": uid, "expected_version": version, "kind": "url", "ref": "u"},
            {"op": "reassign", "actor": OWNER, "item_uid": uid, "expected_version": version, "assignee_kind": "bot", "assignee_id": "bot_b"},
            {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": version, "days": 1},
            {"op": "unsnooze", "actor": OWNER, "item_uid": uid, "expected_version": version},
            {"op": "decide", "actor": OWNER, "item_uid": uid, "expected_version": version, "decision": "approve"},
            {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": version},
            {"op": "cancel", "actor": OWNER, "item_uid": uid, "expected_version": version, "reason": "r"},
        ]
        before_events = item_count(conn, uid)
        for spec in closed_ops:
            with pytest.raises(ci.ItemClosedError) as excinfo:
                write(conn, spec, now=ts(11))
            assert excinfo.value.code == "item_closed"
        assert item_count(conn, uid) == before_events
        # opened is a read marker, not a domain write: allowed on closed items
        opened = write(conn, {"op": "opened", "actor": OWNER, "item_uid": uid, "expected_version": version}, now=ts(12))
        assert opened["version"] == version and opened["events"] == []
        assert opened["item"]["owner_opened_at"] == ts(12)
        assert opened["item"]["others_last_event_id"] == opened["item"]["last_event_id"]
        # invalid reopen target
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "reopen", "actor": OWNER, "item_uid": uid, "expected_version": version, "status": "waiting"}, now=ts(13))
        # reopen -> working
        re = write(conn, {"op": "reopen", "actor": OWNER, "item_uid": uid, "expected_version": version, "status": "working", "reason": "regression"}, now=ts(14))
        assert re["item"]["state"] == "working" and re["item"]["terminal_at"] is None and re["item"]["close_note"] is None
        assert re["item"]["version"] == version + 1
        ev = re["event"]
        assert ev["kind"] == "status" and "legacy_event_type" not in ev
        assert ev["data"]["reopened"] is True and ev["data"]["previous_state"] == "done" and ev["data"]["to"] == "working"
        assert conn.execute("SELECT event_type FROM item_events WHERE event_id = ?", (int(ev["id"][1:]),)).fetchone()[0] == "reopened"
        # reopen on a non-terminal item -> 400 no event
        before = item_count(conn, uid)
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "reopen", "actor": OWNER, "item_uid": uid, "expected_version": version + 1}, now=ts(15))
        assert item_count(conn, uid) == before
        # cancel also terminal and reopen default planned; snooze cleared on reopen
        b = add_item(conn, title="cancel me")
        uid2 = b["item"]["item_uid"]
        write(conn, {"op": "snooze", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "days": 3}, now=ts(16))
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "cancel", "actor": OWNER, "item_uid": uid2, "expected_version": 2, "reason": ""}, now=ts(17))
        can = write(conn, {"op": "cancel", "actor": OWNER, "item_uid": uid2, "expected_version": 2, "reason": "not needed"}, now=ts(18))
        assert can["item"]["state"] == "canceled" and can["item"]["close_note"] == "not needed"
        re2 = write(conn, {"op": "reopen", "actor": OWNER, "item_uid": uid2, "expected_version": 3}, now=ts(19))
        assert re2["item"]["state"] == "planned" and re2["item"]["snoozed_until"] is None
        conn.close()

    def test_permissions_matrix(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        # created by owner for cat_a in chat cat_a; add a comment so cat_a is also made_by-ish? assignee enough
        a = add_item(conn, title="perm", cat_id="cat_a", links=[{"kind": "url", "ref": "https://x"}])
        uid = a["item"]["item_uid"]
        # stranger cat can do nothing
        stranger = cat("cat_z")
        for spec in [
            {"op": "set", "actor": stranger, "item_uid": uid, "expected_version": 1, "title": "x"},
            {"op": "comment", "actor": stranger, "item_uid": uid, "expected_version": 1, "text": "x"},
            {"op": "done", "actor": stranger, "item_uid": uid, "expected_version": 1},
            {"op": "cancel", "actor": stranger, "item_uid": uid, "expected_version": 1, "reason": "r"},
            {"op": "link", "actor": stranger, "item_uid": uid, "expected_version": 1, "kind": "dispatch", "ref": "dispatch:cat_z"},
            {"op": "unlink", "actor": stranger, "item_uid": uid, "expected_version": 1, "kind": "url", "ref": "https://x"},
        ]:
            with pytest.raises(ci.NotOwnerError):
                write(conn, spec, now=ts(1))
        # assignee cat may edit/comment/status/link own dispatch ref only
        r = write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 1, "title": "cat title", "description": "d"}, now=ts(2))
        assert r["version"] == 2
        r = write(conn, {"op": "comment", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 2, "text": "cat note"}, now=ts(3))
        assert r["version"] == 3
        with pytest.raises(ci.NotOwnerError):
            write(conn, {"op": "link", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 3, "kind": "dispatch", "ref": "dispatch:cat_other"}, now=ts(4))
        with pytest.raises(ci.NotOwnerError):
            write(conn, {"op": "link", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 3, "kind": "url", "ref": "https://own"}, now=ts(4))
        r = write(conn, {"op": "link", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 3, "kind": "dispatch", "ref": "dispatch:cat_a"}, now=ts(5))
        assert r["version"] == 4 and [l["kind"] for l in r["links"]] == ["dispatch", "url"]
        r = write(conn, {"op": "link", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 4, "kind": "dispatch", "ref": "dispatch:cat_a:run-7"}, now=ts(6))
        assert r["version"] == 5
        with pytest.raises(ci.NotOwnerError):
            write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 5, "status": "needs_you", "question": "q"}, now=ts(7))
        # owner-only operations
        for spec in [
            {"op": "reassign", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 5, "assignee_kind": "bot", "assignee_id": "cat_a"},
            {"op": "snooze", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 5, "days": 1},
            {"op": "unsnooze", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 5},
            {"op": "reopen", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 5},
            {"op": "decide", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 5, "decision": "approve"},
            {"op": "opened", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 5},
        ]:
            with pytest.raises(ci.NotOwnerError):
                write(conn, spec, now=ts(8))
        # made_by cat: reassign to cat_b, original cat_a (made at add time? add was by owner)
        # create a cat-made item, reassign it, verify made_by cat can comment but not edit.
        m = add_item(conn, title="by cat_a", cat_id="cat_a", actor=cat("cat_a"), now=ts(9))
        muid = m["item"]["item_uid"]
        write(conn, {"op": "reassign", "actor": OWNER, "item_uid": muid, "expected_version": 1, "assignee_kind": "bot", "assignee_id": "cat_b"}, now=ts(10))
        cmt = write(conn, {"op": "comment", "actor": cat("cat_a"), "item_uid": muid, "expected_version": 2, "text": "author note"}, now=ts(11))
        assert cmt["version"] == 3
        with pytest.raises(ci.NotOwnerError):
            write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": muid, "expected_version": 3, "title": "nope"}, now=ts(12))
        cat_b = write(conn, {"op": "comment", "actor": cat("cat_b"), "item_uid": muid, "expected_version": 3, "text": "assignee note"}, now=ts(13))
        assert cat_b["version"] == 4
        # done by assignee cat allowed when no active work (avoid dispatch link)
        done = write(conn, {"op": "done", "actor": cat("cat_b"), "item_uid": muid, "expected_version": 4}, now=ts(14))
        assert done["item"]["state"] == "done"
        # cat cannot force done
        n = add_item(conn, title="force", cat_id="cat_a", now=ts(15))
        with pytest.raises(ci.NotOwnerError):
            write(conn, {"op": "done", "actor": cat("cat_a"), "item_uid": n["item"]["item_uid"], "expected_version": 1, "force": True, "reason": "r"}, now=ts(16))
        # cat cannot create for another cat
        with pytest.raises(ci.NotOwnerError):
            add_item(conn, title="steal", cat_id="cat_b", actor=cat("cat_a"), now=ts(17))
        conn.close()

    def test_question_closed_and_approval_binding(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="q")
        uid = a["item"]["item_uid"]
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "status": "working"}, now=ts(1))
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 2, "status": "needs_you", "question": "Q1?"}, now=ts(2))
        # decide on active question: approve gives approval_event_id
        d1 = write(conn, {"op": "decide", "actor": OWNER, "item_uid": uid, "expected_version": 3, "decision": "approve"}, now=ts(3))
        assert d1["approval_event_id"] == d1["event"]["id"]
        assert d1["events"][0]["kind"] == "commented"
        assert conn.execute("SELECT event_type FROM item_events WHERE event_id = ?", (int(d1["event"]["id"][1:]),)).fetchone()[0] == "owner_decision"
        reject = write(conn, {"op": "decide", "actor": OWNER, "item_uid": uid, "expected_version": 4, "decision": "reject", "reason": "not yet"}, now=ts(4))
        assert reject["approval_event_id"] is None and reject["decision"] == "reject"
        # latest decision is reject: neither old approve nor reject id opens the gate
        for bad in (d1["approval_event_id"], reject["event"]["id"], None, "e9999", "garbage"):
            with pytest.raises(ci.QuestionClosedError):
                write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 5, "status": "working", "approval_event_id": bad}, now=ts(5))
        assert ci.show_item(conn, uid, now=ts(5))["item"]["state"] == "needs_you"
        # new approve is the latest -> works
        d2 = write(conn, {"op": "decide", "actor": OWNER, "item_uid": uid, "expected_version": 5, "decision": "approve"}, now=ts(6))
        with pytest.raises(ci.QuestionClosedError):
            write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 6, "status": "working", "approval_event_id": "garbage"}, now=ts(7))
        ok = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 6, "status": "working", "approval_event_id": d2["approval_event_id"]}, now=ts(8))
        assert ok["item"]["state"] == "working" and ok["item"]["pending_question_uid"] is None and ok["item"]["question_event"] is None
        # decide on non needs_you -> question_closed; on closed -> item_closed
        with pytest.raises(ci.QuestionClosedError):
            write(conn, {"op": "decide", "actor": OWNER, "item_uid": uid, "expected_version": 7, "decision": "approve"}, now=ts(9))
        # needs_you cannot go directly to waiting
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 7, "status": "needs_you", "question": "Q2?"}, now=ts(10))
        with pytest.raises(ci.InvalidRequestError):
            write(
                conn,
                {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 8, "status": "waiting", "wait_note": "w", "wait_until": ts(3600)},
                now=ts(11),
            )
        # old approval from Q1 cannot open Q2
        with pytest.raises(ci.QuestionClosedError):
            write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 8, "status": "working", "approval_event_id": d2["approval_event_id"]}, now=ts(12))
        # needs_you -> done allowed (closes question); then decide -> item_closed
        done = write(conn, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 8}, now=ts(13))
        assert done["item"]["state"] == "done" and done["item"]["pending_question_uid"] is None
        with pytest.raises(ci.ItemClosedError):
            write(conn, {"op": "decide", "actor": OWNER, "item_uid": uid, "expected_version": 9, "decision": "approve"}, now=ts(14))
        # new item: needs_you -> done allowed; also question missing / too long -> 400
        b = add_item(conn, title="q2")
        uid2 = b["item"]["item_uid"]
        for spec in [
            {"op": "set", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "status": "needs_you"},
            {"op": "set", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "status": "needs_you", "question": ""},
            {"op": "set", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "status": "needs_you", "question": "x" * 8001},
            {"op": "set", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "question": "q"},
        ]:
            with pytest.raises(ci.InvalidRequestError):
                write(conn, spec, now=ts(15))
        q = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "status": "needs_you", "question": "Pick"}, now=ts(16))
        assert q["item"]["question_event"] == int(q["event"]["id"][1:])
        for bad_decision in ("maybe", "", None):
            with pytest.raises(ci.InvalidRequestError):
                write(conn, {"op": "decide", "actor": OWNER, "item_uid": uid2, "expected_version": 2, "decision": bad_decision}, now=ts(16))
        can = write(conn, {"op": "cancel", "actor": OWNER, "item_uid": uid2, "expected_version": 2, "reason": "abandon"}, now=ts(17))
        assert can["item"]["pending_question_uid"] is None and can["item"]["state"] == "canceled"
        conn.close()

    def test_open_work_blocks_done_and_force_requires_owner_reason(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        # 1) orca dispatch link is active work
        a = add_item(conn, title="dispatch open")
        uid = a["item"]["item_uid"]
        write(conn, {"op": "link", "actor": OWNER, "item_uid": uid, "expected_version": 1, "kind": "dispatch", "ref": "run-1"}, now=ts(1))
        with pytest.raises(ci.ItemHasOpenWorkError) as excinfo:
            write(conn, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 2}, now=ts(2))
        assert excinfo.value.status_code == 409
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 2, "force": True}, now=ts(3))
        with pytest.raises(ci.NotOwnerError):
            write(conn, {"op": "done", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 2, "force": True, "reason": "merge"}, now=ts(3))
        forced = write(conn, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 2, "force": True, "reason": "merged anyway"}, now=ts(4))
        assert forced["item"]["state"] == "done" and forced["item"]["close_note"] == "merged anyway"
        assert forced["event"]["data"]["force"] is True
        # 2) legacy upstream work link blocks done and is revoked on done
        b = add_item(conn, title="legacy work")
        uid2 = b["item"]["item_uid"]
        insert_legacy_link(conn, uid2, "work", "run-legacy", now=ts(5))
        with pytest.raises(ci.ItemHasOpenWorkError):
            write(conn, {"op": "done", "actor": OWNER, "item_uid": uid2, "expected_version": 1}, now=ts(6))
        # cancel is allowed while work is active, and revokes legacy links on terminal
        done2 = write(conn, {"op": "cancel", "actor": OWNER, "item_uid": uid2, "expected_version": 1, "reason": "superseded"}, now=ts(7))
        assert done2["item"]["state"] == "canceled"
        assert done2["links"] == []
        assert conn.execute("SELECT COUNT(*) FROM active_item_links WHERE item_uid = ?", (uid2,)).fetchone()[0] == 0
        assert conn.execute("SELECT revoked_at FROM item_links WHERE item_uid = ?", (uid2,)).fetchone()[0] == ts(7)
        # force done also revokes legacy links
        f2 = add_item(conn, title="legacy force", now=ts(7))
        fuid = f2["item"]["item_uid"]
        insert_legacy_link(conn, fuid, "work", "run-legacy-2", now=ts(7))
        forced2 = write(conn, {"op": "done", "actor": OWNER, "item_uid": fuid, "expected_version": 1, "force": True, "reason": "merged"}, now=ts(8))
        assert forced2["item"]["state"] == "done" and forced2["links"] == []
        assert conn.execute("SELECT COUNT(*) FROM active_item_links WHERE item_uid = ?", (fuid,)).fetchone()[0] == 0
        # 3) cat_runs active status blocks done
        c = add_item(conn, title="run queued")
        uid3 = c["item"]["item_uid"]
        insert_cat_run(conn, "run_q", "cat_a", uid3, "queued", now=ts(8))
        with pytest.raises(ci.ItemHasOpenWorkError):
            write(conn, {"op": "done", "actor": OWNER, "item_uid": uid3, "expected_version": 1}, now=ts(9))
        conn.execute("UPDATE cat_runs SET status = 'completed' WHERE run_id = 'run_q'")
        assert write(conn, {"op": "done", "actor": OWNER, "item_uid": uid3, "expected_version": 1}, now=ts(10))["item"]["state"] == "done"
        # 4) pr/url links are not active work
        d = add_item(conn, title="pr link", links=[{"kind": "pr", "ref": "pr/2"}, {"kind": "url", "ref": "https://x"}])
        assert write(conn, {"op": "done", "actor": OWNER, "item_uid": d["item"]["item_uid"], "expected_version": 1}, now=ts(11))["item"]["state"] == "done"
        # 5) status=done via PATCH follows the same rules
        e = add_item(conn, title="set done")
        uid5 = e["item"]["item_uid"]
        write(conn, {"op": "link", "actor": OWNER, "item_uid": uid5, "expected_version": 1, "kind": "dispatch", "ref": "run-5"}, now=ts(12))
        with pytest.raises(ci.ItemHasOpenWorkError):
            write(conn, {"op": "set", "actor": OWNER, "item_uid": uid5, "expected_version": 2, "status": "done"}, now=ts(13))
        ok = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid5, "expected_version": 2, "status": "done", "force": True, "reason": "ok"}, now=ts(14))
        assert ok["item"]["state"] == "done"
        conn.close()

    def test_waiting_rules_and_cat_lease_claim(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="wait", cat_id="cat_a", actor=cat("cat_a"))
        uid = a["item"]["item_uid"]
        write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 1, "status": "working"}, now=ts(1))
        future = ts(3600, base=ts(2))
        bad_specs = [
            {"status": "waiting"},
            {"status": "waiting", "wait_note": "note only"},
            {"status": "waiting", "wait_until": future},
            {"status": "waiting", "wait_note": "", "wait_until": future},
            {"status": "waiting", "wait_note": "a" * 201, "wait_until": future},
            {"status": "waiting", "wait_note": "line\nbreak", "wait_until": future},
            {"status": "waiting", "wait_note": "ok", "wait_until": "2026-03-10T11:00:00+00:00"},
            {"status": "waiting", "wait_note": "ok", "wait_until": "2030-01-01T00:00:00"},
            {"status": "waiting", "wait_note": "ok", "wait_until": "not-a-date"},
        ]
        for extra in bad_specs:
            spec = {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 2}
            spec.update(extra)
            with pytest.raises(ci.InvalidRequestError):
                write(conn, spec, now=ts(2))
        with pytest.raises(ci.InvalidRequestError):
            # wait_note only allowed when status=waiting
            write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 2, "comment": "x", "status": "working", "wait_note": "n"}, now=ts(2))
        w = write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 2, "status": "waiting", "wait_note": "follow up", "wait_until": future}, now=ts(2))
        assert w["item"]["state"] == "waiting"
        wait = ci.show_item(conn, uid, now=ts(3))["wait"]
        assert wait is not None and wait["note"] == "follow up" and wait["wake_at"] == future and wait["expected_version"] == 3
        assert wait["lease_owner"] is None and wait["fencing_token"] == 0
        # cat wake without lease -> 409 item_changed / wait_claim_required, no state change
        before = item_count(conn, uid)
        with pytest.raises(ci.ItemChangedError) as excinfo:
            write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 3, "status": "working"}, now=ts(4))
        assert excinfo.value.details["reason"] == "wait_claim_required"
        assert ci.show_item(conn, uid, now=ts(4))["item"]["state"] == "waiting"
        assert item_count(conn, uid) == before
        # expired lease -> still wait_claim_required
        conn.execute("UPDATE item_waiting_asks SET lease_owner='cat_a', lease_expires_at=?, fencing_token=7 WHERE item_uid=?", (ts(0), uid))
        with pytest.raises(ci.ItemChangedError):
            write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 3, "status": "working", "wait_id": wait["wait_id"], "fencing_token": 7}, now=ts(5))
        # live lease but wrong fencing token -> wait_claim_required
        conn.execute("UPDATE item_waiting_asks SET lease_expires_at=?, fencing_token=7 WHERE item_uid=?", (ts(3600, base=ts(5)), uid))
        with pytest.raises(ci.ItemChangedError):
            write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 3, "status": "working", "fencing_token": 6}, now=ts(5))
        # live lease + right token -> wakes, wait row removed, wait_ended emitted
        woke = write(conn, {"op": "set", "actor": cat("cat_a"), "item_uid": uid, "expected_version": 3, "status": "working", "wait_id": wait["wait_id"], "fencing_token": 7}, now=ts(6))
        assert woke["item"]["state"] == "working" and [e["kind"] for e in woke["events"]] == ["status", "wait_ended"]
        assert ci.show_item(conn, uid, now=ts(6))["wait"] is None
        # owner can wake without a lease; status=done from waiting also ends the wait
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 4, "status": "waiting", "wait_note": "again", "wait_until": future}, now=ts(7))
        d = write(conn, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 5}, now=ts(8))
        assert d["item"]["state"] == "done" and [e["kind"] for e in d["events"]] == ["status", "wait_ended"]
        assert ci.show_item(conn, uid, now=ts(8))["wait"] is None
        conn.close()

    def test_set_semantics_edit_status_comment_and_noop(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="set", description="d0", done_means="dm0")
        uid = a["item"]["item_uid"]
        # no-op: PATCH with same values -> 200, no event, no version bump, no mail
        owed = ci.list_owed_mail(conn)["count"]
        noop = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "title": "set", "description": "d0"}, now=ts(1))
        assert noop["events"] == [] and noop["action"] is None and noop["version"] == 1 and noop["noop"] is True
        assert item_count(conn, uid) == 1 and ci.list_owed_mail(conn)["count"] == owed
        # status same as current + comment -> only commented event
        r = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "status": "planned", "comment": "just a note"}, now=ts(2))
        assert [e["kind"] for e in r["events"]] == ["commented"] and r["version"] == 2
        # comment without status in set -> 400
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 2, "comment": "only"}, now=ts(3))
        # comment alone via /comment works
        c = write(conn, {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 2, "text": "solo"}, now=ts(4))
        assert c["events"][0]["kind"] == "commented" and c["events"][0]["data"] == {"text": "solo"}
        # edit + status + comment in one action share one action id/version
        r = write(
            conn,
            {
                "op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 3,
                "title": "set2", "done_means": "dm1", "status": "working", "comment": "go",
            },
            now=ts(5),
        )
        assert [e["kind"] for e in r["events"]] == ["edited", "status", "commented"]
        assert len({e["action"] for e in r["events"]}) == 1 and r["action"] == r["events"][0]["id"]
        assert r["version"] == 4 and r["item"]["title"] == "set2" and r["item"]["done_means"] == "dm1"
        assert r["events"][0]["data"] == {"title": "set2", "done_means": "dm1"}
        assert sum(1 for e in r["events"] if e["mail"] == "owed") == 1
        # edited + status same -> edited only? status same is dropped, edited event remains
        r = write(conn, {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 4, "title": "set3", "status": "working"}, now=ts(6))
        assert [e["kind"] for e in r["events"]] == ["edited"] and r["version"] == 5
        conn.close()

    def test_reassign_semantics_and_validation(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="reassign", cat_id="bot_a")
        uid = a["item"]["item_uid"]
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "reassign", "actor": OWNER, "item_uid": uid, "expected_version": 1, "assignee_kind": "bot"}, now=ts(1))
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "reassign", "actor": OWNER, "item_uid": uid, "expected_version": 1, "assignee_kind": "bot", "assignee_id": "  "}, now=ts(1))
        with pytest.raises(ci.InvalidRequestError):
            write(conn, {"op": "reassign", "actor": OWNER, "item_uid": uid, "expected_version": 1, "assignee_kind": "weird", "assignee_id": "x"}, now=ts(1))
        r = write(conn, {"op": "reassign", "actor": OWNER, "item_uid": uid, "expected_version": 1, "assignee_kind": "group", "assignee_id": "grp_1"}, now=ts(2))
        assert r["item"]["assignee_kind"] == "group" and r["item"]["cat_id"] == "bot_a"
        assert r["events"][0]["data"] == {"from": {"kind": "bot", "id": "bot_a"}, "to": {"kind": "group", "id": "grp_1"}}
        assert r["assignee"] == {"kind": "group", "id": "grp_1"}
        r = write(conn, {"op": "reassign", "actor": OWNER, "item_uid": uid, "expected_version": 2, "assignee_kind": "owner"}, now=ts(3))
        assert r["item"]["assignee_kind"] == "owner" and r["item"]["cat_id"] == "bot_a"
        r = write(conn, {"op": "reassign", "actor": OWNER, "item_uid": uid, "expected_version": 3, "assignee_kind": "bot", "assignee_id": "bot_b"}, now=ts(4))
        assert r["item"]["assignee_kind"] == "bot" and r["item"]["cat_id"] == "bot_b"
        # reassigned cat can now operate as assignee; old cat cannot
        r = write(conn, {"op": "comment", "actor": cat("bot_b"), "item_uid": uid, "expected_version": 4, "text": "hi"}, now=ts(5))
        assert r["version"] == 5
        with pytest.raises(ci.NotOwnerError):
            write(conn, {"op": "comment", "actor": cat("bot_a"), "item_uid": uid, "expected_version": 5, "text": "hi"}, now=ts(6))
        conn.close()

    def test_limits_leave_no_side_effects(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        bad_adds = [
            {"title": "x" * 201},
            {"title": "   "},
            {"title": "ok", "description": "d" * 20001},
            {"title": "ok", "done_means": "m" * 2001},
            {"title": "ok", "links": [{"kind": "url", "ref": f"r{i}"} for i in range(1001)]},
            {"title": "ok", "links": [{"kind": "bogus", "ref": "x"}]},
            {"title": "ok", "links": [{"kind": "url", "ref": ""}]},
            {"title": "ok", "assignee_kind": "weird"},
            {"title": "ok", "source": "cat_todo"},
            {"title": "ok", "initial_status": "done"},
        ]
        for extra in bad_adds:
            with pytest.raises(ci.InvalidRequestError):
                add_item(conn, **extra)
        assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM item_events").fetchone()[0] == 0
        a = add_item(conn, title="ok", description="d" * 20000, done_means="m" * 2000)
        uid = a["item"]["item_uid"]
        assert len(a["item"]["description"]) == 20000
        bad_writes = [
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "title": "x" * 201},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "description": "d" * 20001},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "done_means": "m" * 2001},
            {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1, "text": "t" * 8001},
            {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1, "text": ""},
            {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1},
            {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 1, "days": 0},
            {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 1, "days": 366},
            {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 1, "days": 1, "until": "2030-01-01T00:00:00+00:00"},
            {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 1},
            {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 1, "until": "2030-01-01T00:00:00"},
            {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 1, "until": "garbage"},
            {"op": "cancel", "actor": OWNER, "item_uid": uid, "expected_version": 1, "reason": ""},
            {"op": "cancel", "actor": OWNER, "item_uid": uid, "expected_version": 1},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "status": "bogus"},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "status": "working", "question": "q"},
            {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1},
            {"op": "bogus", "actor": OWNER, "item_uid": uid, "expected_version": 1},
        ]
        for spec in bad_writes:
            with pytest.raises(ci.InvalidRequestError):
                write(conn, spec, now=ts(5))
        shown = ci.show_item(conn, uid, now=ts(5))
        assert shown["item"]["version"] == 1 and len(shown["events"]) == 1
        assert ci.list_owed_mail(conn)["count"] == 1
        # actor validation
        for actor in ({"kind": "robot", "id": "x"}, {"kind": "owner", "id": ""}, {"kind": "cat", "id": None}, None):
            with pytest.raises(ci.InvalidRequestError):
                ci.apply_action(conn, {"op": "add", "actor": actor, "title": "actor", "cat_id": "cat_a"}, now=ts(5))
        # list validation
        for kwargs in ({"limit": 0}, {"limit": 101}, {"limit": True}, {"limit": "5"}, {"stale_days": 0}, {"stale_days": 366}, {"stale_days": True}, {"state": "weird"}, {"cursor": "bad-cursor"}):
            with pytest.raises(ci.InvalidRequestError):
                ci.list_items(conn, now=ts(5), **kwargs)
        with pytest.raises(ci.InvalidRequestError):
            ci.show_item(conn, uid, now=ts(5), stale_days=0)
        with pytest.raises(ci.NotFoundError):
            ci.show_item(conn, "item_missing", now=ts(5))
        conn.close()


# --------------------------------------------------------------------------- #
# 5. stale / snooze / needs_you / list counts & pagination / orca internal
# --------------------------------------------------------------------------- #
class TestStaleSnoozeAndList:
    def test_stale_boundary_and_active_work_exemptions(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="aging", now=ts(0))
        uid = a["item"]["item_uid"]
        # exactly 5 days later -> stale (<= threshold)
        assert ci.show_item(conn, uid, now=ts(5 * 86400))["item"]["stale"] is True
        assert ci.show_item(conn, uid, now=ts(5 * 86400 - 1))["item"]["stale"] is False
        assert ci.show_item(conn, uid, now=ts(4 * 86400))["item"]["stale"] is False
        assert ci.show_item(conn, uid, now=ts(5 * 86400), stale_days=6)["item"]["stale"] is False
        # active orca dispatch link prevents stale
        write(conn, {"op": "link", "actor": ORCA, "item_uid": uid, "expected_version": 1, "kind": "dispatch", "ref": "dispatch:cat_a:r1"}, now=ts(0))
        assert ci.show_item(conn, uid, now=ts(10 * 86400))["item"]["stale"] is False
        # removed dispatch link -> stale again (last_activity still T0 because orca writes don't bump it)
        write(conn, {"op": "unlink", "actor": ORCA, "item_uid": uid, "expected_version": 2, "kind": "dispatch", "ref": "dispatch:cat_a:r1"}, now=ts(0))
        assert ci.show_item(conn, uid, now=ts(10 * 86400))["item"]["last_activity_at"] == ts(0)
        assert ci.show_item(conn, uid, now=ts(10 * 86400))["item"]["stale"] is True
        # legacy work link prevents stale
        b = add_item(conn, title="legacy", now=ts(0))
        uid2 = b["item"]["item_uid"]
        insert_legacy_link(conn, uid2, "work", "run-old", now=ts(0))
        assert ci.show_item(conn, uid2, now=ts(10 * 86400))["item"]["stale"] is False
        # cat_runs active (queued/running) prevents stale; completed does not
        c = add_item(conn, title="run", cat_id="cat_c", now=ts(0))
        uid3 = c["item"]["item_uid"]
        insert_cat_run(conn, "run_active", "cat_c", uid3, "queued", now=ts(0))
        assert ci.show_item(conn, uid3, now=ts(10 * 86400))["item"]["stale"] is False
        conn.execute("UPDATE cat_runs SET status='running' WHERE run_id='run_active'")
        assert ci.show_item(conn, uid3, now=ts(10 * 86400))["item"]["stale"] is False
        conn.execute("UPDATE cat_runs SET status='completed' WHERE run_id='run_active'")
        assert ci.show_item(conn, uid3, now=ts(10 * 86400))["item"]["stale"] is True
        # done/canceled/needs_you are never stale; waiting is eligible
        d = add_item(conn, title="states", cat_id="cat_d", now=ts(0))
        uid4 = d["item"]["item_uid"]
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid4, "expected_version": 1, "status": "waiting", "wait_note": "w", "wait_until": ts(3600)}, now=ts(0))
        assert ci.show_item(conn, uid4, now=ts(10 * 86400))["item"]["stale"] is True
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid4, "expected_version": 2, "status": "needs_you", "question": "q"}, now=ts(0))
        assert ci.show_item(conn, uid4, now=ts(10 * 86400))["item"]["stale"] is False
        write(conn, {"op": "done", "actor": OWNER, "item_uid": uid4, "expected_version": 3}, now=ts(0))
        assert ci.show_item(conn, uid4, now=ts(10 * 86400))["item"]["stale"] is False
        conn.close()

    def test_snooze_expiry_stale_formula(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="snoozed", now=ts(0))
        uid = a["item"]["item_uid"]
        r = write(conn, {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 1, "until": "2026-03-16T12:00:00Z"}, now=ts(0))
        assert r["item"]["snoozed_until"] == "2026-03-16T12:00:00.000+00:00"
        assert r["item"]["last_activity_at"] == ts(0)
        # active snooze: hidden from default list, shown with include_snoozed, never stale
        day5 = ci.list_items(conn, now=ts(5 * 86400))
        assert day5["items"] == [] and day5["counts"]["open"] == 1 and day5["counts"]["stale"] == 0
        hidden = ci.list_items(conn, now=ts(5 * 86400), include_snoozed=True)["items"][0]
        assert hidden["snoozed"] is True and hidden["stale"] is False and hidden["snoozed_until"] == "2026-03-16T12:00:00.000+00:00"
        # just after expiry: last_effective = max(T0, T0+6d) = T0+6d -> not stale until T0+11d
        just_after = ts(6 * 86400 + 1)
        item_ja = ci.show_item(conn, uid, now=just_after)["item"]
        assert item_ja["snoozed"] is False and item_ja["stale"] is False
        # at T0+11d+1s threshold = T0+6d+1s >= effective T0+6d -> stale
        item_late = ci.show_item(conn, uid, now=ts(11 * 86400 + 1))["item"]
        assert item_late["stale"] is True
        assert ci.show_item(conn, uid, now=ts(11 * 86400 - 1))["item"]["stale"] is False
        # unsnooze clears and restores first-second stale semantics? last_activity stays T0
        un = write(conn, {"op": "unsnooze", "actor": OWNER, "item_uid": uid, "expected_version": 2}, now=ts(6 * 86400 + 10))
        assert un["item"]["snoozed_until"] is None and un["item"]["last_activity_at"] == ts(0)
        # snooze without until uses now+days (includes current time)
        sn = write(conn, {"op": "snooze", "actor": OWNER, "item_uid": uid, "expected_version": 3, "days": 2}, now=ts(6 * 86400 + 20))
        assert sn["item"]["snoozed_until"] == ts(8 * 86400 + 20)
        conn.close()

    def test_needs_you_counts_list_filters_and_pagination(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="needs you 1", cat_id="bot_a", chat_id="chat_a", now=ts(0))
        uid_a = a["item"]["item_uid"]
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid_a, "expected_version": 1, "status": "needs_you", "question": "q?"}, now=ts(1))
        b = add_item(conn, title="needs you snoozed", cat_id="bot_a", chat_id="chat_a", now=ts(2))
        uid_b = b["item"]["item_uid"]
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid_b, "expected_version": 1, "status": "needs_you", "question": "q?"}, now=ts(3))
        write(conn, {"op": "snooze", "actor": OWNER, "item_uid": uid_b, "expected_version": 2, "days": 2}, now=ts(4))
        c = add_item(conn, title="working", cat_id="bot_b", chat_id="chat_b", now=ts(5))
        uid_c = c["item"]["item_uid"]
        write(conn, {"op": "set", "actor": OWNER, "item_uid": uid_c, "expected_version": 1, "status": "working"}, now=ts(6))
        d = add_item(conn, title="done", cat_id="bot_b", chat_id="chat_b", now=ts(7))
        uid_d = d["item"]["item_uid"]
        write(conn, {"op": "done", "actor": OWNER, "item_uid": uid_d, "expected_version": 1}, now=ts(8))
        now = ts(100)
        res = ci.list_items(conn, now=now)
        uids = {i["item_uid"] for i in res["items"]}
        assert uid_b not in uids and uid_d not in uids  # snoozed & closed hidden
        assert uids == {uid_a, uid_c}
        assert res["counts"] == {"open": 3, "needs_you": 1, "stale": 0}
        inc_s = ci.list_items(conn, now=now, include_snoozed=True)
        assert {i["item_uid"] for i in inc_s["items"]} == {uid_a, uid_b, uid_c}
        assert inc_s["counts"] == {"open": 3, "needs_you": 1, "stale": 0}
        assert ci.list_items(conn, now=now, include_closed=True)["count"] == 3
        only_needs = ci.list_items(conn, now=now, state="needs_you")
        assert [i["item_uid"] for i in only_needs["items"]] == [uid_a]
        detail = ci.show_item(conn, uid_b, now=now)["item"]
        assert detail["state"] == "needs_you" and detail["snoozed"] is True and detail["pending_question_uid"] is not None
        assert ci.list_items(conn, now=ts(7 * 86400))["counts"]["stale"] >= 1
        # cat actor scoping
        own = ci.list_items(conn, now=now, actor=cat("bot_a"), include_snoozed=True)
        assert {i["item_uid"] for i in own["items"]} == {uid_a, uid_b}
        with pytest.raises(ci.NotOwnerError):
            ci.list_items(conn, now=now, actor=cat("bot_a"), cat_id="bot_b")
        assert {i["item_uid"] for i in ci.list_items(conn, now=now, cat_id="bot_b")["items"]} == {uid_c}
        assert {i["item_uid"] for i in ci.list_items(conn, now=now, chat_id="chat_b")["items"]} == {uid_c}
        assert {i["item_uid"] for i in ci.list_items(conn, now=now, assignee="bot_b")["items"]} == {uid_c}
        assert {i["item_uid"] for i in ci.list_items(conn, now=now, assignee_id="bot_b", include_closed=True)["items"]} == {uid_c, uid_d}
        # pagination: create more working items in one cat, walk pages
        ids = []
        for i in range(5):
            x = add_item(conn, title=f"page {i}", cat_id="bot_p", now=ts(200 + i))
            ids.append(x["item"]["item_uid"])
        seen = []
        cursor = None
        pages = 0
        while True:
            page = ci.list_items(conn, now=now, cat_id="bot_p", limit=2, cursor=cursor)
            assert page["count"] == len(page["items"]) <= 2
            seen.extend(i["item_uid"] for i in page["items"])
            pages += 1
            cursor = page["next_cursor"]
            if cursor is None:
                break
        assert pages == 3 and len(seen) == 5 and len(set(seen)) == 5
        # newest first
        assert seen[0] == ids[-1] and seen[-1] == ids[0]
        assert ci.list_items(conn, now=now, cat_id="bot_p", limit=2)["next_cursor"] is not None
        # domain source filter: internal rows are never listed
        conn.close()

    def test_internal_rows_isolated_and_internal_helper_guarded(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        # internal row (e.g. cat_todo) directly inserted as internal writers do
        conn.execute(
            "INSERT INTO items(item_uid, cat_id, title, state, version, last_event_id, pending_question_uid, "
            "source, external_id, created_at, updated_at, terminal_at) "
            "VALUES ('item_internal_1', 'bot_i', 'todo', 'planned', 1, NULL, NULL, 'cat_todo', NULL, ?, ?, NULL)",
            (ts(0), ts(0)),
        )
        ci.ensure_orca_items_schema(conn, now=T0)
        # not visible to Items reads / writes
        assert ci.list_items(conn, now=ts(1))["items"] == []
        with pytest.raises(ci.NotFoundError):
            ci.show_item(conn, "item_internal_1", now=ts(1))
        with pytest.raises(ci.NotFoundError):
            write(conn, {"op": "comment", "actor": OWNER, "item_uid": "item_internal_1", "expected_version": 1, "text": "x"}, now=ts(1))
        with pytest.raises(ci.NotFoundError):
            write(conn, {"op": "done", "actor": OWNER, "item_uid": "item_internal_1", "expected_version": 1}, now=ts(1))
        assert conn.execute("SELECT version FROM items WHERE item_uid='item_internal_1'").fetchone()[0] == 1
        assert item_count(conn, "item_internal_1") == 0
        # guarded internal helper works only on internal rows and emits no Orca events
        updated = ci.update_internal_item(conn, "item_internal_1", title="todo v2", now=ts(2))
        assert updated["title"] == "todo v2" and updated["version"] == 1 and item_count(conn, "item_internal_1") == 0
        a = add_item(conn, title="domain row")
        with pytest.raises(ci.InvalidRequestError):
            ci.update_internal_item(conn, a["item"]["item_uid"], title="hijack", now=ts(3))
        assert ci.show_item(conn, a["item"]["item_uid"], now=ts(3))["item"]["title"] == "domain row"
        # internal rows never reserve owed mail and never appear in owed mail list
        conn.execute(
            "INSERT INTO item_events(item_uid, seq, event_type, from_state, to_state, version, actor, actor_kind, "
            "reason, payload, occurred_at, orca_kind, action, mail, mail_chat_id) "
            "VALUES ('item_internal_1', 1, 'transition', 'planned', 'planned', 1, 'cat', 'cat', NULL, '{}', ?, 'commented', 1, 'owed', 'bot_i')",
            (ts(4),),
        )
        mail = ci.list_owed_mail(conn)
        assert all(m["item_uid"] != "item_internal_1" for m in mail["mail"])
        conn.close()


# --------------------------------------------------------------------------- #
# 6. read-only snapshot / floors / real worker
# --------------------------------------------------------------------------- #
def _state_fingerprint(path: Path) -> tuple:
    entries = []
    for p in sorted(path.parent.iterdir(), key=lambda x: x.name):
        if p.name.startswith(path.name) or p.name == path.name:
            st = p.stat()
            entries.append((p.name, st.st_size, st.st_mtime_ns))
    return tuple(entries)


class TestReadOnlySnapshotAndFloor:
    def test_snapshot_available_read_only_no_writes_to_files(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="snap", description="body", now=ts(0))
        uid = a["item"]["item_uid"]
        write(conn, {"op": "comment", "actor": ORCA, "item_uid": uid, "expected_version": 1, "text": "auto"}, now=ts(10))
        conn.close()
        assert not (tmp_path / "cats.db-wal").exists() and not (tmp_path / "cats.db-shm").exists()
        fp_before = _state_fingerprint(db)
        digest_before = hashlib.sha256(db.read_bytes()).hexdigest()
        snap = ci.read_only_snapshot(db, reason="upstream_schema_newer")
        assert snap.available is True and snap.read_only_reason == "upstream_schema_newer"
        res = snap.list_items(now=ts(20))
        assert res["read_only"] is True and res["read_only_reason"] == "upstream_schema_newer"
        assert res["count"] == 1 and res["items"][0]["item_uid"] == uid
        assert res["items"][0]["description"] == "body"
        assert res["counts"] == {"open": 1, "needs_you": 0, "stale": 0}
        detail = snap.show_item(uid, now=ts(20))
        assert detail is not None and detail["read_only"] is True
        assert detail["read_only_reason"] == "upstream_schema_newer"
        assert detail["item"]["item_uid"] == uid
        assert [e["kind"] for e in detail["events"]] == ["commented", "made"]
        assert snap.show_item("item_missing", now=ts(20)) is None
        assert snap.list_owed_mail()["count"] == 1
        assert _state_fingerprint(db) == fp_before
        assert hashlib.sha256(db.read_bytes()).hexdigest() == digest_before
        assert not (tmp_path / "cats.db-wal").exists() and not (tmp_path / "cats.db-shm").exists()
        assert not (tmp_path / "cats.db-journal").exists()

    def test_snapshot_refuses_non_empty_wal_or_shm_or_journal(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="wal", now=ts(0))
        uid = a["item"]["item_uid"]
        conn.close()
        wal = tmp_path / "cats.db-wal"
        wal.write_bytes(b"x" * 64)
        fp_before = _state_fingerprint(db)
        digest_before = hashlib.sha256(db.read_bytes()).hexdigest()
        snap = ci.read_only_snapshot(db, reason="upstream_schema_newer")
        assert snap.available is False and snap.read_only_reason == "snapshot_unavailable"
        res = snap.list_items(now=ts(20))
        assert res["items"] == [] and res["count"] == 0 and res["read_only"] is True
        assert res["read_only_reason"] == "snapshot_unavailable"
        assert res["counts"] == {"open": 0, "needs_you": 0, "stale": 0}
        assert snap.show_item(uid, now=ts(20)) is None
        mail = snap.list_owed_mail()
        assert mail["mail"] == [] and mail["read_only_reason"] == "snapshot_unavailable"
        assert _state_fingerprint(db) == fp_before
        assert hashlib.sha256(db.read_bytes()).hexdigest() == digest_before
        # -shm alone (even zero-sized) also refuses
        wal.unlink()
        shm = tmp_path / "cats.db-shm"
        shm.write_bytes(b"")
        fp2 = _state_fingerprint(db)
        snap2 = ci.read_only_snapshot(db)
        assert snap2.list_items(now=ts(20))["read_only_reason"] == "snapshot_unavailable"
        assert snap2.show_item(uid, now=ts(20)) is None
        assert _state_fingerprint(db) == fp2
        shm.unlink()
        # non-empty rollback journal also refuses
        journal = tmp_path / "cats.db-journal"
        journal.write_bytes(b"hot-journal")
        fp3 = _state_fingerprint(db)
        assert ci.read_only_snapshot(db).list_items(now=ts(20))["read_only_reason"] == "snapshot_unavailable"
        assert _state_fingerprint(db) == fp3
        journal.unlink()
        # once clean, snapshot works again
        assert ci.read_only_snapshot(db, reason="upstream_schema_newer").list_items(now=ts(20))["count"] == 1

    def test_snapshot_on_missing_db_and_pre_adapter_schema(self, tmp_path):
        missing = tmp_path / "nope.db"
        snap = ci.read_only_snapshot(missing)
        res = snap.list_items(now=T0)
        assert res["items"] == [] and res["read_only_reason"] == "snapshot_unavailable"
        assert not missing.exists()
        # pre-adapter upstream-only DB (no orca columns/tables)
        path = tmp_path / "old.db"
        conn = sqlite3.connect(str(path), isolation_level=None)
        upstream_items_store.apply_items_schema(conn)
        conn.execute(
            "INSERT INTO items(item_uid, cat_id, title, state, version, last_event_id, pending_question_uid, "
            "source, external_id, created_at, updated_at, terminal_at) "
            "VALUES ('item_old_1', 'bot_o', 'Old row', 'working', 2, 2, NULL, 'explicit_handoff', ?, ?, ?, NULL)",
            (json.dumps({"description": "old handoff", "chat_id": "chat-old"}), ts(0), ts(50)),
        )
        conn.execute(
            "INSERT INTO item_events(item_uid, seq, event_type, from_state, to_state, version, actor, actor_kind, "
            "reason, payload, occurred_at) VALUES ('item_old_1', 1, 'created', NULL, 'planned', 1, 'owner', 'owner', NULL, ?, ?)",
            (json.dumps({"cat_id": "bot_o", "source": "explicit_handoff", "external_id": json.dumps({"description": "old handoff", "chat_id": "chat-old"})}), ts(0)),
        )
        conn.execute(
            "INSERT INTO item_events(item_uid, seq, event_type, from_state, to_state, version, actor, actor_kind, "
            "reason, payload, occurred_at) VALUES ('item_old_1', 2, 'transition', 'planned', 'working', 2, 'runner', 'system', NULL, '{}', ?)",
            (ts(50),),
        )
        conn.close()
        snap = ci.read_only_snapshot(path, reason="upstream_schema_newer")
        res = snap.list_items(now=ts(100))
        assert res["count"] == 1
        it = res["items"][0]
        assert it["item_uid"] == "item_old_1" and it["state"] == "working" and it["description"] == "old handoff"
        assert it["chat_id"] == "chat-old" and it["assignee_kind"] == "bot" and it["links"] == []
        assert it["mail_summary"] == {"owed": 0, "sent": 0, "last_owed_event": None}
        detail = snap.show_item("item_old_1", now=ts(100))
        assert [e["kind"] for e in detail["events"]] == ["status", "made"]
        assert [e["legacy_event_type"] for e in detail["events"]] == ["transition", "created"]

    def test_adapter_floor_two_blocks_writes_and_preserves_data(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="floor", now=ts(0))
        uid = a["item"]["item_uid"]
        conn.execute("UPDATE orca_item_meta SET value = '2', updated_at = ? WHERE key = 'write_floor'", (ts(1),))
        fp_before = _state_fingerprint(db)
        digest_before = hashlib.sha256(db.read_bytes()).hexdigest()
        # fresh connection: migration returns read_only without DDL
        conn.close()
        conn = connect(db)
        ensured = ci.ensure_orca_items_schema(conn, now=ts(2))
        assert ensured.status == "read_only" and ensured.applied == ()
        assert ensured.read_only_reason == "adapter_schema_newer"
        meta = dict(conn.execute("SELECT key, value FROM orca_item_meta").fetchall())
        assert meta["write_floor"] == "2" and meta["adapter_version"] == "1"
        for spec in (
            {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1, "text": "x"},
            {"op": "opened", "actor": OWNER, "item_uid": uid, "expected_version": 1},
            {"op": "mark_mail_sent", "actor": OWNER, "event_id": "e1"},
            {"op": "add", "actor": OWNER, "title": "new", "cat_id": "cat_a"},
        ):
            with pytest.raises(ci.ItemsReadOnlyError) as excinfo:
                ci.apply_action(conn, spec, now=ts(3))
            assert excinfo.value.details["reason"] == "adapter_schema_newer"
            assert excinfo.value.headers == {"X-Cats-Read-Only": "1"}
        shown = ci.show_item(conn, uid, now=ts(3))
        assert shown["item"]["version"] == 1 and len(shown["events"]) == 1
        assert ci.list_owed_mail(conn)["count"] == 1
        conn.close()
        assert hashlib.sha256(db.read_bytes()).hexdigest() == digest_before
        # sync runtime mode with a fake RUNNING worker + immutable probe
        mode = ci.items_runtime_mode(SimpleNamespace(state="running"), db)
        assert mode.read_only is True and mode.writable is False
        assert mode.read_only_reason == "adapter_schema_newer"
        # read-only snapshot still serves data
        snap = ci.read_only_snapshot(db, reason=mode.read_only_reason)
        assert snap.list_items(now=ts(3))["count"] == 1
        assert snap.list_items(now=ts(3))["read_only_reason"] == "adapter_schema_newer"

    def test_runtime_mode_state_matrix(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        ci.ensure_orca_items_schema(conn, now=T0)
        conn.close()
        assert ci.items_runtime_mode(SimpleNamespace(state="running"), db).to_dict()["status"] == "ok"
        ro = ci.items_runtime_mode(SimpleNamespace(state="read_only"), db)
        assert ro.read_only is True and ro.read_only_reason == "upstream_schema_newer" and ro.writable is False
        for state in ("new", "starting", "failed", "closing", "closed", None):
            worker = None if state is None else SimpleNamespace(state=state)
            mode = ci.items_runtime_mode(worker, db)
            assert mode.writable is False and mode.read_only is False and mode.unavailable is True
            assert mode.unavailable_reason == "worker_unavailable"
            with pytest.raises(ci.ItemsUnavailableError) as excinfo:
                asyncio.run(ci.write_action(worker, db, {"op": "add", "actor": OWNER, "title": "x", "cat_id": "cat_a"}))
            assert excinfo.value.code == "items_unavailable" and excinfo.value.status_code == 503


class TestRealWorker:
    def test_worker_happy_path_write_read_mail_sent_and_close(self, tmp_path):
        db = make_db(tmp_path)
        worker = upstream_db_worker.CatsDBWorker(db)

        async def scenario():
            await worker.start()
            assert worker.state.value == "running"
            mode = await ci.items_runtime_mode_async(worker, db)
            assert mode.writable is True and mode.read_only is False and mode.status == "ok"
            a = await ci.write_action(worker, db, {"op": "add", "actor": OWNER, "title": "live", "cat_id": "bot_a", "chat_id": "home"}, now=ts(0))
            uid = a["item"]["item_uid"]
            assert a["action"] == "e1" and a["owed_mail"]["event_id"] == "e1"
            r = await ci.write_action(
                worker, db,
                {"op": "set", "actor": OWNER, "item_uid": uid, "expected_version": 1, "status": "working", "comment": "go"},
                now=ts(10),
            )
            assert r["version"] == 2 and [e["kind"] for e in r["events"]] == ["status", "commented"]
            mail = await worker.submit(lambda c: ci.list_owed_mail(c))
            assert mail["count"] == 2
            sent = await ci.mark_mail_sent(worker, db, "e1", actor=OWNER, now=ts(20))
            assert sent["mail"] == "sent" and sent["sent_at"] == ts(20)
            sent_again = await ci.write_action(worker, db, {"op": "mark_mail_sent", "actor": OWNER, "event_id": "e1"}, now=ts(30))
            assert sent_again["sent_at"] == ts(20)
            assert (await worker.submit(lambda c: ci.list_owed_mail(c)))["count"] == 1
            done = await ci.write_action(worker, db, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 2}, now=ts(40))
            assert done["item"]["state"] == "done"
            # duplicate done with stale version -> item_closed (terminal guard before version)
            with pytest.raises(ci.ItemClosedError):
                await ci.write_action(worker, db, {"op": "done", "actor": OWNER, "item_uid": uid, "expected_version": 2}, now=ts(50))
            # not found through worker
            with pytest.raises(ci.NotFoundError):
                await ci.write_action(worker, db, {"op": "comment", "actor": OWNER, "item_uid": "item_nope", "expected_version": 1, "text": "x"}, now=ts(60))
            shown = await worker.submit(lambda c: ci.show_item(c, uid, now=ts(60)))
            assert shown["item"]["state"] == "done"
            assert ci.replay_item(shown["events"][::-1], item_uid=uid, now=ts(60)) == shown["item"]
            assert (await worker.submit(lambda c: ci.detect_bypass_writes(c, uid, now=ts(60)))) == []
            await worker.close()
            assert worker.state.value == "closed"
            mode_closed = ci.items_runtime_mode(worker, db)
            assert mode_closed.unavailable is True and mode_closed.read_only is False
            with pytest.raises(ci.ItemsUnavailableError):
                await ci.write_action(worker, db, {"op": "add", "actor": OWNER, "title": "after close", "cat_id": "bot_a"})

        asyncio.run(scenario())

    def test_worker_ws_running_adapter_floor_two_in_wal_blocks_writes(self, tmp_path):
        db = make_db(tmp_path)
        worker = upstream_db_worker.CatsDBWorker(db)

        async def scenario():
            await worker.start()
            a = await ci.write_action(worker, db, {"op": "add", "actor": OWNER, "title": "wal item", "cat_id": "bot_a"}, now=ts(0))
            uid = a["item"]["item_uid"]

            def bump(conn):
                return conn.execute("UPDATE orca_item_meta SET value='2', updated_at=? WHERE key='write_floor'", (ts(1),))

            # NOTE: keep the newer floor in the WAL (no passive checkpoint truncation)
            await worker.submit(bump)
            mode = await ci.items_runtime_mode_async(worker, db)
            assert mode.read_only is True and mode.read_only_reason == "adapter_schema_newer"
            before = await worker.submit(lambda conn: ci.show_item(conn, uid, now=ts(2)))
            with pytest.raises(ci.ItemsReadOnlyError) as excinfo:
                await ci.write_action(worker, db, {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1, "text": "blocked"}, now=ts(3))
            assert excinfo.value.details["reason"] == "adapter_schema_newer"
            after = await worker.submit(lambda conn: ci.show_item(conn, uid, now=ts(2)))
            assert after["item"] == before["item"] and len(after["events"]) == len(before["events"]) == 1
            await worker.close()

        asyncio.run(scenario())

    def test_worker_read_only_on_newer_upstream_schema(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        a = add_item(conn, title="newer db", now=ts(0))
        uid = a["item"]["item_uid"]
        # simulate a database written by a newer upstream generation: user_version
        # bumped beyond SCHEMA_VERSION while the known write floor stays readable.
        conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION + 1}")
        conn.close()
        assert not (tmp_path / "cats.db-wal").exists()
        fp_before = _state_fingerprint(db)
        digest_before = hashlib.sha256(db.read_bytes()).hexdigest()
        worker = upstream_db_worker.CatsDBWorker(db)

        async def scenario():
            await worker.start()
            assert worker.state.value == "read_only"
            sync_mode = ci.items_runtime_mode(worker, db)
            assert sync_mode.read_only is True and sync_mode.read_only_reason == "upstream_schema_newer"
            assert sync_mode.writable is False and sync_mode.unavailable is False
            async_mode = await ci.items_runtime_mode_async(worker, db)
            assert async_mode.read_only is True and async_mode.read_only_reason == "upstream_schema_newer"
            for spec in (
                {"op": "add", "actor": OWNER, "title": "blocked", "cat_id": "cat_a"},
                {"op": "comment", "actor": OWNER, "item_uid": uid, "expected_version": 1, "text": "x"},
                {"op": "opened", "actor": OWNER, "item_uid": uid, "expected_version": 1},
                {"op": "mark_mail_sent", "actor": OWNER, "event_id": "e1"},
            ):
                with pytest.raises(ci.ItemsReadOnlyError) as excinfo:
                    await ci.write_action(worker, db, spec, now=ts(5))
                assert excinfo.value.details["reason"] == "upstream_schema_newer"
                assert excinfo.value.headers == {"X-Cats-Read-Only": "1"}
            # snapshot read succeeds without materializing -wal/-shm
            snap = ci.read_only_snapshot(db, reason=sync_mode.read_only_reason)
            res = snap.list_items(now=ts(10))
            assert res["read_only"] is True and res["read_only_reason"] == "upstream_schema_newer"
            assert res["count"] == 1 and res["items"][0]["item_uid"] == uid
            detail = snap.show_item(uid, now=ts(10))
            assert detail["read_only"] is True and detail["item"]["title"] == "newer db"
            await worker.close()

        asyncio.run(scenario())
        assert not (tmp_path / "cats.db-wal").exists() and not (tmp_path / "cats.db-shm").exists()
        assert _state_fingerprint(db) == fp_before
        assert hashlib.sha256(db.read_bytes()).hexdigest() == digest_before

    def test_worker_failed_on_too_new_floor_is_unavailable_not_read_only(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        conn.execute("UPDATE schema_meta SET value = ? WHERE key = 'write_floor'", (str(SCHEMA_VERSION + 1),))
        conn.close()
        fp_before = _state_fingerprint(db)
        digest_before = hashlib.sha256(db.read_bytes()).hexdigest()
        worker = upstream_db_worker.CatsDBWorker(db)

        async def scenario():
            with pytest.raises(upstream_db_worker.schema.SchemaTooNewError):
                await worker.start()
            assert worker.state.value == "failed"
            mode = ci.items_runtime_mode(worker, db)
            assert mode.unavailable is True and mode.writable is False and mode.read_only is False
            assert mode.read_only_reason is None
            async_mode = await ci.items_runtime_mode_async(worker, db)
            assert async_mode.unavailable is True and async_mode.read_only is False
            with pytest.raises(ci.ItemsUnavailableError) as excinfo:
                await ci.write_action(worker, db, {"op": "add", "actor": OWNER, "title": "x", "cat_id": "cat_a"}, now=ts(1))
            assert excinfo.value.status_code == 503
            assert not isinstance(excinfo.value, ci.ItemsReadOnlyError)
            await worker.close()

        asyncio.run(scenario())
        assert hashlib.sha256(db.read_bytes()).hexdigest() == digest_before

    def test_worker_schema_migration_rollback_on_conflict_and_retry(self, tmp_path):
        db = make_db(tmp_path)
        conn = connect(db)
        conn.execute("CREATE INDEX idx_items_cat_number ON items(title)")
        conn.close()
        worker = upstream_db_worker.CatsDBWorker(db)

        async def scenario():
            await worker.start()
            assert worker.state.value == "running"
            with pytest.raises(ci.MigrationError):
                await ci.write_action(worker, db, {"op": "add", "actor": OWNER, "title": "x", "cat_id": "cat_a"}, now=ts(1))
            # whole tx rolled back: no orphan event, no item, no adapter columns committed
            counts = await worker.submit(lambda c: (c.execute("SELECT COUNT(*) FROM items").fetchone()[0], c.execute("SELECT COUNT(*) FROM item_events").fetchone()[0]))
            assert counts == (0, 0)
            cols = await worker.submit(lambda c: {r[1] for r in c.execute("PRAGMA table_info(items)")})
            assert "number" not in cols and "orca_item_meta" not in await worker.submit(lambda c: {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")})
            # resolve conflict and retry -> succeeds
            await worker.submit(lambda c: c.execute("DROP INDEX idx_items_cat_number"))
            out = await ci.write_action(worker, db, {"op": "add", "actor": OWNER, "title": "x", "cat_id": "cat_a"}, now=ts(2))
            assert out["item"]["state"] == "planned" and out["version"] == 1
            await worker.close()

        asyncio.run(scenario())