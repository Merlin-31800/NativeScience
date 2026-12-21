from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from nexus_browser_service.redaction import REDACTED, redact
from nexus_browser_service.secret_redaction import DEFAULT_PLACEHOLDER, redact_secrets

FIXTURE_PATH = (
    Path(__file__).resolve().parents[2]
    / "tests"
    / "fixtures"
    / "secretRedactionCases.json"
)
FIXTURES: list[dict[str, Any]] = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
NON_HEADER_FIXTURES = [
    case for case in FIXTURES if "authorization" not in case["input"].lower()
]


def _assert_fixture_contract(case: dict[str, Any], output: str, adapter: str) -> None:
    for secret in case["mustRedact"]:
        assert secret not in output, f"{adapter} leaked {secret!r} for {case['id']}: {output!r}"
    for kept in case["mustKeep"]:
        assert kept in output, f"{adapter} lost {kept!r} for {case['id']}: {output!r}"
    if not case["mustRedact"]:
        assert output == case["input"], f"{adapter} changed ordinary text for {case['id']}"


@pytest.mark.parametrize("case", FIXTURES, ids=lambda case: case["id"])
def test_canonical_matches_shared_fixtures(case: dict[str, Any]) -> None:
    output = redact_secrets(case["input"])
    _assert_fixture_contract(case, output, "canonical")


@pytest.mark.parametrize("case", FIXTURES, ids=lambda case: case["id"])
def test_canonical_is_idempotent(case: dict[str, Any]) -> None:
    once = redact_secrets(case["input"])
    assert redact_secrets(once) == once


@pytest.mark.parametrize("case", NON_HEADER_FIXTURES, ids=lambda case: case["id"])
def test_browser_adapter_matches_non_header_fixtures(case: dict[str, Any]) -> None:
    # The legacy browser adapter masks Authorization/Cookie/Set-Cookie lines as a
    # whole line (including trailing context on the same line), so header-bearing
    # fixtures are asserted against canonical and dedicated adapter tests below.
    output = redact(case["input"])
    _assert_fixture_contract(case, output, "browser-adapter")


def test_canonical_default_placeholder_and_custom_placeholders() -> None:
    assert DEFAULT_PLACEHOLDER == "[REDACTED_SECRET]"
    sample = "api_key=supersecret sk-1234567890abcdef ghp_1234567890"
    assert redact_secrets(sample) == (
        "api_key=[REDACTED_SECRET] [REDACTED_SECRET] [REDACTED_SECRET]"
    )

    custom = redact_secrets(
        "api_key=supersecret sk-1234567890abcdef ghp_1234567890 Bearer tok12345678",
        placeholder="<GENERIC>",
        key_placeholder="<KEY>",
        token_placeholder="<TOKEN>",
    )
    assert "api_key=<GENERIC>" in custom
    assert "<KEY>" in custom
    assert "<TOKEN>" in custom
    assert "Bearer <GENERIC>" in custom
    assert "supersecret" not in custom
    assert "sk-1234567890abcdef" not in custom
    assert "ghp_1234567890" not in custom
    assert "tok12345678" not in custom


def test_canonical_extra_secrets_longest_first_and_empty_filtered() -> None:
    output = redact_secrets(
        "runtime=literal-secret plus literal-secret-long",
        placeholder="[REDACTED]",
        extra_secrets=["", "literal-secret", "literal-secret-long"],
    )
    assert output == "runtime=[REDACTED] plus [REDACTED]"


def test_canonical_authorization_scheme_modes() -> None:
    assert redact_secrets("Authorization: Bearer authsecret123") == (
        "Authorization: Bearer [REDACTED_SECRET]"
    )
    assert redact_secrets(
        "Authorization: Bearer authsecret123",
        consume_authorization_scheme=True,
    ) == "Authorization: [REDACTED_SECRET]"
    assert redact_secrets(
        'Authorization: Digest username="alice", response="deadbeef"',
        placeholder="[REDACTED]",
    ) == "Authorization: [REDACTED]"


def test_browser_adapter_literal_secrets_and_min_length_policy() -> None:
    assert REDACTED == "***"
    output = redact(
        "using key abc and abcd and secret-value",
        secrets=("abc", "abcd", "secret-value"),
    )
    # Legacy >=4 literal filter is preserved; longer explicit values are masked.
    assert output == "using key abc and *** and ***"


def test_browser_adapter_legacy_header_semantics() -> None:
    assert redact("Authorization: Bearer abcdef token=abc123") == "Authorization= ***"
    assert redact("cookie: session=abc; csrftoken=def") == "cookie= ***"
    assert redact("Set-Cookie: sid=xyz; HttpOnly") == "Set-Cookie= ***"


def test_browser_adapter_patterns_and_url_redaction() -> None:
    pattern_output = redact(
        "api_key=supersecret password: hunter2 sk-12345678 Bearer tok12345678"
    )
    assert "supersecret" not in pattern_output
    assert "hunter2" not in pattern_output
    assert "sk-12345678" not in pattern_output
    assert "tok12345678" not in pattern_output
    assert "api_key=***" in pattern_output
    assert "Bearer ***" in pattern_output

    url_output = redact(
        "https://user:hunter2@host/path?api_key=supersecret&token=abc123secret"
    )
    assert "hunter2" not in url_output
    assert "supersecret" not in url_output
    assert "abc123secret" not in url_output
    assert url_output.startswith("https://***@host/path")
    assert "api_key=***" in url_output
    assert "token=***" in url_output


def test_browser_adapter_idempotent() -> None:
    samples = [
        "Authorization: Bearer abcdef token=abc123",
        "Cookie: session=abc; csrftoken=def",
        "api_key=supersecret password: hunter2 sk-12345678 Bearer tok12345678",
        "https://user:hunter2@host/path?api_key=supersecret&token=abc123secret",
        "using key secret-value",
    ]
    for sample in samples:
        once = redact(sample, secrets=("secret-value",))
        assert redact(once, secrets=("secret-value",)) == once