"""F07: shared session-scope normalization parity fixtures (TS <-> Python).

J2Z closed the former trim()/strip() divergences: every fixture row now has a
single ``expectedScope`` asserted identically by both languages, and the
fixture must not carry expectedTs/expectedPy/knownDivergence fields.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
HOST_PATH = REPO_ROOT / "sidecar" / "cats_host.py"
FIXTURE_PATH = REPO_ROOT / "tests" / "fixtures" / "sessionScopeCases.json"


def _load_host():
    spec = importlib.util.spec_from_file_location("cats_host_session_scope_under_test", HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()
FIXTURE = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
CASES = FIXTURE["cases"]


def test_fixture_set_is_well_formed_and_covers_required_shapes():
    ids = [case["id"] for case in CASES]
    assert len(CASES) == 76
    assert len(set(ids)) == len(ids)

    assert FIXTURE.get("knownDivergences") == []
    for case in CASES:
        assert isinstance(case.get("expectedScope"), str)
        assert "expectedTs" not in case
        assert "expectedPy" not in case
        assert "knownDivergence" not in case

    required_ids = {
        "private-basic",
        "mail-basic",
        "connector-basic",
        "connector-with-id",
        "group-safe-basic",
        "auto-safe-basic",
        "group-case-preserved",
        "group-padded-ascii",
        "group-padded-nbsp",
        "auto-padded-ideographic",
        "group-emoji",
        "group-id-len-120",
        "group-id-len-121",
        "group-id-len-128",
        "group-id-len-129",
        "group-id-len-256",
        "group-nul-inner",
        "group-traversal-dotdot",
        "group-semicolon",
        "null-input",
        "number-input",
        "div-leading-bom",
        "div-leading-file-separator",
    }
    assert required_ids <= set(ids)


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["id"])
def test_normalize_session_scope_shared_fixture_parity(case):
    assert host._normalize_session_scope(case["raw"]) == case["expectedScope"]


def test_js_trim_charset_matches_ecmascript_whitespace_and_lineterminators():
    assert set(host._JS_TRIM_CHARS) == {
        chr(code)
        for code in (
            0x0009,
            0x000A,
            0x000B,
            0x000C,
            0x000D,
            0x0020,
            0x00A0,
            0x1680,
            *range(0x2000, 0x200B),
            0x2028,
            0x2029,
            0x202F,
            0x205F,
            0x3000,
            0xFEFF,
        )
    }
    for excluded in ("\u001c", "\u001d", "\u001e", "\u001f", "\u0085", "\u180e", "\u200b"):
        assert excluded not in host._JS_TRIM_CHARS
    # Both ends are stripped repeatedly, only for the JS code point set.
    assert host._normalize_session_scope("\ufeffgroup:g1") == "group:g1"
    assert host._normalize_session_scope("group:g1\ufeff") == "group:g1"
    assert host._normalize_session_scope("\u001cgroup:g1") == "private"
    assert host._normalize_session_scope("group:g1\u001c") == "private"
    assert host._normalize_session_scope("\u0085group:g1\u0085") == "private"
    assert host._normalize_session_scope("group:g1\u0085") == "private"


def test_hash_contract_matches_shared_fixture():
    frozen = {
        "g 1": "136c8832aa05975f",
        "研发 1号": "4990afc1f9a81394",
        "x" * 200: "aa20c23e32018340",
        "a" * 200: "c2a908d98f5df987",
        "😺cat": "b4a2eb98993052ed",
        "y" * 256: "80fa903654ca03d1",
    }
    for scope_id, digest in frozen.items():
        assert hashlib.sha256(scope_id.encode("utf-8")).hexdigest()[:16] == digest

    hash_cases = [
        case
        for case in CASES
        if isinstance(case.get("expectedScope"), str) and ":h_" in case["expectedScope"]
    ]
    assert len(hash_cases) >= 20
    for case in hash_cases:
        expected = case["expectedScope"]
        kind, suffix = expected.split(":h_", 1)
        assert kind in {"group", "auto"}
        assert len(suffix) == 16
        assert all(ch in "0123456789abcdef" for ch in suffix)
        assert isinstance(case["raw"], str)
        raw = case["raw"].strip(host._JS_TRIM_CHARS)
        colon = raw.index(":")
        scope_id = raw[colon + 1 :]
        assert hashlib.sha256(scope_id.encode("utf-8")).hexdigest()[:16] == suffix
        assert host._normalize_session_scope(raw) == expected