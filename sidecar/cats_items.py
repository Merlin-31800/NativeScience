"""Orca Items single-write engine for the Cats sidecar (P0A spec, batch B-ITEMS-P2A).

This module is the *only* authoritative writer for the Orca Items domain that
lives inside the sidecar-owned ``data_dir/cats.db``.  It is intentionally
self-contained (only the Python standard library + ``sqlite3``) so it can be
imported by ``sidecar/cats_host.py`` without importing the upstream ``cats``
package, while still being fully compatible with the upstream ``items`` /
``item_events`` / ``item_waiting_asks`` / ``item_links`` schema (v12).

What lives here
---------------
* Incremental adapter schema (``orca_item_*`` tables, additive columns on
  ``items`` / ``item_events`` / ``item_waiting_asks``, triggers, indexes),
  idempotent migration + legacy backfill + adapter write floor
  (:func:`ensure_orca_items_schema`).
* Runtime mode resolution (writable / read-only degraded / unavailable):
  :func:`items_runtime_mode`, :func:`items_runtime_mode_async`.
* Read-only immutable snapshot reader (:class:`ReadOnlySnapshot`,
  :func:`read_only_snapshot`) that never opens SQLite when a non-empty
  ``-wal``/``-shm``/``-journal`` exists.
* The single write entry point :func:`write_action` (and its synchronous core
  :func:`apply_action`) implementing 9 Orca event kinds, ``action``
  idempotency (``action = first event id``, never a business id), owed/sent
  mail reservation, Orca links, version + ``checked_links`` optimistic
  concurrency and the 8 Orca error codes.
* Read projections: :func:`list_items`, :func:`show_item`,
  :func:`list_events`, :func:`list_owed_mail`, :func:`get_active_links`,
  :func:`links_fingerprint`, :func:`replay_item`, :func:`detect_bypass_writes`.

Design notes / deliberate boundaries
------------------------------------
* Upstream ``items_store`` is read-only upstream code: we do not import it at
  module import time and we do not modify it.  All state transitions are
  performed by this module inside one ``BEGIN IMMEDIATE`` transaction
  (owned by ``CatsDBWorker.submit`` when running through the worker).
* ``write_action`` never touches internal object rows
  (``cat_mail/cat_todo/cat_connector/cat_automation/group_mention``); they are
  not Items-domain rows.  :func:`update_internal_item` is a guarded helper for
  the legacy internal writers (P2-B wiring).
* Timestamps are ISO-8601 UTC with millisecond precision (fixed width) so
  lexicographic comparison is chronological comparison.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import sqlite3
import sys
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, fields as dataclass_fields
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator, Mapping, Sequence

__all__ = [
    "ORCA_ITEMS_ADAPTER_VERSION",
    "UPSTREAM_SCHEMA_VERSION_FALLBACK",
    "STATES",
    "TERMINAL_STATES",
    "ORCA_EVENT_KINDS",
    "LEGACY_EVENT_KIND_MAP",
    "LINK_KINDS",
    "LEGACY_LINK_KIND_MAP",
    "INTERNAL_SOURCES",
    "ACTIVE_RUN_STATUSES",
    "DEFAULT_STALE_DAYS",
    "LIMITS",
    "ItemsError",
    "NotFoundError",
    "ItemNotFoundError",
    "ItemClosedError",
    "NotOwnerError",
    "ItemsReadOnlyError",
    "ItemsUnavailableError",
    "ItemChangedError",
    "ItemHasOpenWorkError",
    "QuestionClosedError",
    "InvalidRequestError",
    "MigrationError",
    "SchemaEnsureResult",
    "RuntimeMode",
    "Actor",
    "ActionSpec",
    "ReadOnlySnapshot",
    "ensure_orca_items_schema",
    "items_runtime_mode",
    "items_runtime_mode_async",
    "read_only_snapshot",
    "write_action",
    "apply_action",
    "mark_mail_sent",
    "update_internal_item",
    "get_active_links",
    "links_fingerprint",
    "list_items",
    "show_item",
    "list_events",
    "list_owed_mail",
    "replay_item",
    "detect_bypass_writes",
    "normalize_timestamp",
]

# --------------------------------------------------------------------------- #
# constants
# --------------------------------------------------------------------------- #
ORCA_ITEMS_ADAPTER_VERSION = 1
UPSTREAM_SCHEMA_VERSION_FALLBACK = 12

STATES: tuple[str, ...] = ("planned", "working", "waiting", "needs_you", "done", "canceled")
TERMINAL_STATES: frozenset[str] = frozenset({"done", "canceled"})
NON_TERMINAL_STATES: tuple[str, ...] = ("planned", "working", "waiting", "needs_you")

ORCA_EVENT_KINDS: tuple[str, ...] = (
    "made",
    "edited",
    "status",
    "commented",
    "linked",
    "reassigned",
    "snoozed",
    "unsnoozed",
    "wait_ended",
)
LEGACY_EVENT_KIND_MAP: dict[str, str] = {
    "created": "made",
    "transition": "status",
    "reopened": "status",
    "owner_decision": "commented",
}

LINK_KINDS: tuple[str, ...] = ("dispatch", "pr", "url", "file", "automation")
#: Read-only mapping of the upstream ``active_item_links.link_type`` values
#: into the 5 Orca link kinds.
LEGACY_LINK_KIND_MAP: dict[str, str] = {
    "work": "dispatch",
    "worktree": "file",
    "resource": "file",
    "external": "url",
}

INTERNAL_SOURCES: frozenset[str] = frozenset(
    {"cat_mail", "cat_todo", "cat_connector", "cat_automation", "group_mention"}
)

#: ``cat_runs.status`` values considered an active cat run for stale / done
#: open-work checks (runner status constants from upstream migrations v7).
ACTIVE_RUN_STATUSES: tuple[str, ...] = ("queued", "running")

DEFAULT_STALE_DAYS = 5

LIMITS: dict[str, int] = {
    "title": 200,
    "description": 20000,
    "done_means": 2000,
    "text": 8000,
    "question": 8000,
    "reason": 8000,
    "wait_note": 200,
    "links": 1000,
    "list_limit_default": 10,
    "list_limit_max": 100,
    "events_limit_default": 50,
    "events_limit_max": 50,
    "owed_mail_limit_default": 50,
    "owed_mail_limit_max": 100,
}

# Orca transition matrix: upstream matrix plus the Orca edges documented in
# P0A §2.2 (planned may go to waiting/needs_you/done; waiting may go to done).
ORCA_ALLOWED_TRANSITIONS: frozenset[tuple[str, str]] = frozenset(
    {
        ("planned", "working"),
        ("planned", "waiting"),
        ("planned", "needs_you"),
        ("planned", "done"),
        ("planned", "canceled"),
        ("working", "waiting"),
        ("working", "needs_you"),
        ("working", "done"),
        ("working", "canceled"),
        ("waiting", "working"),
        ("waiting", "needs_you"),
        ("waiting", "done"),
        ("waiting", "canceled"),
        ("needs_you", "working"),
        ("needs_you", "done"),
        ("needs_you", "canceled"),
    }
)

_UNSET = object()

ACTOR_KINDS: tuple[str, ...] = ("owner", "cat", "orca")
_DB_ACTOR_KIND = {"owner": "owner", "cat": "cat", "orca": "system"}
_OUT_ACTOR_KIND = {"owner": "owner", "cat": "cat", "system": "orca"}


# --------------------------------------------------------------------------- #
# errors
# --------------------------------------------------------------------------- #
class ItemsError(Exception):
    """Base class for all deliberate Items refusals (Orca error codes)."""

    code: str = "items_error"
    status_code: int = 500
    default_message: str = "items error"

    def __init__(
        self,
        message: str | None = None,
        *,
        details: Mapping[str, Any] | None = None,
        expected_version: int | None = None,
        current_version: int | None = None,
        reason: str | None = None,
    ) -> None:
        text = message if message else self.default_message
        super().__init__(text)
        self.message = text
        self.details: dict[str, Any] = dict(details) if details else {}
        if expected_version is not None:
            self.details.setdefault("expected_version", expected_version)
        if current_version is not None:
            self.details.setdefault("current_version", current_version)
        if reason is not None:
            self.details.setdefault("reason", reason)

    @property
    def status(self) -> int:
        return self.status_code

    @property
    def headers(self) -> dict[str, str]:
        return {}

    def to_dict(self) -> dict[str, Any]:
        error: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details:
            error["details"] = self.details
        return {"error": error}


class NotFoundError(ItemsError):
    code = "not_found"
    status_code = 404
    default_message = "not found"


# Convenience alias matching the upstream naming used in some call sites.
ItemNotFoundError = NotFoundError


class ItemClosedError(ItemsError):
    code = "item_closed"
    status_code = 409
    default_message = "item is closed"


class NotOwnerError(ItemsError):
    code = "not_owner"
    status_code = 403
    default_message = "not owner"


class ItemsReadOnlyError(ItemsError):
    code = "items_read_only"
    status_code = 409
    default_message = "items are read-only"

    def __init__(self, message: str | None = None, *, reason: str | None = None) -> None:
        super().__init__(message, reason=reason)

    @property
    def headers(self) -> dict[str, str]:
        return {"X-Cats-Read-Only": "1"}


class ItemsUnavailableError(ItemsError):
    code = "items_unavailable"
    status_code = 503
    default_message = "items are unavailable"


class ItemChangedError(ItemsError):
    code = "item_changed"
    status_code = 409
    default_message = "item changed; re-read and retry"


class ItemHasOpenWorkError(ItemsError):
    code = "item_has_open_work"
    status_code = 409
    default_message = "item has open work"


class QuestionClosedError(ItemsError):
    code = "question_closed"
    status_code = 409
    default_message = "question is closed"


class InvalidRequestError(ItemsError):
    code = "invalid_request"
    status_code = 400
    default_message = "invalid request"


class MigrationError(ItemsError):
    code = "items_unavailable"
    status_code = 503
    default_message = "orca items schema migration failed"


# --------------------------------------------------------------------------- #
# time helpers
# --------------------------------------------------------------------------- #
def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _parse_ts(value: Any) -> datetime:
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str):
        text = value.strip()
        if text.endswith("Z") or text.endswith("z"):
            text = text[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError as exc:
            raise InvalidRequestError(f"invalid ISO-8601 timestamp: {value!r}") from exc
    else:
        raise InvalidRequestError("timestamp must be an ISO-8601 string")
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _fmt_ts(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def normalize_timestamp(value: Any) -> str:
    """Normalize an ISO-8601 timestamp (or datetime) to UTC ISO-8601 ms."""

    return _fmt_ts(_parse_ts(value))


def _now_dt(now: Any = None) -> tuple[datetime, str]:
    if now is None:
        dt = datetime.now(timezone.utc)
    else:
        dt = _parse_ts(now)
    return dt, _fmt_ts(dt)


# --------------------------------------------------------------------------- #
# small sqlite helpers (row-factory agnostic)
# --------------------------------------------------------------------------- #
def _fetchall_dicts(conn: sqlite3.Connection, sql: str, params: Sequence[Any] = ()) -> list[dict[str, Any]]:
    cursor = conn.execute(sql, tuple(params))
    columns = [d[0] for d in (cursor.description or ())]
    return [dict(zip(columns, row)) for row in cursor.fetchall()]


def _fetchone_dict(conn: sqlite3.Connection, sql: str, params: Sequence[Any] = ()) -> dict[str, Any] | None:
    rows = _fetchall_dicts(conn, sql, params)
    return rows[0] if rows else None


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", (name,)
    ).fetchone()
    return row is not None


def _table_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    return [str(r[1]) for r in conn.execute(f"PRAGMA table_info({table})").fetchall()]


def _trigger_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ? LIMIT 1", (name,)
    ).fetchone()
    return row is not None


def _object_sql(conn: sqlite3.Connection, kind: str, name: str) -> str | None:
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type = ? AND name = ? LIMIT 1", (kind, name)
    ).fetchone()
    return None if row is None or row[0] is None else str(row[0])


@contextmanager
def _tx(conn: sqlite3.Connection) -> Iterator[bool]:
    """Own a ``BEGIN IMMEDIATE`` unit of work unless the caller already owns one."""

    if conn.in_transaction:
        yield False
        return
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield True
    except BaseException:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise
    else:
        conn.execute("COMMIT")


def _json_loads(text: Any, default: Any = None) -> Any:
    if text is None or text == "":
        return default
    if isinstance(text, (dict, list)):
        return text
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return default


def _json_dump(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _e(value: Any) -> str | None:
    if value is None:
        return None
    return f"e{int(value)}"


def _parse_event_ref(value: Any, *, field_name: str = "event_id") -> int:
    if isinstance(value, bool):
        raise InvalidRequestError(f"{field_name} must be an event id like 'e12' or 12")
    if isinstance(value, int):
        if value <= 0:
            raise InvalidRequestError(f"{field_name} must be positive")
        return value
    if isinstance(value, str):
        text = value.strip()
        if text[:1] in ("e", "E"):
            text = text[1:]
        if text.isdigit() and int(text) > 0:
            return int(text)
    raise InvalidRequestError(f"{field_name} must be an event id like 'e12' or 12")


# --------------------------------------------------------------------------- #
# schema migration
# --------------------------------------------------------------------------- #
ITEM_ADAPTER_COLUMNS: tuple[tuple[str, str], ...] = (
    ("number", "INTEGER"),
    ("assignee_kind", "TEXT NOT NULL DEFAULT 'bot'"),
    ("description", "TEXT NOT NULL DEFAULT ''"),
    ("done_means", "TEXT"),
    ("chat_id", "TEXT"),
    ("made_by", "TEXT"),
    ("close_note", "TEXT"),
    ("snoozed_until", "TEXT"),
    ("last_activity_at", "TEXT"),
    ("others_last_event_id", "INTEGER"),
    ("question_event", "INTEGER"),
    ("wait_event", "INTEGER"),
    ("owner_opened_at", "TEXT"),
)

EVENT_ADAPTER_COLUMNS: tuple[tuple[str, str], ...] = (
    ("orca_kind", "TEXT"),
    ("action", "INTEGER"),
    ("actor_chat_id", "TEXT"),
    ("mail", "TEXT"),
    ("mail_chat_id", "TEXT"),
    ("mail_sent_at", "TEXT"),
)

WAIT_ADAPTER_COLUMNS: tuple[tuple[str, str], ...] = (("note", "TEXT"),)

ORCA_ITEM_META_DDL = """
CREATE TABLE IF NOT EXISTS orca_item_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
"""

ORCA_ITEM_LINKS_DDL = """
CREATE TABLE IF NOT EXISTS orca_item_links (
  item_uid TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dispatch','pr','url','file','automation')),
  ref TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  added_event INTEGER,
  removed_event INTEGER,
  created_at TEXT NOT NULL,
  removed_at TEXT,
  PRIMARY KEY (item_uid, kind, ref)
)
"""

ORCA_ACTIVE_ITEM_LINKS_DDL = """
CREATE TABLE IF NOT EXISTS orca_active_item_links (
  item_uid TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dispatch','pr','url','file','automation')),
  ref TEXT NOT NULL,
  added_event INTEGER,
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_uid, kind, ref),
  UNIQUE (kind, ref)
)
"""

ORCA_ITEM_IDEMPOTENCY_DDL = """
CREATE TABLE IF NOT EXISTS orca_item_idempotency (
  key TEXT PRIMARY KEY,
  request_sha256 TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
)
"""

ORCA_TABLE_SHAPES: dict[str, tuple[str, set[str]]] = {
    "orca_item_meta": (ORCA_ITEM_META_DDL, {"key", "value", "updated_at"}),
    "orca_item_links": (
        ORCA_ITEM_LINKS_DDL,
        {"item_uid", "kind", "ref", "active", "added_event", "removed_event", "created_at", "removed_at"},
    ),
    "orca_active_item_links": (
        ORCA_ACTIVE_ITEM_LINKS_DDL,
        {"item_uid", "kind", "ref", "added_event", "created_at"},
    ),
    "orca_item_idempotency": (
        ORCA_ITEM_IDEMPOTENCY_DDL,
        {"key", "request_sha256", "response_json", "created_at"},
    ),
}

# (index name, table, expected column order, unique, partial WHERE token or None)
ORCA_INDEX_SPECS: tuple[tuple[str, str, tuple[str, ...], bool, str | None], ...] = (
    ("idx_items_cat_number", "items", ("cat_id", "number"), True, "number is not null"),
    ("idx_items_domain_updated", "items", ("source", "state", "updated_at"), False, None),
    (
        "idx_item_events_one_mail_per_action_chat",
        "item_events",
        ("action", "mail_chat_id"),
        True,
        "mail in ('owed', 'sent')",
    ),
    ("idx_item_events_action", "item_events", ("action",), False, None),
)

_ORCA_INDEX_DDL: dict[str, str] = {
    "idx_items_cat_number": (
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_items_cat_number "
        "ON items(cat_id, number) WHERE number IS NOT NULL"
    ),
    "idx_items_domain_updated": (
        "CREATE INDEX IF NOT EXISTS idx_items_domain_updated ON items(source, state, updated_at)"
    ),
    "idx_item_events_one_mail_per_action_chat": (
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_item_events_one_mail_per_action_chat "
        "ON item_events(action, mail_chat_id) "
        "WHERE action IS NOT NULL AND mail_chat_id IS NOT NULL AND mail IN ('owed','sent')"
    ),
    "idx_item_events_action": (
        "CREATE INDEX IF NOT EXISTS idx_item_events_action ON item_events(action)"
    ),
}

_KIND_LIST_SQL = ",".join(f"'{k}'" for k in ORCA_EVENT_KINDS)

_ORCA_TRIGGERS: tuple[tuple[str, str, str], ...] = (
    (
        "trg_item_events_orca_kind",
        "BEFORE INSERT ON item_events",
        "NEW.orca_kind IS NOT NULL AND NEW.orca_kind NOT IN (" + _KIND_LIST_SQL + ")",
        "orca kind invalid",
    ),
    (
        "trg_item_events_orca_kind_update",
        "UPDATE OF orca_kind ON item_events",
        "NEW.orca_kind IS NOT NULL AND NEW.orca_kind NOT IN (" + _KIND_LIST_SQL + ")",
        "orca kind invalid",
    ),
    (
        "trg_item_events_orca_mail",
        "BEFORE INSERT ON item_events",
        "NEW.mail IS NOT NULL AND NEW.mail NOT IN ('owed','sent')",
        "orca mail invalid",
    ),
    (
        "trg_item_events_orca_mail_update",
        "UPDATE OF mail ON item_events",
        "NEW.mail IS NOT NULL AND NEW.mail NOT IN ('owed','sent')",
        "orca mail invalid",
    ),
    (
        "trg_item_events_orca_mail_chat_required",
        "BEFORE INSERT ON item_events",
        "NEW.mail IS NOT NULL AND (NEW.mail_chat_id IS NULL OR NEW.action IS NULL)",
        "orca mail requires action and mail_chat_id",
    ),
)


def _orca_trigger_ddl(name: str, timing: str, condition: str, message: str) -> str:
    return (
        f"CREATE TRIGGER IF NOT EXISTS {name} {timing} "
        f"WHEN {condition} BEGIN SELECT RAISE(ABORT, '{message}'); END"
    )


@dataclass
class SchemaEnsureResult:
    status: str  # 'ok' | 'applied' | 'read_only'
    writable: bool
    read_only_reason: str | None = None
    adapter_version: int = ORCA_ITEMS_ADAPTER_VERSION
    write_floor: int | None = None
    applied: tuple[str, ...] = ()

    def __getitem__(self, key: str) -> Any:
        return getattr(self, key)

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "writable": self.writable,
            "read_only_reason": self.read_only_reason,
            "adapter_version": self.adapter_version,
            "write_floor": self.write_floor,
            "applied": list(self.applied),
        }


def _read_meta(conn: sqlite3.Connection, key: str) -> str | None:
    if not _table_exists(conn, "orca_item_meta"):
        return None
    row = conn.execute("SELECT value FROM orca_item_meta WHERE key = ?", (key,)).fetchone()
    return None if row is None else str(row[0])


def _meta_set(conn: sqlite3.Connection, key: str, value: str, now: str) -> bool:
    existing = _read_meta(conn, key)
    if existing == value:
        return False
    if existing is None:
        conn.execute(
            "INSERT INTO orca_item_meta(key, value, updated_at) VALUES (?, ?, ?)", (key, value, now)
        )
    else:
        conn.execute(
            "UPDATE orca_item_meta SET value = ?, updated_at = ? WHERE key = ?", (value, now, key)
        )
    return True


def _validate_existing_objects(conn: sqlite3.Connection) -> None:
    """Fail before changing anything if a prior object has an incompatible shape."""

    for table, (_, required_cols) in ORCA_TABLE_SHAPES.items():
        if _table_exists(conn, table):
            cols = set(_table_columns(conn, table))
            missing = required_cols - cols
            if missing:
                raise MigrationError(
                    f"existing table {table} is incompatible (missing columns: {sorted(missing)})"
                )
    for name, table, expected_cols, expected_unique, partial_token in ORCA_INDEX_SPECS:
        sql = _object_sql(conn, "index", name)
        if sql is None:
            continue
        info = [r for r in conn.execute(f"PRAGMA index_list({table})").fetchall() if str(r[1]) == name]
        if not info:
            raise MigrationError(f"existing index {name} is not attached to table {table}")
        is_unique = bool(info[0][2])
        cols = tuple(str(r[2]) for r in conn.execute(f"PRAGMA index_info({name})").fetchall())
        if cols != expected_cols or is_unique != expected_unique:
            raise MigrationError(
                f"existing index {name} is incompatible (columns={cols}, unique={is_unique})"
            )
        lowered = " ".join(str(sql).lower().split())
        if partial_token is not None and partial_token not in lowered:
            raise MigrationError(f"existing index {name} is missing expected partial predicate")
    for name, _timing, _cond, _msg in _ORCA_TRIGGERS:
        sql = _object_sql(conn, "trigger", name)
        if sql is not None and "raise(abort" not in " ".join(str(sql).lower().split()):
            raise MigrationError(f"existing trigger {name} is incompatible")


def _backfill_numbers(conn: sqlite3.Connection) -> int:
    rows = _fetchall_dicts(
        conn,
        "SELECT item_uid, cat_id, source, number, created_at, rowid AS _rowid "
        "FROM items ORDER BY cat_id ASC, created_at ASC, _rowid ASC",
    )
    by_cat: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        by_cat.setdefault(str(row["cat_id"]), []).append(row)
    changed = 0
    for cat_id, cat_rows in by_cat.items():
        domain_rows = [r for r in cat_rows if (r.get("source") or "") not in INTERNAL_SOURCES]
        if not domain_rows:
            continue
        seen: dict[int, int] = {}
        for r in domain_rows:
            if r.get("number") is not None:
                seen[int(r["number"])] = seen.get(int(r["number"]), 0) + 1
        if any(count > 1 for count in seen.values()):
            # Corrupt/duplicate numbering: renumber the whole Bot group in order.
            for r in domain_rows:
                if r.get("number") is not None:
                    conn.execute("UPDATE items SET number = NULL WHERE item_uid = ?", (r["item_uid"],))
                    r["number"] = None
                    changed += 1
            seen = {}
        used = {int(n) for n in seen}
        candidate = 1
        for r in sorted(domain_rows, key=lambda x: (str(x["created_at"]), int(x["_rowid"]))):
            if r.get("number") is not None:
                continue
            while candidate in used:
                candidate += 1
            conn.execute("UPDATE items SET number = ? WHERE item_uid = ?", (candidate, r["item_uid"]))
            used.add(candidate)
            changed += 1
    return changed


def _ensure_in_tx(conn: sqlite3.Connection, now: str) -> SchemaEnsureResult:
    if not _table_exists(conn, "items") or not _table_exists(conn, "item_events"):
        raise MigrationError("upstream items schema is missing (items/item_events tables not found)")

    floor_raw = _read_meta(conn, "write_floor")
    adapter_raw = _read_meta(conn, "adapter_version")
    floor_val: int | None = None
    if floor_raw is not None:
        try:
            floor_val = int(floor_raw)
        except (TypeError, ValueError):
            return SchemaEnsureResult(
                status="read_only", writable=False, read_only_reason="adapter_schema_newer"
            )
    if adapter_raw is not None:
        try:
            adapter_val = int(adapter_raw)
        except (TypeError, ValueError):
            adapter_val = ORCA_ITEMS_ADAPTER_VERSION + 1
        if adapter_val > ORCA_ITEMS_ADAPTER_VERSION:
            return SchemaEnsureResult(
                status="read_only",
                writable=False,
                read_only_reason="adapter_schema_newer",
                adapter_version=adapter_val,
                write_floor=floor_val,
            )
    if floor_val is not None and floor_val > ORCA_ITEMS_ADAPTER_VERSION:
        # Newer adapter owns the DB: never run DDL and never write.
        return SchemaEnsureResult(
            status="read_only",
            writable=False,
            read_only_reason="adapter_schema_newer",
            write_floor=floor_val,
        )

    initialized = _read_meta(conn, "initialized") == "1"
    if initialized and _adapter_schema_complete(conn):
        return SchemaEnsureResult(
            status="ok",
            writable=True,
            adapter_version=ORCA_ITEMS_ADAPTER_VERSION,
            write_floor=floor_val if floor_val is not None else ORCA_ITEMS_ADAPTER_VERSION,
        )

    # Validate pre-existing objects *before* altering anything; any conflict
    # aborts the whole transaction (the caller rolls back / our _tx rolls back).
    _validate_existing_objects(conn)

    applied: list[str] = []
    conn.execute(ORCA_ITEM_META_DDL)

    item_cols = set(_table_columns(conn, "items"))
    for name, ddl in ITEM_ADAPTER_COLUMNS:
        if name not in item_cols:
            conn.execute(f"ALTER TABLE items ADD COLUMN {name} {ddl}")
            applied.append(f"items.{name}")

    event_cols = set(_table_columns(conn, "item_events"))
    for name, ddl in EVENT_ADAPTER_COLUMNS:
        if name not in event_cols:
            conn.execute(f"ALTER TABLE item_events ADD COLUMN {name} {ddl}")
            applied.append(f"item_events.{name}")

    if _table_exists(conn, "item_waiting_asks"):
        wait_cols = set(_table_columns(conn, "item_waiting_asks"))
        for name, ddl in WAIT_ADAPTER_COLUMNS:
            if name not in wait_cols:
                conn.execute(f"ALTER TABLE item_waiting_asks ADD COLUMN {name} {ddl}")
                applied.append(f"item_waiting_asks.{name}")

    # Number backfill runs before the unique index so duplicate legacy numbers
    # can be repaired instead of aborting index creation.
    changed_numbers = _backfill_numbers(conn)
    if changed_numbers:
        applied.append("backfill.number")

    for name in ("orca_item_links", "orca_active_item_links", "orca_item_idempotency"):
        if not _table_exists(conn, name):
            conn.execute(ORCA_TABLE_SHAPES[name][0])
            applied.append(f"table.{name}")

    for name, table, *_rest in ORCA_INDEX_SPECS:
        if _object_sql(conn, "index", name) is None:
            conn.execute(_ORCA_INDEX_DDL[name])
            applied.append(f"index.{name}")

    for name, timing, condition, message in _ORCA_TRIGGERS:
        if not _trigger_exists(conn, name):
            conn.execute(_orca_trigger_ddl(name, timing, condition, message))
            applied.append(f"trigger.{name}")

    # Backfill legacy rows.
    conn.execute(
        """
        UPDATE items
           SET description = COALESCE(
                 CAST(CASE WHEN json_valid(external_id)
                           THEN json_extract(external_id, '$.description') END AS TEXT), '')
         WHERE source = 'explicit_handoff'
           AND (description IS NULL OR description = '')
        """
    )
    conn.execute(
        """
        UPDATE items
           SET chat_id = COALESCE(
                 NULLIF(CAST(CASE WHEN json_valid(external_id)
                                  THEN json_extract(external_id, '$.chat_id') END AS TEXT), ''),
                 cat_id)
         WHERE chat_id IS NULL OR chat_id = ''
        """
    )
    conn.execute(
        "UPDATE items SET last_activity_at = updated_at "
        "WHERE last_activity_at IS NULL OR last_activity_at = ''"
    )

    meta_changed = False
    meta_changed |= _meta_set(conn, "adapter_version", str(ORCA_ITEMS_ADAPTER_VERSION), now)
    if floor_val is None or floor_val < ORCA_ITEMS_ADAPTER_VERSION:
        meta_changed |= _meta_set(conn, "write_floor", str(ORCA_ITEMS_ADAPTER_VERSION), now)
        floor_val = ORCA_ITEMS_ADAPTER_VERSION
    meta_changed |= _meta_set(conn, "initialized", "1", now)
    if meta_changed:
        applied.append("meta")

    return SchemaEnsureResult(
        status="applied" if applied else "ok",
        writable=True,
        adapter_version=ORCA_ITEMS_ADAPTER_VERSION,
        write_floor=floor_val,
        applied=tuple(applied),
    )


def _adapter_schema_complete(conn: sqlite3.Connection) -> bool:
    if not _table_exists(conn, "orca_item_meta"):
        return False
    item_cols = set(_table_columns(conn, "items"))
    if any(name not in item_cols for name, _ in ITEM_ADAPTER_COLUMNS):
        return False
    event_cols = set(_table_columns(conn, "item_events"))
    if any(name not in event_cols for name, _ in EVENT_ADAPTER_COLUMNS):
        return False
    if _table_exists(conn, "item_waiting_asks"):
        if "note" not in set(_table_columns(conn, "item_waiting_asks")):
            return False
    for table in ORCA_TABLE_SHAPES:
        if not _table_exists(conn, table):
            return False
    for name, *_rest in ORCA_INDEX_SPECS:
        if _object_sql(conn, "index", name) is None:
            return False
    for name, *_rest in _ORCA_TRIGGERS:
        if not _trigger_exists(conn, name):
            return False
    return True


def ensure_orca_items_schema(conn: sqlite3.Connection, *, now: Any = None) -> SchemaEnsureResult:
    """Idempotently apply the Orca Items adapter schema inside one transaction.

    Returns a :class:`SchemaEnsureResult`.  When the adapter write floor in the
    database is higher than this binary's ``ORCA_ITEMS_ADAPTER_VERSION`` the
    call performs **no DDL and no writes** and reports ``read_only``.
    """

    ts = normalize_timestamp(now) if now is not None else _utc_now()
    try:
        with _tx(conn):
            return _ensure_in_tx(conn, ts)
    except ItemsError:
        raise
    except sqlite3.Error as exc:
        raise MigrationError(f"orca items schema migration failed: {exc}") from exc


# --------------------------------------------------------------------------- #
# runtime mode + read-only snapshot
# --------------------------------------------------------------------------- #
def _upstream_schema_version() -> int:
    mod = sys.modules.get("cats.migrations")
    if mod is not None:
        value = getattr(mod, "SCHEMA_VERSION", None)
        if isinstance(value, int):
            return value
    try:  # pragma: no cover - depends on whether upstream is on sys.path
        import cats.migrations as upstream_migrations  # type: ignore

        value = getattr(upstream_migrations, "SCHEMA_VERSION", None)
        if isinstance(value, int):
            return value
    except Exception:  # noqa: BLE001
        pass
    return UPSTREAM_SCHEMA_VERSION_FALLBACK


def _worker_state_value(worker: Any) -> str | None:
    if worker is None:
        return None
    state = getattr(worker, "state", None)
    if state is None:
        return None
    value = getattr(state, "value", state)
    return str(value)


@dataclass
class RuntimeMode:
    writable: bool
    read_only: bool
    read_only_reason: str | None
    unavailable: bool = False
    unavailable_reason: str | None = None
    status: str = "ok"

    def __getitem__(self, key: str) -> Any:
        return getattr(self, key)

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)

    def to_dict(self) -> dict[str, Any]:
        return {
            "writable": self.writable,
            "read_only": self.read_only,
            "read_only_reason": self.read_only_reason,
            "unavailable": self.unavailable,
            "unavailable_reason": self.unavailable_reason,
            "status": self.status,
        }


def _mode_ok() -> RuntimeMode:
    return RuntimeMode(writable=True, read_only=False, read_only_reason=None, status="ok")


def _mode_read_only(reason: str) -> RuntimeMode:
    return RuntimeMode(writable=False, read_only=True, read_only_reason=reason, status="read_only")


def _mode_unavailable() -> RuntimeMode:
    return RuntimeMode(
        writable=False,
        read_only=False,
        read_only_reason=None,
        unavailable=True,
        unavailable_reason="worker_unavailable",
        status="unavailable",
    )


def _evaluate_floors(floors: Mapping[str, Any], upstream_version: int | None = None) -> RuntimeMode:
    upstream_version = upstream_version if upstream_version is not None else _upstream_schema_version()
    adapter_floor = floors.get("adapter_write_floor")
    adapter_version = floors.get("adapter_version")
    if isinstance(adapter_floor, int) and adapter_floor > ORCA_ITEMS_ADAPTER_VERSION:
        return _mode_read_only("adapter_schema_newer")
    if isinstance(adapter_version, int) and adapter_version > ORCA_ITEMS_ADAPTER_VERSION:
        return _mode_read_only("adapter_schema_newer")
    upstream_floor = floors.get("upstream_write_floor")
    if isinstance(upstream_floor, int) and upstream_floor > upstream_version:
        return _mode_read_only("upstream_schema_newer")
    user_version = floors.get("user_version")
    if isinstance(user_version, int) and user_version > upstream_version:
        # A newer upstream generation (with a known floor) is read-only.
        return _mode_read_only("upstream_schema_newer")
    return _mode_ok()


def _probe_floors_immutable(db_path: Any) -> dict[str, Any] | None:
    path = Path(db_path)
    if not path.exists():
        return {}
    for suffix in ("-wal", "-shm", "-journal"):
        side = path.with_name(path.name + suffix)
        try:
            if side.exists() and (suffix == "-shm" or side.stat().st_size > 0):
                return None
        except OSError:
            return None
    uri = path.resolve().as_uri() + "?mode=ro&immutable=1"
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(uri, uri=True, isolation_level=None)
        conn.execute("PRAGMA query_only = ON")
        return _probe_floors_conn(conn)
    except sqlite3.Error:
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass


def _probe_floors_conn(conn: sqlite3.Connection) -> dict[str, Any]:
    out: dict[str, Any] = {}
    user_version = conn.execute("PRAGMA user_version").fetchone()
    if user_version is not None:
        try:
            out["user_version"] = int(user_version[0])
        except (TypeError, ValueError):
            pass
    if _table_exists(conn, "schema_meta"):
        row = conn.execute("SELECT value FROM schema_meta WHERE key = 'write_floor'").fetchone()
        if row is not None:
            try:
                out["upstream_write_floor"] = int(row[0])
            except (TypeError, ValueError):
                out["upstream_write_floor"] = UPSTREAM_SCHEMA_VERSION_FALLBACK + 1
    if _table_exists(conn, "orca_item_meta"):
        for key, out_key in (("write_floor", "adapter_write_floor"), ("adapter_version", "adapter_version")):
            row = conn.execute("SELECT value FROM orca_item_meta WHERE key = ?", (key,)).fetchone()
            if row is not None:
                try:
                    out[out_key] = int(row[0])
                except (TypeError, ValueError):
                    out[out_key] = ORCA_ITEMS_ADAPTER_VERSION + 1
    return out


def items_runtime_mode(worker: Any, db_path: Any) -> RuntimeMode:
    """Synchronous runtime-mode check.

    ``READ_ONLY`` worker → ``upstream_schema_newer``; any other non-running
    worker state → unavailable (never disguised as read-only).  When the worker
    is RUNNING and the database has no hot WAL/journal, the adapter/upstream
    floors are probed through an ``immutable=1`` read-only connection.
    """

    state = _worker_state_value(worker)
    if state == "read_only":
        return _mode_read_only("upstream_schema_newer")
    if state != "running":
        return _mode_unavailable()
    floors = _probe_floors_immutable(db_path)
    if floors:
        mode = _evaluate_floors(floors)
        if mode.read_only:
            return mode
    return _mode_ok()


async def items_runtime_mode_async(worker: Any, db_path: Any) -> RuntimeMode:
    """Async variant that probes floors on the worker's own connection."""

    state = _worker_state_value(worker)
    if state == "read_only":
        return _mode_read_only("upstream_schema_newer")
    if state != "running":
        return _mode_unavailable()
    try:
        floors = await worker.submit(_probe_floors_conn)
    except Exception as exc:  # noqa: BLE001 - classified below
        name = type(exc).__name__
        if name == "DBReadOnlyModeError":
            return _mode_read_only("upstream_schema_newer")
        if name in {
            "DBNotStartedError",
            "DBClosedError",
            "DBWriteRejectedError",
            "DatabaseBusyError",
            "DBOutcomeUnknownError",
            "DBOperationTimeout",
            "CatsDBError",
        } or isinstance(exc, sqlite3.Error):
            return _mode_unavailable()
        raise
    mode = _evaluate_floors(floors or {})
    if mode.read_only:
        return mode
    return _mode_ok()


def _snapshot_files_blocked(db_path: Path) -> bool:
    try:
        if not db_path.is_file():
            return True
    except OSError:
        return True
    wal = db_path.with_name(db_path.name + "-wal")
    shm = db_path.with_name(db_path.name + "-shm")
    journal = db_path.with_name(db_path.name + "-journal")
    try:
        if wal.exists() and wal.stat().st_size > 0:
            return True
        if shm.exists():
            return True
        if journal.exists() and journal.stat().st_size > 0:
            return True
    except OSError:
        return True
    return False


class ReadOnlySnapshot:
    """Immutable read-only snapshot reader over ``cats.db``.

    Safety contract: when a non-empty ``-wal``, an existing ``-shm`` or a
    non-empty ``-journal`` is present, SQLite is **never opened**; every read
    degrades to an empty result with ``read_only_reason='snapshot_unavailable'``.
    When readable, the connection uses ``mode=ro&immutable=1`` plus
    ``PRAGMA query_only=ON`` and is closed immediately after every call.
    """

    def __init__(self, db_path: Any, *, reason: str | None = None) -> None:
        self.db_path = Path(db_path)
        self._reason = reason
        self._blocked = _snapshot_files_blocked(self.db_path)

    @property
    def available(self) -> bool:
        return not self._blocked

    @property
    def reason(self) -> str:
        return "snapshot_unavailable" if self._blocked else self._reason

    @property
    def read_only_reason(self) -> str | None:
        return self.reason

    def _connect(self) -> sqlite3.Connection:
        uri = self.db_path.resolve().as_uri() + "?mode=ro&immutable=1"
        conn = sqlite3.connect(uri, uri=True, isolation_level=None)
        conn.execute("PRAGMA query_only = ON")
        return conn

    def _empty_list(self) -> dict[str, Any]:
        return {
            "items": [],
            "count": 0,
            "next_cursor": None,
            "counts": {"open": 0, "needs_you": 0, "stale": 0},
            "read_only": True,
            "read_only_reason": "snapshot_unavailable",
        }

    def list_items(self, **query: Any) -> dict[str, Any]:
        if self._blocked:
            return self._empty_list()
        conn: sqlite3.Connection | None = None
        try:
            conn = self._connect()
            result = list_items(conn, **query)
            result["read_only"] = True
            result["read_only_reason"] = self._reason
            return result
        except (sqlite3.Error, ItemsError):
            return self._empty_list()
        finally:
            if conn is not None:
                try:
                    conn.close()
                except sqlite3.Error:
                    pass

    # alias
    list = list_items

    def show_item(self, item_uid: str, **options: Any) -> dict[str, Any] | None:
        if self._blocked:
            return None
        conn: sqlite3.Connection | None = None
        try:
            conn = self._connect()
            result = show_item(conn, item_uid, **options)
            result["read_only"] = True
            result["read_only_reason"] = self._reason
            return result
        except (sqlite3.Error, ItemsError):
            return None
        finally:
            if conn is not None:
                try:
                    conn.close()
                except sqlite3.Error:
                    pass

    def list_owed_mail(self, **query: Any) -> dict[str, Any]:
        empty = {
            "mail": [],
            "count": 0,
            "read_only": True,
            "read_only_reason": "snapshot_unavailable",
        }
        if self._blocked:
            return empty
        conn: sqlite3.Connection | None = None
        try:
            conn = self._connect()
            result = list_owed_mail(conn, **query)
            result["read_only"] = True
            result["read_only_reason"] = self._reason
            return result
        except (sqlite3.Error, ItemsError, KeyError):
            return empty
        finally:
            if conn is not None:
                try:
                    conn.close()
                except sqlite3.Error:
                    pass

    def close(self) -> None:  # pragma: no cover - kept for symmetry; no handle is retained
        return None


def read_only_snapshot(db_path: Any, *, reason: str | None = None) -> ReadOnlySnapshot:
    return ReadOnlySnapshot(db_path, reason=reason)


# --------------------------------------------------------------------------- #
# projections: item / events / links / mail / stale
# --------------------------------------------------------------------------- #
BASE_ITEM_COLUMNS: tuple[str, ...] = (
    "item_uid",
    "cat_id",
    "title",
    "state",
    "version",
    "last_event_id",
    "pending_question_uid",
    "source",
    "external_id",
    "created_at",
    "updated_at",
    "terminal_at",
)


def _norm_item_row(row: Mapping[str, Any]) -> dict[str, Any]:
    r = dict(row)
    r["item_uid"] = str(r.get("item_uid"))
    r["cat_id"] = r.get("cat_id")
    r["title"] = r.get("title") or ""
    r["state"] = r.get("state") or "planned"
    r["version"] = int(r.get("version") or 1)
    if r.get("source") is None:
        r["source"] = None
    r["assignee_kind"] = r.get("assignee_kind") or "bot"
    r["description"] = r.get("description") if r.get("description") is not None else ""
    for key in (
        "done_means",
        "made_by",
        "close_note",
        "snoozed_until",
        "others_last_event_id",
        "question_event",
        "wait_event",
        "owner_opened_at",
        "number",
        "terminal_at",
    ):
        r.setdefault(key, None)
    r["last_activity_at"] = r.get("last_activity_at") or r.get("updated_at")
    # Legacy handoff rows: read-time fallback for description / chat_id.
    if (r.get("source") or "") == "explicit_handoff":
        meta = _json_loads(r.get("external_id"), {}) or {}
        if isinstance(meta, dict):
            if not r.get("description") and isinstance(meta.get("description"), str):
                r["description"] = meta["description"]
            if not r.get("chat_id") and isinstance(meta.get("chat_id"), str) and meta["chat_id"]:
                r["chat_id"] = meta["chat_id"]
    if not r.get("chat_id"):
        r["chat_id"] = r.get("cat_id")
    return r


def _fetch_item(conn: sqlite3.Connection, item_uid: str) -> dict[str, Any] | None:
    if not item_uid or not isinstance(item_uid, str):
        return None
    row = _fetchone_dict(conn, "SELECT * FROM items WHERE item_uid = ?", (item_uid,))
    return None if row is None else _norm_item_row(row)


def _get_active_links(conn: sqlite3.Connection, item_uid: str) -> list[dict[str, Any]]:
    links: list[dict[str, Any]] = []
    if _table_exists(conn, "orca_active_item_links"):
        rows = _fetchall_dicts(
            conn,
            "SELECT kind, ref, added_event FROM orca_active_item_links WHERE item_uid = ?",
            (item_uid,),
        )
        for row in rows:
            links.append(
                {
                    "kind": row["kind"],
                    "ref": row["ref"],
                    "legacy": False,
                    "added_event": _e(row.get("added_event")),
                }
            )
    if _table_exists(conn, "active_item_links"):
        rows = _fetchall_dicts(
            conn,
            "SELECT link_type, target_ref FROM active_item_links WHERE item_uid = ?",
            (item_uid,),
        )
        for row in rows:
            legacy_type = row["link_type"]
            links.append(
                {
                    "kind": LEGACY_LINK_KIND_MAP.get(legacy_type, "url"),
                    "ref": row["target_ref"],
                    "legacy": True,
                    "added_event": None,
                }
            )
    links.sort(key=lambda l: (str(l["kind"]), str(l["ref"]), 1 if l.get("legacy") else 0))
    return links


def get_active_links(conn: sqlite3.Connection, item_uid: str) -> list[dict[str, Any]]:
    """Active links of an item: Orca links + read-only legacy upstream links."""

    return _get_active_links(conn, item_uid)


def links_fingerprint(links: Iterable[Any]) -> str:
    """Stable SHA-256 over the sorted, de-duplicated ``(kind, ref)`` set."""

    pairs: set[tuple[str, str]] = set()
    for link in links:
        if isinstance(link, Mapping):
            pairs.add((str(link["kind"]), str(link["ref"])))
        elif isinstance(link, (tuple, list)) and len(link) >= 2:
            pairs.add((str(link[0]), str(link[1])))
        else:
            raise InvalidRequestError("links must contain {kind, ref}")
    payload = json.dumps(
        [[kind, ref] for kind, ref in sorted(pairs)],
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _has_active_work(conn: sqlite3.Connection, item_uid: str) -> bool:
    try:
        if _table_exists(conn, "active_item_links"):
            row = conn.execute(
                "SELECT 1 FROM active_item_links WHERE item_uid = ? AND link_type = 'work' LIMIT 1",
                (item_uid,),
            ).fetchone()
            if row is not None:
                return True
        if _table_exists(conn, "orca_active_item_links"):
            row = conn.execute(
                "SELECT 1 FROM orca_active_item_links WHERE item_uid = ? AND kind = 'dispatch' LIMIT 1",
                (item_uid,),
            ).fetchone()
            if row is not None:
                return True
        if _table_exists(conn, "cat_runs"):
            placeholders = ",".join("?" for _ in ACTIVE_RUN_STATUSES)
            row = conn.execute(
                f"SELECT 1 FROM cat_runs WHERE item_uid = ? AND status IN ({placeholders}) LIMIT 1",
                (item_uid, *ACTIVE_RUN_STATUSES),
            ).fetchone()
            if row is not None:
                return True
    except sqlite3.Error:
        return False
    return False


def has_active_work(conn: sqlite3.Connection, item_uid: str) -> bool:
    return _has_active_work(conn, item_uid)


def _is_snoozed(snoozed_until: Any, now_dt: datetime) -> bool:
    if not snoozed_until:
        return False
    try:
        return _parse_ts(snoozed_until) > now_dt
    except ItemsError:
        return False


def _compute_stale(
    state: str,
    last_activity_at: Any,
    snoozed_until: Any,
    *,
    now_dt: datetime,
    stale_days: int,
    active_work: bool,
) -> bool:
    if active_work:
        return False
    if state not in ("planned", "working", "waiting"):
        return False
    try:
        su = _parse_ts(snoozed_until) if snoozed_until else None
    except ItemsError:
        su = None
    if su is not None and su > now_dt:
        return False
    try:
        effective = _parse_ts(last_activity_at) if last_activity_at else None
    except ItemsError:
        effective = None
    if effective is None:
        return False
    if su is not None and su <= now_dt:
        effective = max(effective, su)
    threshold = now_dt - timedelta(days=stale_days)
    return effective <= threshold


def _mail_summary(conn: sqlite3.Connection, item_uid: str) -> dict[str, Any]:
    summary: dict[str, Any] = {"owed": 0, "sent": 0, "last_owed_event": None}
    if not _table_exists(conn, "item_events"):
        return summary
    cols = set(_table_columns(conn, "item_events"))
    if "mail" not in cols:
        return summary
    rows = _fetchall_dicts(
        conn,
        "SELECT mail, COUNT(*) AS cnt, MAX(CASE WHEN mail = 'owed' THEN event_id END) AS last_owed "
        "FROM item_events WHERE item_uid = ? AND mail IN ('owed','sent') GROUP BY mail",
        (item_uid,),
    )
    for row in rows:
        if row["mail"] == "owed":
            summary["owed"] = int(row["cnt"])
            summary["last_owed_event"] = _e(row.get("last_owed"))
        elif row["mail"] == "sent":
            summary["sent"] = int(row["cnt"])
    return summary


def _item_record(
    conn: sqlite3.Connection,
    item: Mapping[str, Any],
    *,
    now_dt: datetime,
    stale_days: int,
) -> dict[str, Any]:
    item_uid = item["item_uid"]
    links = _get_active_links(conn, item_uid)
    active_work = _has_active_work(conn, item_uid)
    snoozed_until = item.get("snoozed_until") or None
    last_activity_at = item.get("last_activity_at") or item.get("updated_at")
    snoozed = _is_snoozed(snoozed_until, now_dt)
    stale = _compute_stale(
        item["state"],
        last_activity_at,
        snoozed_until,
        now_dt=now_dt,
        stale_days=stale_days,
        active_work=active_work,
    )
    made_by = _json_loads(item.get("made_by"), None)
    return {
        "item_uid": item_uid,
        "cat_id": item["cat_id"],
        "title": item["title"],
        "state": item["state"],
        "status": item["state"],
        "version": item["version"],
        "last_event_id": item.get("last_event_id"),
        "pending_question_uid": item.get("pending_question_uid"),
        "source": item.get("source"),
        "external_id": item.get("external_id"),
        "created_at": item.get("created_at"),
        "updated_at": item.get("updated_at"),
        "terminal_at": item.get("terminal_at"),
        "closed_at": item.get("terminal_at"),
        "number": item.get("number"),
        "assignee_kind": item.get("assignee_kind") or "bot",
        "description": item.get("description") or "",
        "done_means": item.get("done_means"),
        "chat_id": item.get("chat_id") or item["cat_id"],
        "made_by": made_by,
        "close_note": item.get("close_note"),
        "snoozed_until": snoozed_until,
        "snoozed": snoozed,
        "stale": stale,
        "last_activity_at": last_activity_at,
        "others_last_event_id": item.get("others_last_event_id"),
        "owner_opened_at": item.get("owner_opened_at"),
        "question_event": item.get("question_event"),
        "wait_event": item.get("wait_event"),
        "links": links,
        "links_fingerprint": links_fingerprint(links),
        "mail_summary": _mail_summary(conn, item_uid),
    }


def _event_record(row: Mapping[str, Any]) -> dict[str, Any]:
    event_id = row.get("event_id")
    event_type = row.get("event_type")
    orca_kind = row.get("orca_kind")
    kind = orca_kind if orca_kind else LEGACY_EVENT_KIND_MAP.get(str(event_type), "status")
    action = row.get("action")
    data = _json_loads(row.get("payload"), {})
    if not isinstance(data, dict):
        data = {}
    actor_kind_db = row.get("actor_kind") or "system"
    out = {
        "id": _e(event_id),
        "kind": kind,
        "action": _e(action) if action is not None else None,
        "actor": {
            "kind": _OUT_ACTOR_KIND.get(str(actor_kind_db), str(actor_kind_db)),
            "id": row.get("actor"),
            "chat_id": row.get("actor_chat_id"),
        },
        "data": data,
        "mail": row.get("mail"),
        "created_at": row.get("occurred_at"),
        "version": row.get("version"),
        "seq": row.get("seq"),
        "from_state": row.get("from_state"),
        "to_state": row.get("to_state"),
        "reason": row.get("reason"),
    }
    if orca_kind is None:
        out["legacy_event_type"] = event_type
    return out


def _validate_limit(value: Any, *, default: int, maximum: int, name: str = "limit") -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidRequestError(f"{name} must be an integer in 1..{maximum}")
    if value < 1 or value > maximum:
        raise InvalidRequestError(f"{name} must be in 1..{maximum}")
    return value


def _parse_cursor_event_id(cursor: Any) -> int | None:
    if cursor is None or cursor == "":
        return None
    if isinstance(cursor, bool):
        raise InvalidRequestError("cursor must be an event id")
    if isinstance(cursor, int):
        if cursor <= 0:
            raise InvalidRequestError("cursor must be positive")
        return cursor
    if isinstance(cursor, str):
        text = cursor.strip()
        if text[:1] in ("e", "E"):
            text = text[1:]
        if text.isdigit() and int(text) > 0:
            return int(text)
    raise InvalidRequestError("cursor must be an event id")


def _fetch_events_page(
    conn: sqlite3.Connection,
    item_uid: str,
    *,
    limit: int,
    cursor: Any,
    descending: bool,
) -> dict[str, Any]:
    cursor_id = _parse_cursor_event_id(cursor)
    clauses = ["item_uid = ?"]
    params: list[Any] = [item_uid]
    if cursor_id is not None:
        clauses.append("event_id < ?" if descending else "event_id > ?")
        params.append(cursor_id)
    order = "DESC" if descending else "ASC"
    rows = _fetchall_dicts(
        conn,
        f"SELECT * FROM item_events WHERE {' AND '.join(clauses)} ORDER BY event_id {order} LIMIT ?",
        (*params, limit + 1),
    )
    has_more = len(rows) > limit
    page = rows[:limit]
    next_cursor = str(page[-1]["event_id"]) if has_more and page else None
    return {"events": [_event_record(r) for r in page], "next_cursor": next_cursor}


def _require_events_item(conn: sqlite3.Connection, item_uid: str) -> dict[str, Any]:
    item = _fetch_item(conn, item_uid)
    if item is None or (item.get("source") or "") in INTERNAL_SOURCES:
        raise NotFoundError("item not found")
    return item


def list_events(
    conn: sqlite3.Connection,
    item_uid: str,
    *,
    limit: Any = None,
    cursor: Any = None,
    descending: bool = False,
) -> dict[str, Any]:
    """Canonical events page (default 50, max 50, ascending by event_id)."""

    lim = _validate_limit(limit, default=LIMITS["events_limit_default"], maximum=LIMITS["events_limit_max"])
    _require_events_item(conn, item_uid)
    return _fetch_events_page(conn, item_uid, limit=lim, cursor=cursor, descending=descending)


def _all_events_raw(conn: sqlite3.Connection, item_uid: str) -> list[dict[str, Any]]:
    if not _table_exists(conn, "item_events"):
        return []
    rows = _fetchall_dicts(
        conn, "SELECT * FROM item_events WHERE item_uid = ? ORDER BY event_id ASC", (item_uid,)
    )
    return [_event_record(r) for r in rows]


def list_owed_mail(
    conn: sqlite3.Connection,
    *,
    owner_bot_id: str | None = None,
    chat_id: str | None = None,
    limit: Any = None,
) -> dict[str, Any]:
    lim = _validate_limit(
        limit, default=LIMITS["owed_mail_limit_default"], maximum=LIMITS["owed_mail_limit_max"]
    )
    if not _table_exists(conn, "item_events") or not _table_exists(conn, "items"):
        return {"mail": [], "count": 0}
    cols = set(_table_columns(conn, "item_events"))
    if "mail" not in cols:
        return {"mail": [], "count": 0}
    internal = ",".join("?" for _ in INTERNAL_SOURCES)
    clauses = [
        "e.mail = 'owed'",
        "e.action IS NOT NULL",
        "e.mail_chat_id IS NOT NULL",
        f"(i.source IS NULL OR i.source NOT IN ({internal}))",
    ]
    params: list[Any] = [*INTERNAL_SOURCES]
    if owner_bot_id is not None:
        clauses.append("i.cat_id = ?")
        params.append(owner_bot_id)
    if chat_id is not None:
        clauses.append("e.mail_chat_id = ?")
        params.append(chat_id)
    rows = _fetchall_dicts(
        conn,
        "SELECT e.event_id, e.action, e.item_uid, i.cat_id AS owner_bot_id, e.mail_chat_id AS chat_id, "
        "e.orca_kind, e.event_type, e.occurred_at "
        "FROM item_events e JOIN items i ON i.item_uid = e.item_uid "
        f"WHERE {' AND '.join(clauses)} ORDER BY e.action ASC, e.mail_chat_id ASC, e.event_id ASC LIMIT ?",
        (*params, lim),
    )
    mail = []
    for row in rows:
        kind = row.get("orca_kind") or LEGACY_EVENT_KIND_MAP.get(str(row.get("event_type")), "status")
        mail.append(
            {
                "mail_id": _e(row["event_id"]),
                "action": _e(row["action"]),
                "item_uid": row["item_uid"],
                "owner_bot_id": row["owner_bot_id"],
                "chat_id": row["chat_id"],
                "event_id": _e(row["event_id"]),
                "kind": kind,
                "created_at": row["occurred_at"],
            }
        )
    return {"mail": mail, "count": len(mail)}


# --------------------------------------------------------------------------- #
# read projections: list / show
# --------------------------------------------------------------------------- #
def _encode_cursor(updated_at: str, number: Any, item_uid: str) -> str:
    payload = _json_dump({"u": updated_at, "n": int(number or 0), "id": item_uid}).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_cursor(cursor: Any) -> tuple[str, int, str]:
    if not isinstance(cursor, str) or not cursor:
        raise InvalidRequestError("cursor is invalid")
    padded = cursor + "=" * (-len(cursor) % 4)
    try:
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
    except (binascii.Error, ValueError, UnicodeDecodeError) as exc:
        raise InvalidRequestError("cursor is invalid") from exc
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("u"), str)
        or not isinstance(data.get("id"), str)
        or not isinstance(data.get("n"), int)
    ):
        raise InvalidRequestError("cursor is invalid")
    return data["u"], int(data["n"]), data["id"]


def _col(cols: set[str], name: str, fallback_sql: str) -> str:
    return name if name in cols else fallback_sql


def list_items(
    conn: sqlite3.Connection,
    *,
    now: Any = None,
    state: str | None = None,
    status: str | None = None,
    cat_id: str | None = None,
    assignee: str | None = None,
    assignee_id: str | None = None,
    chat_id: str | None = None,
    include_closed: Any = False,
    include_snoozed: Any = False,
    stale_days: Any = None,
    limit: Any = None,
    cursor: Any = None,
    actor: Any = None,
) -> dict[str, Any]:
    """Read projection of the Orca Items list (domain rows only)."""

    now_dt, now_str = _now_dt(now)
    wanted_state = state if state is not None else status
    if wanted_state is not None and wanted_state not in STATES:
        raise InvalidRequestError(f"unknown state: {wanted_state!r}")
    if state is not None and status is not None and state != status:
        raise InvalidRequestError("state and status disagree")
    sd = DEFAULT_STALE_DAYS if stale_days is None else stale_days
    if isinstance(sd, bool) or not isinstance(sd, int) or sd < 1 or sd > 365:
        raise InvalidRequestError("stale_days must be an integer in 1..365")
    lim = _validate_limit(limit, default=LIMITS["list_limit_default"], maximum=LIMITS["list_limit_max"])

    actor_kind = None
    actor_id = None
    if actor is not None:
        if isinstance(actor, Mapping):
            actor_kind = actor.get("kind")
            actor_id = actor.get("id")
        else:
            actor_kind = getattr(actor, "kind", None)
            actor_id = getattr(actor, "id", None)
    if actor_kind == "cat":
        if cat_id is not None and cat_id != actor_id:
            raise NotOwnerError("cat can only list its own items", reason="cat_scope")
        cat_id = actor_id
    assignee_filter = assignee if assignee is not None else assignee_id
    if cat_id is not None and assignee_filter is not None and cat_id != assignee_filter:
        raise NotOwnerError("cat filter and assignee filter disagree", reason="cat_scope")

    cols = set(_table_columns(conn, "items"))
    source_expr = _col(cols, "source", "NULL")
    number_expr = _col(cols, "number", "NULL")
    snoozed_expr = _col(cols, "snoozed_until", "NULL")
    chat_expr = _col(cols, "chat_id", "cat_id")

    internal = ",".join("?" for _ in INTERNAL_SOURCES)
    scope_clauses = [f"({source_expr} IS NULL OR {source_expr} NOT IN ({internal}))"]
    scope_params: list[Any] = [*INTERNAL_SOURCES]
    if cat_id is not None:
        scope_clauses.append("cat_id = ?")
        scope_params.append(cat_id)
    if chat_id is not None:
        scope_clauses.append(f"{chat_expr} = ?")
        scope_params.append(chat_id)
    if assignee_filter is not None:
        scope_clauses.append("cat_id = ?")
        scope_params.append(assignee_filter)
    scope_sql = " AND ".join(scope_clauses)

    # Counts use the scope filters (not state / closed / snooze / pagination),
    # all evaluated against one `now` snapshot.
    count_rows = _fetchall_dicts(conn, f"SELECT * FROM items WHERE {scope_sql}", scope_params)
    open_count = 0
    needs_you_count = 0
    stale_count = 0
    for raw in count_rows:
        item = _norm_item_row(raw)
        if item["state"] not in NON_TERMINAL_STATES:
            continue
        open_count += 1
        snoozed = _is_snoozed(item.get("snoozed_until"), now_dt)
        if item["state"] == "needs_you" and not snoozed:
            needs_you_count += 1
        active_work = _has_active_work(conn, item["item_uid"])
        if _compute_stale(
            item["state"],
            item.get("last_activity_at") or item.get("updated_at"),
            item.get("snoozed_until"),
            now_dt=now_dt,
            stale_days=sd,
            active_work=active_work,
        ):
            stale_count += 1
    counts = {"open": open_count, "needs_you": needs_you_count, "stale": stale_count}

    where = list(scope_clauses)
    params = list(scope_params)
    if wanted_state is not None:
        where.append("state = ?")
        params.append(wanted_state)
    if not include_closed:
        where.append("state IN ('planned','working','waiting','needs_you')")
    if not include_snoozed:
        where.append(f"({snoozed_expr} IS NULL OR {snoozed_expr} = '' OR {snoozed_expr} <= ?)")
        params.append(now_str)
    if cursor is not None:
        cu, cn, cid = _decode_cursor(cursor)
        where.append(
            "(updated_at < ? OR (updated_at = ? AND COALESCE(" + number_expr + ",0) < ?) "
            "OR (updated_at = ? AND COALESCE(" + number_expr + ",0) = ? AND item_uid > ?))"
        )
        params.extend([cu, cu, cn, cu, cn, cid])
    sql = (
        f"SELECT * FROM items WHERE {' AND '.join(where)} "
        f"ORDER BY updated_at DESC, COALESCE({number_expr},0) DESC, item_uid ASC LIMIT ?"
    )
    params.append(lim + 1)
    rows = _fetchall_dicts(conn, sql, params)
    has_more = len(rows) > lim
    page_rows = rows[:lim]
    items = [
        _item_record(conn, _norm_item_row(r), now_dt=now_dt, stale_days=sd) for r in page_rows
    ]
    next_cursor = None
    if has_more and page_rows:
        last = page_rows[-1]
        next_cursor = _encode_cursor(str(last["updated_at"]), last.get("number"), str(last["item_uid"]))
    return {
        "items": items,
        "count": len(items),
        "next_cursor": next_cursor,
        "counts": counts,
        "read_only": False,
    }


def _fetch_open_wait(conn: sqlite3.Connection, item_uid: str) -> dict[str, Any] | None:
    if not _table_exists(conn, "item_waiting_asks"):
        return None
    row = _fetchone_dict(conn, "SELECT * FROM item_waiting_asks WHERE item_uid = ?", (item_uid,))
    if row is None:
        return None
    out = {
        "wait_id": row.get("wait_id"),
        "item_uid": row.get("item_uid"),
        "expected_version": row.get("expected_version"),
        "wake_at": row.get("wake_at"),
        "lease_owner": row.get("lease_owner"),
        "lease_expires_at": row.get("lease_expires_at"),
        "fencing_token": row.get("fencing_token"),
        "attempt_count": row.get("attempt_count"),
        "created_at": row.get("created_at"),
        "note": row.get("note"),
    }
    return out


def show_item(
    conn: sqlite3.Connection,
    item_uid: str,
    *,
    now: Any = None,
    stale_days: Any = None,
    events_limit: Any = None,
    events_cursor: Any = None,
) -> dict[str, Any]:
    now_dt, _ = _now_dt(now)
    sd = DEFAULT_STALE_DAYS if stale_days is None else stale_days
    if isinstance(sd, bool) or not isinstance(sd, int) or sd < 1 or sd > 365:
        raise InvalidRequestError("stale_days must be an integer in 1..365")
    lim = _validate_limit(
        events_limit, default=LIMITS["events_limit_default"], maximum=LIMITS["events_limit_max"],
        name="events_limit",
    )
    item = _require_events_item(conn, item_uid)
    record = _item_record(conn, item, now_dt=now_dt, stale_days=sd)
    page = _fetch_events_page(conn, item_uid, limit=lim, cursor=events_cursor, descending=True)
    return {
        "item": record,
        "links": record["links"],
        "links_fingerprint": record["links_fingerprint"],
        "mail_summary": record["mail_summary"],
        "events": page["events"],
        "next_cursor": page["next_cursor"],
        "events_next_cursor": page["next_cursor"],
        "wait": _fetch_open_wait(conn, item_uid),
        "read_only": False,
    }


# --------------------------------------------------------------------------- #
# event replay
# --------------------------------------------------------------------------- #
def _event_id_int(event: Mapping[str, Any]) -> int:
    raw = event.get("event_id", event.get("id"))
    if isinstance(raw, int):
        return raw
    return _parse_event_ref(raw)


def replay_item(
    events: Sequence[Mapping[str, Any]],
    *,
    item_uid: str | None = None,
    now: Any = None,
    stale_days: int = DEFAULT_STALE_DAYS,
    has_active_work: bool = False,
) -> dict[str, Any]:
    """Rebuild the materialized item view purely from its event stream.

    Accepts the read-projection event shape returned by :func:`list_events` /
    :func:`show_item` (ascending or descending order is normalised by event id).
    """

    now_dt, _ = _now_dt(now)
    ordered = sorted((dict(e) for e in events), key=_event_id_int)
    uid = item_uid
    if uid is None and ordered:
        uid = ordered[0].get("item_uid")
    rec: dict[str, Any] = {
        "item_uid": uid,
        "cat_id": None,
        "title": "",
        "state": "planned",
        "status": "planned",
        "version": 0,
        "last_event_id": None,
        "pending_question_uid": None,
        "source": None,
        "external_id": None,
        "created_at": None,
        "updated_at": None,
        "terminal_at": None,
        "closed_at": None,
        "number": None,
        "assignee_kind": "bot",
        "description": "",
        "done_means": None,
        "chat_id": None,
        "made_by": None,
        "close_note": None,
        "snoozed_until": None,
        "snoozed": False,
        "stale": False,
        "last_activity_at": None,
        "others_last_event_id": None,
        "owner_opened_at": None,
        "question_event": None,
        "wait_event": None,
        "links": [],
        "links_fingerprint": links_fingerprint([]),
        "mail_summary": {"owed": 0, "sent": 0, "last_owed_event": None},
    }
    links: list[dict[str, Any]] = []
    owed = 0
    sent = 0
    last_owed: int | None = None

    # Group events by action (legacy events without an action are their own group).
    groups: list[list[dict[str, Any]]] = []
    current_key: Any = object()
    for ev in ordered:
        key = ev.get("action") if ev.get("action") is not None else ("solo", _event_id_int(ev))
        if key != current_key:
            groups.append([])
            current_key = key
        groups[-1].append(ev)

    for group in groups:
        group_kinds: set[str] = set()
        group_last_created: str | None = None
        group_actor_kind = "orca"
        for idx, ev in enumerate(group):
            eid_int = _event_id_int(ev)
            kind = ev.get("kind") or LEGACY_EVENT_KIND_MAP.get(str(ev.get("event_type")), "status")
            data = ev.get("data")
            if not isinstance(data, dict):
                data = _json_loads(data, {}) or {}
            actor = ev.get("actor") or {}
            actor_kind = actor.get("kind") if isinstance(actor, Mapping) else "orca"
            if idx == 0:
                group_actor_kind = str(actor_kind or "orca")
            created_at = ev.get("created_at") or ev.get("occurred_at")
            group_last_created = created_at
            group_kinds.add(str(kind))
            version = ev.get("version")
            if version is not None:
                rec["version"] = int(version)
            rec["last_event_id"] = eid_int
            if created_at is not None:
                rec["updated_at"] = created_at

            if kind == "made":
                if data.get("title") is not None:
                    rec["title"] = data.get("title")
                rec["description"] = data.get("description") or ""
                rec["done_means"] = data.get("done_means")
                rec["chat_id"] = data.get("chat_id")
                rec["cat_id"] = data.get("cat_id")
                rec["assignee_kind"] = data.get("assignee_kind") or "bot"
                rec["number"] = data.get("number")
                rec["source"] = data.get("source")
                rec["external_id"] = data.get("external_id")
                rec["made_by"] = data.get("made_by")
                # Legacy created events only carry external_id JSON metadata.
                if data.get("description") is None and (data.get("source") == "explicit_handoff"):
                    meta = _json_loads(data.get("external_id"), {}) or {}
                    if isinstance(meta, dict):
                        if rec["description"] == "" and isinstance(meta.get("description"), str):
                            rec["description"] = meta["description"]
                        if not rec["chat_id"] and isinstance(meta.get("chat_id"), str) and meta.get("chat_id"):
                            rec["chat_id"] = meta["chat_id"]
                rec["created_at"] = created_at
                if not rec["chat_id"]:
                    rec["chat_id"] = rec["cat_id"]
                state = ev.get("to_state") or "planned"
                rec["state"] = state
                for link in data.get("links") or []:
                    if isinstance(link, Mapping) and "kind" in link and "ref" in link:
                        entry = {
                            "kind": str(link["kind"]),
                            "ref": str(link["ref"]),
                            "legacy": False,
                            "added_event": _e(eid_int),
                        }
                        if entry not in links:
                            links.append(entry)
            elif kind == "edited":
                for field in ("title", "description", "done_means"):
                    if field in data:
                        rec[field] = data[field]
            elif kind == "status":
                from_state = ev.get("from_state") or data.get("from")
                to_state = ev.get("to_state") or data.get("to")
                if data.get("reopened"):
                    rec["terminal_at"] = None
                    rec["closed_at"] = None
                    rec["close_note"] = None
                    rec["snoozed_until"] = None
                    rec["pending_question_uid"] = None
                    rec["question_event"] = None
                    rec["wait_event"] = None
                if to_state:
                    rec["state"] = to_state
                if to_state == "needs_you":
                    rec["question_event"] = eid_int
                    if data.get("question_uid") is not None:
                        rec["pending_question_uid"] = data.get("question_uid")
                if to_state == "waiting":
                    rec["wait_event"] = eid_int
                if from_state == "needs_you" and to_state != "needs_you":
                    rec["pending_question_uid"] = None
                    rec["question_event"] = None
                if from_state == "waiting" and to_state != "waiting":
                    rec["wait_event"] = None
                if to_state in TERMINAL_STATES:
                    rec["terminal_at"] = created_at
                    rec["closed_at"] = created_at
                    if "close_note" in data:
                        rec["close_note"] = data.get("close_note")
                    else:
                        rec["close_note"] = data.get("reason")
            elif kind == "linked":
                lkind = data.get("kind")
                lref = data.get("ref")
                legacy_flag = bool(data.get("legacy", False))
                if lkind is not None and lref is not None:
                    if data.get("removed"):
                        links = [
                            l
                            for l in links
                            if not (
                                l["kind"] == lkind
                                and l["ref"] == lref
                                and (not legacy_flag or l.get("legacy"))
                            )
                        ]
                    else:
                        entry = {
                            "kind": str(lkind),
                            "ref": str(lref),
                            "legacy": legacy_flag,
                            "added_event": _e(eid_int),
                        }
                        if entry not in links:
                            links.append(entry)
            elif kind == "reassigned":
                to = data.get("to") if isinstance(data.get("to"), Mapping) else {}
                if to.get("kind"):
                    rec["assignee_kind"] = to.get("kind")
                if to.get("kind") == "bot" and to.get("id"):
                    rec["cat_id"] = to.get("id")
            elif kind == "snoozed":
                rec["snoozed_until"] = data.get("until")
            elif kind == "unsnoozed":
                rec["snoozed_until"] = None
            elif kind == "wait_ended":
                rec["wait_event"] = None
            elif kind == "commented":
                pass

            mail = ev.get("mail")
            if mail == "owed":
                owed += 1
                if last_owed is None or eid_int > last_owed:
                    last_owed = eid_int
            elif mail == "sent":
                sent += 1

        # Per-action last_activity rule.
        if group_actor_kind != "orca" and not group_kinds <= {"snoozed", "unsnoozed"}:
            rec["last_activity_at"] = group_last_created
        if rec["created_at"] is None and group:
            rec["created_at"] = group[0].get("created_at") or group[0].get("occurred_at")

    links.sort(key=lambda l: (str(l["kind"]), str(l["ref"]), 1 if l.get("legacy") else 0))
    rec["links"] = links
    rec["links_fingerprint"] = links_fingerprint(links)
    rec["mail_summary"] = {"owed": owed, "sent": sent, "last_owed_event": _e(last_owed)}
    rec["status"] = rec["state"]
    rec["closed_at"] = rec["terminal_at"]
    if rec["last_activity_at"] is None:
        rec["last_activity_at"] = rec["updated_at"] or rec["created_at"]
    rec["snoozed"] = _is_snoozed(rec["snoozed_until"], now_dt)
    rec["stale"] = _compute_stale(
        rec["state"],
        rec["last_activity_at"],
        rec["snoozed_until"],
        now_dt=now_dt,
        stale_days=stale_days,
        active_work=has_active_work,
    )
    return rec


_COMPARE_FIELDS: tuple[str, ...] = (
    "title",
    "description",
    "done_means",
    "state",
    "version",
    "last_event_id",
    "pending_question_uid",
    "terminal_at",
    "close_note",
    "snoozed_until",
    "last_activity_at",
    "assignee_kind",
    "cat_id",
    "chat_id",
    "number",
    "question_event",
    "wait_event",
    "links",
    "links_fingerprint",
    "mail_summary",
)


def detect_bypass_writes(
    conn: sqlite3.Connection,
    item_uid: str | None = None,
    *,
    now: Any = None,
    stale_days: int = DEFAULT_STALE_DAYS,
) -> list[dict[str, Any]]:
    """Compare materialized ``items`` columns against event replay.

    A direct ``UPDATE items`` that bypasses the adapter appends no event; the
    materialized title/state/version diverges from replay and is reported here.
    Read projection keeps materialized columns authoritative (runner writes are
    tolerated), while the mismatch is surfaced for auditing.
    """

    now_dt, _ = _now_dt(now)
    if item_uid is not None:
        row = _fetch_item(conn, item_uid)
        rows = [row] if row is not None else []
    else:
        rows = [_norm_item_row(r) for r in _fetchall_dicts(conn, "SELECT * FROM items")]
    diffs: list[dict[str, Any]] = []
    for item in rows:
        uid = item["item_uid"]
        events = _all_events_raw(conn, uid)
        if not events:
            continue
        # Only audit Orca-managed streams; legacy rows were created upstream.
        if any(e.get("legacy_event_type") for e in events):
            continue
        active = _has_active_work(conn, uid)
        replayed = replay_item(
            events, item_uid=uid, now=now_dt, stale_days=stale_days, has_active_work=active
        )
        materialized = _item_record(conn, item, now_dt=now_dt, stale_days=stale_days)
        for field in _COMPARE_FIELDS:
            if materialized.get(field) != replayed.get(field):
                diffs.append(
                    {
                        "item_uid": uid,
                        "field": field,
                        "materialized": materialized.get(field),
                        "replayed": replayed.get(field),
                        "version": item.get("version"),
                        "last_event_id": item.get("last_event_id"),
                        "max_event_id": events[-1].get("id"),
                    }
                )
    return diffs


# --------------------------------------------------------------------------- #
# write engine: actor / spec
# --------------------------------------------------------------------------- #
@dataclass
class Actor:
    kind: str
    id: str
    chat_id: str | None = None

    @classmethod
    def coerce(cls, value: Any) -> "Actor":
        if isinstance(value, Actor):
            actor = value
        elif isinstance(value, Mapping):
            actor = cls(kind=value.get("kind"), id=value.get("id"), chat_id=value.get("chat_id"))
        elif value is not None:
            actor = cls(
                kind=getattr(value, "kind", None),
                id=getattr(value, "id", None),
                chat_id=getattr(value, "chat_id", None),
            )
        else:
            raise InvalidRequestError("actor is required")
        if actor.kind not in ACTOR_KINDS:
            raise InvalidRequestError(f"unknown actor kind: {actor.kind!r}")
        if not isinstance(actor.id, str) or not actor.id.strip():
            raise InvalidRequestError("actor.id is required")
        if actor.chat_id is not None and not isinstance(actor.chat_id, str):
            raise InvalidRequestError("actor.chat_id must be a string or null")
        return Actor(kind=actor.kind, id=actor.id, chat_id=actor.chat_id)

    def to_dict(self) -> dict[str, Any]:
        return {"kind": self.kind, "id": self.id, "chat_id": self.chat_id}


@dataclass
class ActionSpec:
    op: str
    actor: Any
    item_uid: str | None = None
    expected_version: Any = None
    checked_links: Any = None
    idempotency_key: str | None = None
    request_sha256: str | None = None
    now: str | None = None
    title: Any = None
    description: Any = None
    done_means: Any = None
    status: Any = None
    comment: Any = None
    reason: Any = None
    wait_note: Any = None
    wait_until: Any = None
    question: Any = None
    approval_event_id: Any = None
    force: Any = False
    links: Any = None
    cat_id: Any = None
    chat_id: Any = None
    assignee_kind: Any = None
    assignee_id: Any = None
    kind: Any = None
    ref: Any = None
    until: Any = None
    days: Any = None
    decision: Any = None
    source: Any = None
    external_id: Any = None
    initial_status: Any = None
    wait_id: Any = None
    fencing_token: Any = None
    text: Any = None
    event_id: Any = None
    compat: Any = False


_SPEC_FIELDS = {f.name for f in dataclass_fields(ActionSpec)}


def _coerce_spec(spec: Any) -> ActionSpec:
    if isinstance(spec, ActionSpec):
        values = {name: getattr(spec, name) for name in _SPEC_FIELDS}
    elif isinstance(spec, Mapping):
        values = {name: spec.get(name) for name in _SPEC_FIELDS if name in spec}
    else:
        values = {name: getattr(spec, name) for name in _SPEC_FIELDS if hasattr(spec, name)}
    if "op" not in values or not values.get("op"):
        raise InvalidRequestError("spec.op is required")
    op = values.get("op")
    if not isinstance(op, str):
        raise InvalidRequestError("spec.op must be a string")
    values["op"] = op
    actor_value = values.get("actor")
    if actor_value is None and op == "mark_mail_sent":
        actor_value = {"kind": "orca", "id": "orca"}
    values["actor"] = Actor.coerce(actor_value)
    values.setdefault("force", False)
    result = ActionSpec(**{k: v for k, v in values.items() if k in _SPEC_FIELDS})
    if result.force is None:
        result.force = False
    return result


def _op_timestamp(spec: ActionSpec, now: Any) -> str:
    if now is not None:
        return normalize_timestamp(now)
    if spec.now is not None:
        return normalize_timestamp(spec.now)
    return _utc_now()


def _request_hash(spec: ActionSpec) -> str:
    payload: dict[str, Any] = {}
    for name in _SPEC_FIELDS:
        if name in ("idempotency_key", "request_sha256", "now"):
            continue
        value = getattr(spec, name)
        if name == "actor":
            value = spec.actor.to_dict()
        payload[name] = value
    return hashlib.sha256(_json_dump(payload).encode("utf-8")).hexdigest()


# --------------------------------------------------------------------------- #
# write engine: validation helpers
# --------------------------------------------------------------------------- #
def _check_str_limit(
    value: Any, *, field: str, max_len: int, allow_empty: bool = False, strip: bool = False
) -> str:
    if not isinstance(value, str):
        raise InvalidRequestError(f"{field} must be a string")
    text = value.strip() if strip else value
    if not allow_empty and not text.strip():
        raise InvalidRequestError(f"{field} must not be empty")
    if len(text) > max_len:
        raise InvalidRequestError(f"{field} exceeds {max_len} characters")
    return text


def _require_item_domain(conn: sqlite3.Connection, item_uid: Any) -> dict[str, Any]:
    if not isinstance(item_uid, str) or not item_uid:
        raise InvalidRequestError("item_uid is required")
    item = _fetch_item(conn, item_uid)
    if item is None or (item.get("source") or "") in INTERNAL_SOURCES:
        raise NotFoundError("item not found")
    return item


def _require_owner(actor: Actor, action: str) -> None:
    if actor.kind != "owner":
        raise NotOwnerError(f"'{action}' requires the owner", reason="owner_only")


def _require_assignee_or_owner(item: Mapping[str, Any], actor: Actor, action: str) -> None:
    if actor.kind == "owner":
        return
    if actor.kind == "cat" and item.get("cat_id") == actor.id:
        return
    if actor.kind == "orca":
        return
    raise NotOwnerError(f"'{action}' requires the owner or the assignee cat", reason="not_assignee")


def _made_by_id(item: Mapping[str, Any]) -> str | None:
    meta = _json_loads(item.get("made_by"), None)
    if isinstance(meta, Mapping):
        value = meta.get("id")
        return str(value) if value is not None else None
    return None


def _require_comment_right(item: Mapping[str, Any], actor: Actor) -> None:
    if actor.kind in ("owner", "orca"):
        return
    if actor.kind == "cat":
        if item.get("cat_id") == actor.id or _made_by_id(item) == actor.id:
            return
    raise NotOwnerError("comment requires owner, assignee cat or made_by cat", reason="not_commenter")


def _guard_closed(item: Mapping[str, Any]) -> None:
    if item["state"] in TERMINAL_STATES:
        raise ItemClosedError(
            "item is closed", details={"state": item["state"], "version": item["version"]}
        )


def _check_expected_version(spec: ActionSpec, item: Mapping[str, Any], *, required: bool = True) -> None:
    ev = spec.expected_version
    if ev is None:
        if required:
            raise InvalidRequestError("expected_version is required")
        return
    if isinstance(ev, bool) or not isinstance(ev, int) or ev < 1:
        raise InvalidRequestError("expected_version must be a positive integer")
    if ev != int(item["version"]):
        raise ItemChangedError(
            expected_version=ev, current_version=int(item["version"])
        )


def _normalize_checked_links(value: Any) -> list[tuple[str, str]]:
    if not isinstance(value, (list, tuple)):
        raise InvalidRequestError("checked_links must be an array of {kind, ref}")
    pairs: set[tuple[str, str]] = set()
    for entry in value:
        if not isinstance(entry, Mapping):
            raise InvalidRequestError("checked_links entries must be {kind, ref}")
        kind = entry.get("kind")
        ref = entry.get("ref")
        if kind not in LINK_KINDS:
            raise InvalidRequestError(f"unknown link kind in checked_links: {kind!r}")
        if not isinstance(ref, str) or not ref:
            raise InvalidRequestError("checked_links ref must be a non-empty string")
        pairs.add((str(kind), ref))
    return sorted(pairs)


def _canonical_current_links(conn: sqlite3.Connection, item_uid: str) -> list[tuple[str, str]]:
    links = _get_active_links(conn, item_uid)
    return sorted({(str(l["kind"]), str(l["ref"])) for l in links})


def _check_checked_links(conn: sqlite3.Connection, spec: ActionSpec, item: Mapping[str, Any]) -> list[tuple[str, str]] | None:
    if spec.checked_links is None:
        return None
    requested = _normalize_checked_links(spec.checked_links)
    current = _canonical_current_links(conn, item["item_uid"])
    if requested != current:
        raise ItemChangedError(
            expected_version=spec.expected_version if isinstance(spec.expected_version, int) else None,
            current_version=int(item["version"]),
            reason="checked_links_mismatch",
            details={"links_fingerprint": links_fingerprint(current)},
        )
    return requested


def _assert_links_stable(conn: sqlite3.Connection, item: Mapping[str, Any], expected: list[tuple[str, str]] | None) -> None:
    if expected is None:
        return
    current = _canonical_current_links(conn, item["item_uid"])
    if current != expected:
        raise ItemChangedError(
            current_version=int(item["version"]), reason="checked_links_drift"
        )


def _is_own_dispatch_ref(ref: str, cat_id: str) -> bool:
    if not isinstance(ref, str) or not ref:
        return False
    if ref == cat_id or ref == f"dispatch:{cat_id}":
        return True
    prefix = f"dispatch:{cat_id}"
    if ref.startswith(prefix + ":") or ref.startswith(prefix + "/"):
        return True
    return False


def _parse_approval_id(value: Any) -> int:
    return _parse_event_ref(value, field_name="approval_event_id")


def _latest_owner_decision(
    conn: sqlite3.Connection, item_uid: str, question_uid: str | None
) -> tuple[int | None, dict[str, Any] | None]:
    rows = _fetchall_dicts(
        conn,
        "SELECT event_id, payload FROM item_events "
        "WHERE item_uid = ? AND event_type = 'owner_decision' ORDER BY event_id DESC",
        (item_uid,),
    )
    for row in rows:
        payload = _json_loads(row.get("payload"), {}) or {}
        if isinstance(payload, dict) and payload.get("question_uid") == question_uid:
            return int(row["event_id"]), payload
    return None, None


def _validate_approval(
    conn: sqlite3.Connection, item: Mapping[str, Any], approval_event_id: Any
) -> int:
    question_uid = item.get("pending_question_uid")
    if approval_event_id is None:
        raise QuestionClosedError("approval_event_id is required to leave needs_you")
    try:
        event_id = _parse_approval_id(approval_event_id)
    except InvalidRequestError as exc:
        raise QuestionClosedError("approval_event_id is invalid") from exc
    latest_id, latest_payload = _latest_owner_decision(conn, item["item_uid"], question_uid)
    if latest_id is None:
        raise QuestionClosedError("no owner decision exists for the pending question")
    if event_id != latest_id:
        raise QuestionClosedError(
            "approval_event_id is not the latest owner decision for the pending question",
            details={"approval_event_id": _e(event_id), "latest_decision": _e(latest_id)},
        )
    if (latest_payload or {}).get("decision") != "approve":
        raise QuestionClosedError(
            "the latest owner decision rejected the question",
            details={"decision": (latest_payload or {}).get("decision")},
        )
    return event_id


def _validate_wait_note(value: Any) -> str:
    if not isinstance(value, str):
        raise InvalidRequestError("wait_note must be a non-empty string")
    if not value.strip():
        raise InvalidRequestError("wait_note must be non-empty")
    if "\n" in value or "\r" in value:
        raise InvalidRequestError("wait_note must not contain line breaks")
    if len(value) > LIMITS["wait_note"]:
        raise InvalidRequestError(f"wait_note exceeds {LIMITS['wait_note']} characters")
    return value


def _validate_wait_until(value: Any, now_dt: datetime) -> str:
    if not isinstance(value, str) or not value.strip():
        raise InvalidRequestError("wait_until is required")
    raw = value.strip()
    if raw.endswith("Z") or raw.endswith("z"):
        raw = raw[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError as exc:
        raise InvalidRequestError("wait_until must be ISO-8601") from exc
    if parsed.tzinfo is None:
        raise InvalidRequestError("wait_until must carry a timezone")
    parsed = parsed.astimezone(timezone.utc)
    if parsed <= now_dt:
        raise InvalidRequestError("wait_until must be in the future")
    return _fmt_ts(parsed)


def _compute_number_next(conn: sqlite3.Connection, cat_id: str) -> int:
    row = conn.execute(
        "SELECT COALESCE(MAX(number), 0) + 1 FROM items WHERE cat_id = ? AND number IS NOT NULL",
        (cat_id,),
    ).fetchone()
    return int(row[0]) if row else 1


def _next_seq(conn: sqlite3.Connection, item_uid: str) -> int:
    row = conn.execute(
        "SELECT COALESCE(MAX(seq), 0) + 1 FROM item_events WHERE item_uid = ?", (item_uid,)
    ).fetchone()
    return int(row[0]) if row else 1


def _insert_event(
    conn: sqlite3.Connection,
    *,
    item_uid: str,
    seq: int,
    event_type: str,
    orca_kind: str,
    from_state: str | None,
    to_state: str,
    version: int,
    actor: Actor,
    actor_chat_id: str | None,
    reason: str | None,
    payload: Mapping[str, Any],
    now: str,
) -> int:
    cursor = conn.execute(
        """
        INSERT INTO item_events
            (item_uid, seq, event_type, from_state, to_state, version,
             actor, actor_kind, reason, payload, occurred_at,
             orca_kind, actor_chat_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            item_uid,
            seq,
            event_type,
            from_state,
            to_state,
            version,
            actor.id,
            _DB_ACTOR_KIND[actor.kind],
            reason,
            _json_dump(dict(payload)),
            now,
            orca_kind,
            actor_chat_id,
        ),
    )
    return int(cursor.lastrowid)


def _events_by_ids(conn: sqlite3.Connection, ids: Sequence[int]) -> list[dict[str, Any]]:
    if not ids:
        return []
    placeholders = ",".join("?" for _ in ids)
    rows = _fetchall_dicts(
        conn,
        f"SELECT * FROM item_events WHERE event_id IN ({placeholders}) ORDER BY event_id ASC",
        tuple(ids),
    )
    return [_event_record(r) for r in rows]


def _mutation_response(
    conn: sqlite3.Connection,
    item_uid: str,
    ids: Sequence[int],
    first_id: int | None,
    *,
    now_dt: datetime,
    owed_mail: Mapping[str, Any] | None = None,
    extra: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    item = _require_item_domain(conn, item_uid)
    record = _item_record(conn, item, now_dt=now_dt, stale_days=DEFAULT_STALE_DAYS)
    events = _events_by_ids(conn, ids)
    response: dict[str, Any] = {
        "item": record,
        "events": events,
        "event": events[0] if events else None,
        "action": _e(first_id),
        "version": record["version"],
        "links": record["links"],
        "links_fingerprint": record["links_fingerprint"],
        "owed_mail": dict(owed_mail) if owed_mail else None,
    }
    if extra:
        response.update(extra)
    return response


def _noop_response(conn: sqlite3.Connection, item: Mapping[str, Any], *, now_dt: datetime) -> dict[str, Any]:
    record = _item_record(conn, item, now_dt=now_dt, stale_days=DEFAULT_STALE_DAYS)
    return {
        "item": record,
        "events": [],
        "event": None,
        "action": None,
        "version": record["version"],
        "links": record["links"],
        "links_fingerprint": record["links_fingerprint"],
        "owed_mail": None,
        "noop": True,
    }


class _Ctx:
    """Collects the events + column updates of one single-item write action."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        item: Mapping[str, Any],
        actor: Actor,
        ts: str,
        *,
        checked_expected: list[tuple[str, str]] | None = None,
    ) -> None:
        self.conn = conn
        self.item = item
        self.actor = actor
        self.ts = ts
        self.item_uid = item["item_uid"]
        self.old_state = item["state"]
        self.new_version = int(item["version"]) + 1
        self.checked_expected = checked_expected
        self.events: list[dict[str, Any]] = []
        self.extra_updates: dict[str, Any] = {}
        self.post_hooks: list[Callable[[list[int], int], None]] = []
        self.owed_mail: dict[str, Any] | None = None
        if actor.kind == "cat":
            self.actor_chat_id = actor.chat_id if actor.chat_id is not None else item.get("chat_id")
        else:
            self.actor_chat_id = actor.chat_id
        self.item_chat_id = item.get("chat_id") or item.get("cat_id")

    def add_event(
        self,
        *,
        orca_kind: str,
        event_type: str,
        from_state: str | None,
        to_state: str,
        data: Mapping[str, Any] | None = None,
        reason: str | None = None,
    ) -> int:
        if orca_kind not in ORCA_EVENT_KINDS:
            raise InvalidRequestError(f"unknown orca event kind: {orca_kind!r}")
        index = len(self.events)
        self.events.append(
            {
                "orca_kind": orca_kind,
                "event_type": event_type,
                "from_state": from_state,
                "to_state": to_state,
                "payload": dict(data or {}),
                "reason": reason,
            }
        )
        return index

    def post(self, hook: Callable[[list[int], int], None]) -> None:
        self.post_hooks.append(hook)

    def _mail_triggered(self) -> bool:
        if self.actor.kind == "owner":
            return True
        if self.actor.kind == "cat":
            return self.actor_chat_id != self.item_chat_id
        return False

    def execute(self) -> tuple[list[int], int]:
        conn = self.conn
        _assert_links_stable(conn, self.item, self.checked_expected)
        if not self.events:
            raise InvalidRequestError("action produced no events")
        seq = _next_seq(conn, self.item_uid)
        ids: list[int] = []
        for ev in self.events:
            eid = _insert_event(
                conn,
                item_uid=self.item_uid,
                seq=seq,
                event_type=ev["event_type"],
                orca_kind=ev["orca_kind"],
                from_state=ev["from_state"],
                to_state=ev["to_state"],
                version=self.new_version,
                actor=self.actor,
                actor_chat_id=self.actor_chat_id,
                reason=ev["reason"],
                payload=ev["payload"],
                now=self.ts,
            )
            ids.append(eid)
            seq += 1
        first_id = ids[0]
        placeholders = ",".join("?" for _ in ids)
        conn.execute(
            f"UPDATE item_events SET action = ? WHERE event_id IN ({placeholders})",
            (first_id, *ids),
        )
        # Owed mail reservation: one per (action, chat).
        self.owed_mail = None
        if self._mail_triggered():
            existing = conn.execute(
                "SELECT event_id FROM item_events WHERE action = ? AND mail_chat_id = ? "
                "AND mail IN ('owed','sent') LIMIT 1",
                (first_id, self.item_chat_id),
            ).fetchone()
            if existing is None:
                conn.execute(
                    "UPDATE item_events SET mail = 'owed', mail_chat_id = ? "
                    "WHERE event_id = ? AND mail IS NULL",
                    (self.item_chat_id, first_id),
                )
                self.owed_mail = {
                    "event_id": _e(first_id),
                    "action": _e(first_id),
                    "item_uid": self.item_uid,
                    "chat_id": self.item_chat_id,
                    "kind": self.events[0]["orca_kind"],
                }
        for hook in self.post_hooks:
            hook(ids, first_id)

        updates = dict(self.extra_updates)
        updates["version"] = self.new_version
        updates["last_event_id"] = ids[-1]
        updates["updated_at"] = self.ts
        kinds = {ev["orca_kind"] for ev in self.events}
        if self.actor.kind != "orca" and not kinds <= {"snoozed", "unsnoozed"}:
            updates["last_activity_at"] = self.ts
        cols = list(updates.keys())
        sql = (
            "UPDATE items SET "
            + ", ".join(f"{c} = ?" for c in cols)
            + " WHERE item_uid = ? AND version = ? AND state = ?"
        )
        cursor = conn.execute(
            sql,
            (*(updates[c] for c in cols), self.item_uid, int(self.item["version"]), self.old_state),
        )
        if cursor.rowcount != 1:  # pragma: no cover - BEGIN IMMEDIATE excludes racing writers
            raise ItemChangedError(current_version=int(self.item["version"]), reason="concurrent_write")
        return ids, first_id


# --------------------------------------------------------------------------- #
# write engine: operations
# --------------------------------------------------------------------------- #
def _validation_version_check(spec: ActionSpec, item: Mapping[str, Any], conn: sqlite3.Connection) -> list[tuple[str, str]] | None:
    _check_expected_version(spec, item)
    return _check_checked_links(conn, spec, item)


def _op_add(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str) -> dict[str, Any]:
    if actor.kind == "cat":
        if spec.cat_id is not None and spec.cat_id != actor.id:
            raise NotOwnerError("cat can only create items for itself", reason="cat_scope")
        cat_id = actor.id
    else:
        cat_id = spec.cat_id
        if (cat_id is None or not isinstance(cat_id, str) or not cat_id.strip()) and spec.assignee_kind == "owner":
            cat_id = spec.assignee_id if isinstance(spec.assignee_id, str) and spec.assignee_id else "owner"
    if not isinstance(cat_id, str) or not cat_id.strip():
        raise InvalidRequestError("cat_id is required")
    cat_id = cat_id.strip()

    assignee_kind = spec.assignee_kind if spec.assignee_kind is not None else "bot"
    if assignee_kind not in ("bot", "group", "owner"):
        raise InvalidRequestError("assignee_kind must be one of bot/group/owner")

    title = _check_str_limit(spec.title, field="title", max_len=LIMITS["title"], strip=True)
    description = "" if spec.description is None else _check_str_limit(
        spec.description, field="description", max_len=LIMITS["description"], allow_empty=True
    )
    done_means = None
    if spec.done_means is not None:
        done_means = _check_str_limit(
            spec.done_means, field="done_means", max_len=LIMITS["done_means"], allow_empty=True
        )

    chat_id = spec.chat_id if spec.chat_id is not None else cat_id
    if not isinstance(chat_id, str) or not chat_id.strip():
        raise InvalidRequestError("chat_id must be a non-empty string")
    chat_id = chat_id.strip()

    source = spec.source if spec.source is not None else "orca_item"
    if not isinstance(source, str) or not source:
        raise InvalidRequestError("source must be a non-empty string")
    if source in INTERNAL_SOURCES:
        raise InvalidRequestError("internal sources cannot be created through the Orca Items engine")

    external_id = spec.external_id
    if isinstance(external_id, (dict, list)):
        external_id = _json_dump(external_id)
    elif external_id is not None and not isinstance(external_id, str):
        raise InvalidRequestError("external_id must be a string, object or null")

    initial_status = spec.initial_status
    if initial_status is not None and initial_status not in ("planned", "working"):
        raise InvalidRequestError("initial_status must be 'planned' or 'working'")

    # links validation
    input_links: list[tuple[str, str]] = []
    if spec.links is not None:
        if not isinstance(spec.links, (list, tuple)):
            raise InvalidRequestError("links must be an array")
        seen: set[tuple[str, str]] = set()
        for entry in spec.links:
            if not isinstance(entry, Mapping):
                raise InvalidRequestError("links entries must be {kind, ref}")
            kind = entry.get("kind")
            ref = entry.get("ref")
            if kind not in LINK_KINDS:
                raise InvalidRequestError(f"unknown link kind: {kind!r}")
            if not isinstance(ref, str) or not ref:
                raise InvalidRequestError("link ref must be a non-empty string")
            pair = (str(kind), ref)
            if pair not in seen:
                seen.add(pair)
                input_links.append(pair)
        if len(input_links) > LIMITS["links"]:
            raise InvalidRequestError(f"links exceed limit of {LIMITS['links']}")

    item_uid = spec.item_uid if spec.item_uid is not None else f"item_{uuid.uuid4().hex}"
    if not isinstance(item_uid, str) or not item_uid.strip():
        raise InvalidRequestError("item_uid must be a non-empty string")
    if _fetch_item(conn, item_uid) is not None:
        raise InvalidRequestError("item_uid already exists")

    number = _compute_number_next(conn, cat_id)
    made_by_actor_chat = actor.chat_id if actor.kind == "cat" and actor.chat_id is not None else chat_id
    made_by = {"kind": actor.kind, "id": actor.id, "chat_id": made_by_actor_chat}
    made_by_json = _json_dump(made_by)

    conn.execute(
        """
        INSERT INTO items
            (item_uid, cat_id, title, state, version, last_event_id, pending_question_uid,
             source, external_id, created_at, updated_at, terminal_at,
             number, assignee_kind, description, done_means, chat_id, made_by, close_note,
             snoozed_until, last_activity_at, others_last_event_id, question_event, wait_event,
             owner_opened_at)
        VALUES (?, ?, ?, 'planned', 1, NULL, NULL, ?, ?, ?, ?, NULL,
                ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, NULL)
        """,
        (
            item_uid,
            cat_id,
            title,
            source,
            external_id,
            ts,
            ts,
            number,
            assignee_kind,
            description,
            done_means,
            chat_id,
            made_by_json,
            ts,
        ),
    )

    data: dict[str, Any] = {
        "title": title,
        "description": description,
        "done_means": done_means,
        "cat_id": cat_id,
        "chat_id": chat_id,
        "assignee_kind": assignee_kind,
        "number": number,
        "source": source,
        "external_id": external_id,
        "made_by": made_by,
        "links": [{"kind": k, "ref": r} for k, r in input_links],
    }
    actor_chat_id = actor.chat_id if actor.kind == "cat" else actor.chat_id
    if actor.kind == "cat" and actor_chat_id is None:
        actor_chat_id = chat_id
    ids: list[int] = []
    seq = 1
    made_id = _insert_event(
        conn,
        item_uid=item_uid,
        seq=seq,
        event_type="created",
        orca_kind="made",
        from_state=None,
        to_state="planned",
        version=1,
        actor=actor,
        actor_chat_id=actor_chat_id,
        reason=None,
        payload=data,
        now=ts,
    )
    ids.append(made_id)
    seq += 1
    final_state = "planned"
    if initial_status == "working":
        status_id = _insert_event(
            conn,
            item_uid=item_uid,
            seq=seq,
            event_type="transition",
            orca_kind="status",
            from_state="planned",
            to_state="working",
            version=1,
            actor=actor,
            actor_chat_id=actor_chat_id,
            reason=None,
            payload={"from": "planned", "to": "working"},
            now=ts,
        )
        ids.append(status_id)
        final_state = "working"
    first_id = ids[0]
    placeholders = ",".join("?" for _ in ids)
    conn.execute(
        f"UPDATE item_events SET action = ? WHERE event_id IN ({placeholders})", (first_id, *ids)
    )

    owed_mail = None
    mail_triggered = actor.kind == "owner" or (
        actor.kind == "cat" and actor_chat_id != chat_id
    )
    if mail_triggered:
        conn.execute(
            "UPDATE item_events SET mail = 'owed', mail_chat_id = ? WHERE event_id = ?",
            (chat_id, first_id),
        )
        owed_mail = {
            "event_id": _e(first_id),
            "action": _e(first_id),
            "item_uid": item_uid,
            "chat_id": chat_id,
            "kind": "made",
        }

    for kind, ref in input_links:
        try:
            conn.execute(
                "INSERT INTO orca_item_links(item_uid, kind, ref, active, added_event, removed_event, "
                "created_at, removed_at) VALUES (?, ?, ?, 1, ?, NULL, ?, NULL)",
                (item_uid, kind, ref, first_id, ts),
            )
            conn.execute(
                "INSERT INTO orca_active_item_links(item_uid, kind, ref, added_event, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (item_uid, kind, ref, first_id, ts),
            )
        except sqlite3.IntegrityError as exc:
            raise ItemChangedError(
                "link ref is already active on another item", reason="link_conflict"
            ) from exc

    conn.execute(
        "UPDATE items SET state = ?, last_event_id = ? WHERE item_uid = ?",
        (final_state, ids[-1], item_uid),
    )
    now_dt, _ = _now_dt(ts)
    return _mutation_response(
        conn, item_uid, ids, first_id, now_dt=now_dt, owed_mail=owed_mail
    )


def _validate_edit_fields(spec: ActionSpec) -> dict[str, str]:
    out: dict[str, str] = {}
    if spec.title is not None:
        out["title"] = _check_str_limit(spec.title, field="title", max_len=LIMITS["title"], strip=True)
    if spec.description is not None:
        out["description"] = _check_str_limit(
            spec.description, field="description", max_len=LIMITS["description"], allow_empty=True
        )
    if spec.done_means is not None:
        out["done_means"] = _check_str_limit(
            spec.done_means, field="done_means", max_len=LIMITS["done_means"], allow_empty=True
        )
    return out


def _op_set(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    if actor.kind == "cat" and item.get("cat_id") != actor.id:
        raise NotOwnerError("set requires owner or assignee cat", reason="not_assignee")
    if actor.kind == "cat" and spec.force:
        raise NotOwnerError("only owner may force done", reason="owner_only")
    if spec.status == "needs_you" and actor.kind != "owner":
        raise NotOwnerError("only owner may set status=needs_you", reason="owner_only")
    if spec.comment is not None and spec.status is None:
        raise InvalidRequestError("comment requires status in PATCH set")
    checked_expected = _validation_version_check(spec, item, conn)

    edits = _validate_edit_fields(spec)
    if spec.status is None and spec.comment is None and not edits:
        raise InvalidRequestError("no fields to update")
    target = spec.status
    if target is not None and target not in STATES:
        raise InvalidRequestError(f"unknown status: {target!r}")
    if target is not None and target == item["state"]:
        target = None
    if spec.comment is not None:
        comment_text = _check_str_limit(spec.comment, field="comment", max_len=LIMITS["text"])
    else:
        comment_text = None
    if spec.wait_note is not None or spec.wait_until is not None:
        if target != "waiting":
            raise InvalidRequestError("wait_note/wait_until are only allowed when status=waiting")
    if spec.question is not None and target != "needs_you":
        raise InvalidRequestError("question is only allowed when status=needs_you")

    changed_edit = {k: v for k, v in edits.items() if item.get(k) != v}
    if target is None and comment_text is None and not changed_edit:
        return _noop_response(conn, item, now_dt=now_dt)

    # ---- business validation of the status transition ----
    status_payload: dict[str, Any] = {}
    updates: dict[str, Any] = {}
    wait_note = None
    wait_until = None
    wait_id_new = None
    question_uid_new = None
    leaving_wait = False
    if target is not None:
        from_state = item["state"]
        if from_state == "needs_you" and target == "waiting":
            raise InvalidRequestError("needs_you cannot move directly to waiting")
        if (from_state, target) not in ORCA_ALLOWED_TRANSITIONS:
            raise InvalidRequestError(f"illegal transition {from_state} -> {target}")
        if target == "needs_you":
            _require_owner(actor, "set status=needs_you")
            question = _check_str_limit(spec.question, field="question", max_len=LIMITS["question"])
            question_uid_new = f"q_{uuid.uuid4().hex}"
            status_payload.update({"question": question, "question_uid": question_uid_new})
            updates["pending_question_uid"] = question_uid_new
        if target == "waiting":
            wait_note = _validate_wait_note(spec.wait_note)
            wait_until = _validate_wait_until(spec.wait_until, now_dt)
            wait_id_new = f"wait_{uuid.uuid4().hex}"
            status_payload.update({"wait_note": wait_note, "wait_until": wait_until, "wait_id": wait_id_new})
        if from_state == "needs_you" and target == "working":
            approval_id = _validate_approval(conn, item, spec.approval_event_id)
            status_payload["approval_event_id"] = _e(approval_id)
        if from_state == "waiting" and target == "working" and actor.kind == "cat":
            ask = _fetch_open_wait(conn, item["item_uid"])
            live = False
            if ask is not None:
                lease_owner = ask.get("lease_owner")
                lease_expires_at = ask.get("lease_expires_at")
                if lease_owner and lease_expires_at:
                    try:
                        live = _parse_ts(lease_expires_at) > now_dt
                    except ItemsError:
                        live = False
                if spec.wait_id is not None and ask.get("wait_id") != spec.wait_id:
                    live = False
                if spec.fencing_token is not None:
                    try:
                        if int(spec.fencing_token) != int(ask.get("fencing_token") or 0):
                            live = False
                    except (TypeError, ValueError):
                        live = False
            if not live:
                raise ItemChangedError(
                    "item changed; re-read and retry", reason="wait_claim_required"
                )
        if target == "done":
            force = bool(spec.force)
            if force:
                _require_owner(actor, "force done")
            reason = None
            if spec.reason is not None:
                if isinstance(spec.reason, str) and not spec.reason.strip():
                    reason = None
                else:
                    reason = _check_str_limit(spec.reason, field="reason", max_len=LIMITS["reason"])
            if force and not reason:
                raise InvalidRequestError("force done requires a non-empty reason")
            if not force and _has_active_work(conn, item["item_uid"]):
                raise ItemHasOpenWorkError("item has open work; use force with a reason")
            status_payload.update({"reason": reason, "close_note": reason})
            if force:
                status_payload["force"] = True
            updates["terminal_at"] = ts
            updates["close_note"] = reason
        if target == "canceled":
            reason = _check_str_limit(spec.reason, field="reason", max_len=LIMITS["reason"])
            status_payload.update({"reason": reason, "close_note": reason})
            updates["terminal_at"] = ts
            updates["close_note"] = reason
        if from_state == "needs_you" and target != "needs_you":
            updates["pending_question_uid"] = None
        if from_state == "waiting" and target != "waiting":
            leaving_wait = True
        status_payload = {"from": from_state, "to": target, **status_payload}
        updates["state"] = target

    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    if changed_edit:
        ctx.add_event(
            orca_kind="edited",
            event_type="transition",
            from_state=item["state"],
            to_state=item["state"],
            data=dict(changed_edit),
        )
        updates.update(changed_edit)
    status_idx = None
    if target is not None:
        status_idx = ctx.add_event(
            orca_kind="status",
            event_type="transition",
            from_state=item["state"],
            to_state=target,
            data=status_payload,
            reason=status_payload.get("reason"),
        )
    wait_ended_idx = None
    if leaving_wait:
        old_wait_event = item.get("wait_event")
        wait_ended_idx = ctx.add_event(
            orca_kind="wait_ended",
            event_type="transition",
            from_state=target,
            to_state=target,
            data={"wait_event": _e(old_wait_event) if old_wait_event is not None else None,
                  "reason": spec.reason if isinstance(spec.reason, str) and spec.reason else "status_change"},
        )
        updates["wait_event"] = None
    if comment_text is not None:
        result_state = target if target is not None else item["state"]
        ctx.add_event(
            orca_kind="commented",
            event_type="transition",
            from_state=result_state,
            to_state=result_state,
            data={"text": comment_text},
        )
    ctx.extra_updates.update(updates)

    old_state = item["state"]
    if target == "needs_you" and status_idx is not None:
        def _hook_question(ids: list[int], first: int, idx: int = status_idx) -> None:
            conn.execute(
                "UPDATE items SET question_event = ? WHERE item_uid = ?", (ids[idx], item["item_uid"])
            )
        ctx.post(_hook_question)
    if target in TERMINAL_STATES or (old_state == "needs_you" and target not in (None, "needs_you")):
        def _hook_clear_question(ids: list[int], first: int) -> None:
            # pending_question_uid is cleared in the same UPDATE that flips state
            # (the items CHECK forbids state!=needs_you while it is non-NULL).
            conn.execute(
                "UPDATE items SET question_event = NULL WHERE item_uid = ?",
                (item["item_uid"],),
            )
        ctx.post(_hook_clear_question)
    if old_state == "waiting":
        def _hook_drop_wait(ids: list[int], first: int) -> None:
            conn.execute("DELETE FROM item_waiting_asks WHERE item_uid = ?", (item["item_uid"],))
        ctx.post(_hook_drop_wait)
    if target == "waiting":
        def _hook_new_wait(ids: list[int], first: int, idx: int = status_idx) -> None:
            conn.execute("DELETE FROM item_waiting_asks WHERE item_uid = ?", (item["item_uid"],))
            conn.execute(
                "INSERT INTO item_waiting_asks(wait_id, item_uid, expected_version, wake_at, lease_owner, "
                "lease_expires_at, fencing_token, attempt_count, created_at, note) "
                "VALUES (?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)",
                (wait_id_new, item["item_uid"], ctx.new_version, wait_until, ts, wait_note),
            )
            conn.execute(
                "UPDATE items SET wait_event = ? WHERE item_uid = ?", (ids[idx], item["item_uid"])
            )
        ctx.post(_hook_new_wait)
    if target in TERMINAL_STATES:
        def _hook_release_legacy(ids: list[int], first: int) -> None:
            conn.execute(
                "UPDATE item_links SET revoked_at = ? WHERE item_uid = ? AND revoked_at IS NULL",
                (ts, item["item_uid"]),
            )
            conn.execute("DELETE FROM active_item_links WHERE item_uid = ?", (item["item_uid"],))
        ctx.post(_hook_release_legacy)

    ids, first_id = ctx.execute()
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail
    )


def _op_comment(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    _require_comment_right(item, actor)
    checked_expected = _validation_version_check(spec, item, conn)
    raw_text = spec.comment if spec.comment is not None else spec.text
    text = _check_str_limit(raw_text, field="text", max_len=LIMITS["text"])
    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    ctx.add_event(
        orca_kind="commented",
        event_type="transition",
        from_state=item["state"],
        to_state=item["state"],
        data={"text": text},
    )
    ids, first_id = ctx.execute()
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail
    )


def _op_done(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    _require_assignee_or_owner(item, actor, "done")
    if actor.kind == "cat" and spec.force:
        raise NotOwnerError("only owner may force done", reason="owner_only")
    checked_expected = _validation_version_check(spec, item, conn)
    from_state = item["state"]
    if (from_state, "done") not in ORCA_ALLOWED_TRANSITIONS:
        raise InvalidRequestError(f"illegal transition {from_state} -> done")
    force = bool(spec.force)
    if force:
        _require_owner(actor, "force done")
    reason = None
    if spec.reason is not None:
        if isinstance(spec.reason, str) and not spec.reason.strip():
            reason = None
        else:
            reason = _check_str_limit(spec.reason, field="reason", max_len=LIMITS["reason"])
    if force and not reason:
        raise InvalidRequestError("force done requires a non-empty reason")
    if not force and _has_active_work(conn, item["item_uid"]):
        raise ItemHasOpenWorkError("item has open work; use force with a reason")
    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    data: dict[str, Any] = {"from": from_state, "to": "done", "reason": reason, "close_note": reason}
    if force:
        data["force"] = True
    ctx.add_event(
        orca_kind="status",
        event_type="transition",
        from_state=from_state,
        to_state="done",
        data=data,
        reason=reason,
    )
    updates: dict[str, Any] = {"state": "done", "terminal_at": ts, "close_note": reason}
    if from_state == "waiting":
        ctx.add_event(
            orca_kind="wait_ended",
            event_type="transition",
            from_state="done",
            to_state="done",
            data={"wait_event": _e(item.get("wait_event")), "reason": reason or "status_change"},
        )
        updates["wait_event"] = None
    if from_state == "needs_you":
        updates["pending_question_uid"] = None
    ctx.extra_updates.update(updates)

    def _hook(ids: list[int], first: int) -> None:
        conn.execute("DELETE FROM item_waiting_asks WHERE item_uid = ?", (item["item_uid"],))
        conn.execute(
            "UPDATE items SET question_event = NULL WHERE item_uid = ?",
            (item["item_uid"],),
        )
        conn.execute(
            "UPDATE item_links SET revoked_at = ? WHERE item_uid = ? AND revoked_at IS NULL",
            (ts, item["item_uid"]),
        )
        conn.execute("DELETE FROM active_item_links WHERE item_uid = ?", (item["item_uid"],))
    ctx.post(_hook)
    ids, first_id = ctx.execute()
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail
    )


def _op_cancel(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    _require_assignee_or_owner(item, actor, "cancel")
    checked_expected = _validation_version_check(spec, item, conn)
    from_state = item["state"]
    if (from_state, "canceled") not in ORCA_ALLOWED_TRANSITIONS:
        raise InvalidRequestError(f"illegal transition {from_state} -> canceled")
    reason = _check_str_limit(spec.reason, field="reason", max_len=LIMITS["reason"])
    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    ctx.add_event(
        orca_kind="status",
        event_type="transition",
        from_state=from_state,
        to_state="canceled",
        data={"from": from_state, "to": "canceled", "reason": reason, "close_note": reason},
        reason=reason,
    )
    updates: dict[str, Any] = {"state": "canceled", "terminal_at": ts, "close_note": reason}
    if from_state == "waiting":
        ctx.add_event(
            orca_kind="wait_ended",
            event_type="transition",
            from_state="canceled",
            to_state="canceled",
            data={"wait_event": _e(item.get("wait_event")), "reason": reason},
        )
        updates["wait_event"] = None
    if from_state == "needs_you":
        updates["pending_question_uid"] = None
    ctx.extra_updates.update(updates)

    def _hook(ids: list[int], first: int) -> None:
        conn.execute("DELETE FROM item_waiting_asks WHERE item_uid = ?", (item["item_uid"],))
        conn.execute(
            "UPDATE items SET question_event = NULL WHERE item_uid = ?",
            (item["item_uid"],),
        )
        conn.execute(
            "UPDATE item_links SET revoked_at = ? WHERE item_uid = ? AND revoked_at IS NULL",
            (ts, item["item_uid"]),
        )
        conn.execute("DELETE FROM active_item_links WHERE item_uid = ?", (item["item_uid"],))
    ctx.post(_hook)
    ids, first_id = ctx.execute()
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail
    )


def _op_link(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    kind = spec.kind
    ref = spec.ref
    if kind not in LINK_KINDS:
        raise InvalidRequestError(f"unknown link kind: {kind!r}")
    if not isinstance(ref, str) or not ref:
        raise InvalidRequestError("ref must be a non-empty string")
    if actor.kind != "owner":
        allowed = False
        if actor.kind == "orca":
            allowed = True
        elif actor.kind == "cat" and kind == "dispatch" and _is_own_dispatch_ref(ref, actor.id):
            if item.get("cat_id") == actor.id or _made_by_id(item) == actor.id:
                allowed = True
        if not allowed:
            raise NotOwnerError("cat may only link its own dispatch ref of its own item", reason="link_forbidden")
    checked_expected = _validation_version_check(spec, item, conn)

    # Duplicate active link: idempotent 200, no new event and no version bump.
    orca_existing = _fetchone_dict(
        conn,
        "SELECT kind, ref, added_event FROM orca_active_item_links "
        "WHERE item_uid = ? AND kind = ? AND ref = ?",
        (item["item_uid"], kind, ref),
    )
    if orca_existing is not None:
        response = _noop_response(conn, item, now_dt=now_dt)
        response["link"] = {
            "kind": kind,
            "ref": ref,
            "legacy": False,
            "added_event": _e(orca_existing.get("added_event")),
        }
        response["noop"] = False
        response["already_linked"] = True
        return response
    for legacy in _get_active_links(conn, item["item_uid"]):
        if legacy.get("legacy") and legacy["kind"] == kind and legacy["ref"] == ref:
            response = _noop_response(conn, item, now_dt=now_dt)
            response["link"] = dict(legacy)
            response["noop"] = False
            response["already_linked"] = True
            return response

    current_links = _get_active_links(conn, item["item_uid"])
    if len(current_links) >= LIMITS["links"]:
        raise InvalidRequestError(f"links exceed limit of {LIMITS['links']}")

    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    link_idx = ctx.add_event(
        orca_kind="linked",
        event_type="transition",
        from_state=item["state"],
        to_state=item["state"],
        data={"kind": kind, "ref": ref},
    )

    def _hook(ids: list[int], first: int, idx: int = link_idx) -> None:
        event_id = ids[idx]
        try:
            conn.execute("DELETE FROM orca_item_links WHERE item_uid = ? AND kind = ? AND ref = ?",
                         (item["item_uid"], kind, ref))
            conn.execute(
                "INSERT INTO orca_item_links(item_uid, kind, ref, active, added_event, removed_event, "
                "created_at, removed_at) VALUES (?, ?, ?, 1, ?, NULL, ?, NULL)",
                (item["item_uid"], kind, ref, event_id, ts),
            )
            conn.execute(
                "INSERT INTO orca_active_item_links(item_uid, kind, ref, added_event, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (item["item_uid"], kind, ref, event_id, ts),
            )
        except sqlite3.IntegrityError as exc:
            raise ItemChangedError("link ref is already active on another item", reason="link_conflict") from exc
    ctx.post(_hook)
    ids, first_id = ctx.execute()
    extra = {
        "link": {"kind": kind, "ref": ref, "legacy": False, "added_event": _e(ids[link_idx])},
    }
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail, extra=extra
    )


def _op_unlink(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    kind = spec.kind
    ref = spec.ref
    if kind not in LINK_KINDS:
        raise InvalidRequestError(f"unknown link kind: {kind!r}")
    if not isinstance(ref, str) or not ref:
        raise InvalidRequestError("ref must be a non-empty string")
    if actor.kind != "owner":
        allowed = False
        if actor.kind == "orca":
            allowed = True
        elif actor.kind == "cat" and kind == "dispatch" and _is_own_dispatch_ref(ref, actor.id):
            if item.get("cat_id") == actor.id or _made_by_id(item) == actor.id:
                allowed = True
        if not allowed:
            raise NotOwnerError("cat may only unlink its own dispatch ref of its own item", reason="link_forbidden")
    checked_expected = _validation_version_check(spec, item, conn)

    orca_row = _fetchone_dict(
        conn,
        "SELECT kind, ref FROM orca_active_item_links WHERE item_uid = ? AND kind = ? AND ref = ?",
        (item["item_uid"], kind, ref),
    )
    legacy_row = None
    if orca_row is None and _table_exists(conn, "active_item_links"):
        candidates = []
        for row in _fetchall_dicts(
            conn, "SELECT link_type, target_ref, link_id FROM active_item_links WHERE item_uid = ?",
            (item["item_uid"],),
        ):
            if LEGACY_LINK_KIND_MAP.get(row["link_type"], "url") == kind and row["target_ref"] == ref:
                candidates.append(row)
        if candidates:
            candidates.sort(key=lambda r: str(r["link_type"]))
            legacy_row = candidates[0]
    if orca_row is None and legacy_row is None:
        raise NotFoundError("active link not found")

    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    is_legacy = legacy_row is not None
    unlink_idx = ctx.add_event(
        orca_kind="linked",
        event_type="transition",
        from_state=item["state"],
        to_state=item["state"],
        data={"kind": kind, "ref": ref, "removed": True, "legacy": is_legacy},
    )

    def _hook(ids: list[int], first: int, idx: int = unlink_idx) -> None:
        event_id = ids[idx]
        if is_legacy and legacy_row is not None:
            conn.execute(
                "UPDATE item_links SET revoked_at = ? WHERE link_id = ? AND revoked_at IS NULL",
                (ts, legacy_row["link_id"]),
            )
            conn.execute("DELETE FROM active_item_links WHERE link_id = ?", (legacy_row["link_id"],))
        else:
            conn.execute(
                "DELETE FROM orca_active_item_links WHERE item_uid = ? AND kind = ? AND ref = ?",
                (item["item_uid"], kind, ref),
            )
            conn.execute(
                "UPDATE orca_item_links SET active = 0, removed_event = ?, removed_at = ? "
                "WHERE item_uid = ? AND kind = ? AND ref = ?",
                (event_id, ts, item["item_uid"], kind, ref),
            )
    ctx.post(_hook)
    ids, first_id = ctx.execute()
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail
    )


def _op_reassign(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    _require_owner(actor, "reassign")
    checked_expected = _validation_version_check(spec, item, conn)
    new_kind = spec.assignee_kind
    if new_kind not in ("bot", "group", "owner"):
        raise InvalidRequestError("assignee_kind must be one of bot/group/owner")
    assignee_id = spec.assignee_id
    if assignee_id is not None and (not isinstance(assignee_id, str) or not assignee_id.strip()):
        raise InvalidRequestError("assignee_id must be a non-empty string or null")
    if new_kind == "bot" and not assignee_id:
        raise InvalidRequestError("assignee_id is required when assignee_kind=bot")
    if len(item.get("title") or "") > LIMITS["title"]:
        raise InvalidRequestError(f"title exceeds {LIMITS['title']} characters")
    from_kind = item.get("assignee_kind") or "bot"
    from_id = item.get("cat_id") if from_kind == "bot" else None
    to_id = assignee_id if assignee_id is not None else None
    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    ctx.add_event(
        orca_kind="reassigned",
        event_type="transition",
        from_state=item["state"],
        to_state=item["state"],
        data={"from": {"kind": from_kind, "id": from_id}, "to": {"kind": new_kind, "id": to_id}},
    )
    updates: dict[str, Any] = {"assignee_kind": new_kind}
    if new_kind == "bot":
        updates["cat_id"] = assignee_id.strip()
    ctx.extra_updates.update(updates)
    ids, first_id = ctx.execute()
    extra = {"assignee": {"kind": new_kind, "id": to_id if new_kind != "bot" else assignee_id.strip()}}
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail, extra=extra
    )


def _op_snooze(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    _require_owner(actor, "snooze")
    checked_expected = _validation_version_check(spec, item, conn)
    has_until = spec.until is not None
    has_days = spec.days is not None
    if has_until == has_days:
        raise InvalidRequestError("provide exactly one of until or days")
    if has_days:
        days = spec.days
        if isinstance(days, bool) or not isinstance(days, int) or days < 1 or days > 365:
            raise InvalidRequestError("days must be an integer in 1..365")
        until_str = _fmt_ts(now_dt + timedelta(days=days))
    else:
        if not isinstance(spec.until, str) or not spec.until.strip():
            raise InvalidRequestError("until must be an ISO-8601 timestamp")
        raw = spec.until.strip()
        if raw.endswith("Z") or raw.endswith("z"):
            raw = raw[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(raw)
        except ValueError as exc:
            raise InvalidRequestError("until must be ISO-8601") from exc
        if parsed.tzinfo is None:
            raise InvalidRequestError("until must carry a timezone")
        until_str = _fmt_ts(parsed.astimezone(timezone.utc))
    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    ctx.add_event(
        orca_kind="snoozed",
        event_type="transition",
        from_state=item["state"],
        to_state=item["state"],
        data={"until": until_str},
    )
    ctx.extra_updates["snoozed_until"] = until_str
    ids, first_id = ctx.execute()
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail
    )


def _op_unsnooze(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    _require_owner(actor, "unsnooze")
    checked_expected = _validation_version_check(spec, item, conn)
    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    ctx.add_event(
        orca_kind="unsnoozed",
        event_type="transition",
        from_state=item["state"],
        to_state=item["state"],
        data={},
    )
    ctx.extra_updates["snoozed_until"] = None
    ids, first_id = ctx.execute()
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail
    )


def _op_decide(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _guard_closed(item)
    _require_owner(actor, "decide")
    checked_expected = _validation_version_check(spec, item, conn)
    if item["state"] != "needs_you":
        raise QuestionClosedError("decide is only allowed while state=needs_you")
    decision = spec.decision
    if decision not in ("approve", "reject"):
        raise InvalidRequestError("decision must be 'approve' or 'reject'")
    reason = None
    if spec.reason is not None:
        reason = _check_str_limit(spec.reason, field="reason", max_len=LIMITS["reason"])
    question_uid = item.get("pending_question_uid")
    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    decision_idx = ctx.add_event(
        orca_kind="commented",
        event_type="owner_decision",
        from_state="needs_you",
        to_state="needs_you",
        data={"decision": decision, "question_uid": question_uid, "reason": reason, "text": reason or decision},
        reason=reason,
    )
    ids, first_id = ctx.execute()
    approval_event_id = _e(ids[decision_idx]) if decision == "approve" else None
    extra = {"decision": decision, "approval_event_id": approval_event_id}
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail, extra=extra
    )


def _op_reopen(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _require_owner(actor, "reopen")
    checked_expected = _validation_version_check(spec, item, conn)
    if item["state"] not in TERMINAL_STATES:
        raise InvalidRequestError("only done or canceled items can be reopened")
    target = spec.status if spec.status is not None else "planned"
    if target not in ("planned", "working"):
        raise InvalidRequestError("reopen status must be 'planned' or 'working'")
    reason = None
    if spec.reason is not None:
        reason = _check_str_limit(spec.reason, field="reason", max_len=LIMITS["reason"])
    previous_state = item["state"]
    ctx = _Ctx(conn, item, actor, ts, checked_expected=checked_expected)
    ctx.add_event(
        orca_kind="status",
        event_type="reopened",
        from_state=previous_state,
        to_state=target,
        data={"reopened": True, "previous_state": previous_state, "to": target, "reason": reason},
        reason=reason,
    )
    ctx.extra_updates.update(
        {
            "state": target,
            "terminal_at": None,
            "close_note": None,
            "snoozed_until": None,
            "pending_question_uid": None,
            "question_event": None,
            "wait_event": None,
        }
    )

    def _hook(ids: list[int], first: int) -> None:
        conn.execute("DELETE FROM item_waiting_asks WHERE item_uid = ?", (item["item_uid"],))
    ctx.post(_hook)
    ids, first_id = ctx.execute()
    return _mutation_response(
        conn, item["item_uid"], ids, first_id, now_dt=now_dt, owed_mail=ctx.owed_mail
    )


def _op_opened(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str, now_dt: datetime) -> dict[str, Any]:
    item = _require_item_domain(conn, spec.item_uid)
    _require_owner(actor, "opened")
    _check_expected_version(spec, item, required=False)
    conn.execute(
        "UPDATE items SET others_last_event_id = last_event_id, owner_opened_at = ? WHERE item_uid = ?",
        (ts, item["item_uid"]),
    )
    refreshed = _require_item_domain(conn, item["item_uid"])
    record = _item_record(conn, refreshed, now_dt=now_dt, stale_days=DEFAULT_STALE_DAYS)
    return {
        "item": record,
        "events": [],
        "event": None,
        "action": None,
        "version": record["version"],
        "links": record["links"],
        "links_fingerprint": record["links_fingerprint"],
        "owed_mail": None,
    }


def _op_mark_mail_sent(conn: sqlite3.Connection, spec: ActionSpec, actor: Actor, ts: str) -> dict[str, Any]:
    if actor.kind not in ("owner", "orca"):
        raise NotOwnerError("marking mail sent requires owner or internal trust", reason="owner_only")
    event_id = _parse_event_ref(
        spec.event_id if spec.event_id is not None else spec.item_uid, field_name="event_id"
    )
    row = _fetchone_dict(
        conn,
        "SELECT event_id, item_uid, action, mail, mail_chat_id, mail_sent_at, orca_kind, event_type "
        "FROM item_events WHERE event_id = ?",
        (event_id,),
    )
    if row is None:
        raise NotFoundError("mail event not found")
    action = row.get("action")
    base = {
        "event_id": _e(event_id),
        "action": _e(action) if action is not None else None,
        "chat_id": row.get("mail_chat_id"),
    }
    mail = row.get("mail")
    if mail == "sent":
        return {**base, "mail": "sent", "sent_at": row.get("mail_sent_at")}
    if mail != "owed":
        raise ItemChangedError(
            "event has no owed mail", reason="mail_not_owed", details={"mail": mail}
        )
    conn.execute(
        "UPDATE item_events SET mail = 'sent', mail_sent_at = ? WHERE event_id = ? AND mail = 'owed'",
        (ts, event_id),
    )
    return {**base, "mail": "sent", "sent_at": ts}


# --------------------------------------------------------------------------- #
# write engine: dispatcher
# --------------------------------------------------------------------------- #
def _apply_action_in_tx(conn: sqlite3.Connection, spec: ActionSpec, ts: str) -> dict[str, Any]:
    op = spec.op
    actor = spec.actor

    if op == "mark_mail_sent":
        return _op_mark_mail_sent(conn, spec, actor, ts)

    # Idempotency-Key replay is checked before version/terminal guards so a
    # retried request returns the exact original response (even after done).
    idempotency_hash: str | None = None
    if spec.idempotency_key and op != "opened":
        if not isinstance(spec.idempotency_key, str) or not spec.idempotency_key:
            raise InvalidRequestError("idempotency_key must be a non-empty string")
        idempotency_hash = spec.request_sha256 or _request_hash(spec)
        if _table_exists(conn, "orca_item_idempotency"):
            row = conn.execute(
                "SELECT request_sha256, response_json FROM orca_item_idempotency WHERE key = ?",
                (spec.idempotency_key,),
            ).fetchone()
            if row is not None:
                if str(row[0]) != idempotency_hash:
                    raise ItemChangedError("item changed; re-read and retry", reason="idempotency_key_reused")
                return json.loads(row[1])

    now_dt, _ = _now_dt(ts)
    if op == "add":
        result = _op_add(conn, spec, actor, ts)
    elif op == "set":
        result = _op_set(conn, spec, actor, ts, now_dt)
    elif op == "comment":
        result = _op_comment(conn, spec, actor, ts, now_dt)
    elif op == "done":
        result = _op_done(conn, spec, actor, ts, now_dt)
    elif op == "cancel":
        result = _op_cancel(conn, spec, actor, ts, now_dt)
    elif op == "link":
        result = _op_link(conn, spec, actor, ts, now_dt)
    elif op == "unlink":
        result = _op_unlink(conn, spec, actor, ts, now_dt)
    elif op == "reassign":
        result = _op_reassign(conn, spec, actor, ts, now_dt)
    elif op == "snooze":
        result = _op_snooze(conn, spec, actor, ts, now_dt)
    elif op == "unsnooze":
        result = _op_unsnooze(conn, spec, actor, ts, now_dt)
    elif op == "decide":
        result = _op_decide(conn, spec, actor, ts, now_dt)
    elif op == "reopen":
        result = _op_reopen(conn, spec, actor, ts, now_dt)
    elif op == "opened":
        result = _op_opened(conn, spec, actor, ts, now_dt)
    else:
        raise InvalidRequestError(f"unknown items operation: {op!r}")

    if spec.idempotency_key and op != "opened" and idempotency_hash is not None:
        conn.execute(
            "INSERT INTO orca_item_idempotency(key, request_sha256, response_json, created_at) "
            "VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET "
            "request_sha256 = excluded.request_sha256, response_json = excluded.response_json, "
            "created_at = excluded.created_at",
            (spec.idempotency_key, idempotency_hash, _json_dump(result), ts),
        )
    return result


def apply_action(
    conn: sqlite3.Connection, spec: Any, *, now: Any = None, ensure_schema: bool = True
) -> dict[str, Any]:
    """Synchronous core of :func:`write_action` (direct connection / tests)."""

    sp = _coerce_spec(spec)
    ts = _op_timestamp(sp, now)
    try:
        with _tx(conn):
            if ensure_schema:
                ensured = _ensure_in_tx(conn, ts)
                if not ensured.writable:
                    raise ItemsReadOnlyError(reason=ensured.read_only_reason)
            return _apply_action_in_tx(conn, sp, ts)
    except ItemsError:
        raise
    except sqlite3.Error as exc:
        raise ItemsUnavailableError(f"items storage error: {exc}") from exc


_WORKER_UNAVAILABLE_ERRORS = {
    "DBNotStartedError",
    "DBClosedError",
    "DBWriteRejectedError",
    "DatabaseBusyError",
    "DBOutcomeUnknownError",
    "DBOperationTimeout",
    "CatsDBError",
}


async def write_action(worker: Any, db_path: Any, spec: Any, *, now: Any = None) -> dict[str, Any]:
    """Single Items write entry point (runs through ``worker.submit``)."""

    sp = _coerce_spec(spec)
    ts = _op_timestamp(sp, now)
    mode = await items_runtime_mode_async(worker, db_path)
    if mode.unavailable:
        raise ItemsUnavailableError("items worker is unavailable")
    if mode.read_only:
        raise ItemsReadOnlyError(reason=mode.read_only_reason)

    def _op(conn: sqlite3.Connection) -> dict[str, Any]:
        try:
            with _tx(conn):
                ensured = _ensure_in_tx(conn, ts)
                if not ensured.writable:
                    raise ItemsReadOnlyError(reason=ensured.read_only_reason)
                return _apply_action_in_tx(conn, sp, ts)
        except ItemsError:
            raise
        except sqlite3.Error as exc:
            raise ItemsUnavailableError(f"items storage error: {exc}") from exc

    try:
        return await worker.submit(_op)
    except ItemsError:
        raise
    except Exception as exc:  # noqa: BLE001 - classified into the Orca error taxonomy
        name = type(exc).__name__
        if name == "DBReadOnlyModeError":
            raise ItemsReadOnlyError(reason="upstream_schema_newer") from exc
        if name in _WORKER_UNAVAILABLE_ERRORS or isinstance(exc, sqlite3.Error):
            raise ItemsUnavailableError(f"items worker unavailable: {exc}") from exc
        raise


async def mark_mail_sent(
    worker: Any, db_path: Any, event_id: Any, *, actor: Any = None, now: Any = None
) -> dict[str, Any]:
    """Mark an owed mail event as sent (idempotent)."""

    spec = {
        "op": "mark_mail_sent",
        "event_id": event_id,
        "actor": actor if actor is not None else {"kind": "orca", "id": "orca"},
    }
    return await write_action(worker, db_path, spec, now=now)


# --------------------------------------------------------------------------- #
# guarded helper for legacy internal-source rows (P2-B wiring)
# --------------------------------------------------------------------------- #
def update_internal_item(
    conn: sqlite3.Connection,
    item_uid: str,
    *,
    title: Any = _UNSET,
    external_id: Any = _UNSET,
    now: Any = None,
) -> dict[str, Any]:
    """Update an internal-source row (cat_mail/cat_todo/...) without Orca events.

    Refuses to touch Items-domain rows (``orca_item`` / ``explicit_handoff`` /
    NULL source): those must go through :func:`apply_action`.
    """

    ts = normalize_timestamp(now) if now is not None else _utc_now()
    with _tx(conn):
        item = _fetch_item(conn, item_uid)
        if item is None:
            raise NotFoundError("item not found")
        if (item.get("source") or "") not in INTERNAL_SOURCES:
            raise InvalidRequestError(
                "update_internal_item only accepts internal-source rows; use write_action for Items"
            )
        sets: list[str] = []
        params: list[Any] = []
        if title is not _UNSET:
            sets.append("title = ?")
            params.append(title)
        if external_id is not _UNSET:
            if isinstance(external_id, (dict, list)):
                external_id = _json_dump(external_id)
            sets.append("external_id = ?")
            params.append(external_id)
        sets.append("updated_at = ?")
        params.append(ts)
        conn.execute(
            f"UPDATE items SET {', '.join(sets)} WHERE item_uid = ?", (*params, item_uid)
        )
        updated = _fetch_item(conn, item_uid)
        return dict(updated or {})