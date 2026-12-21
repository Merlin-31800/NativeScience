"""F11 phase 1: QQ Mail config validation parity fixtures (TS <-> Python).

The TS implementation lives in src/shared/qqMailConfig.ts. Both languages read
tests/fixtures/qqMailConfigCases.json. Transport layers are intentionally NOT
merged: native nodemailer and sidecar smtplib/IMAP remain separate.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
HOST_PATH = REPO_ROOT / "sidecar" / "cats_host.py"
FIXTURE_PATH = REPO_ROOT / "tests" / "fixtures" / "qqMailConfigCases.json"


def _load_host():
    spec = importlib.util.spec_from_file_location("cats_host_qq_mail_under_test", HOST_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


host = _load_host()
FIXTURE = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
NATIVE_CASES = FIXTURE["nativeCases"]
CATS_CASES = FIXTURE["catsCases"]
REDACTION_CASES = FIXTURE["redactionCases"]
KNOWN_DIVERGENCES = FIXTURE["knownDivergences"]


def test_fixture_set_is_well_formed_and_covers_required_matrix():
    assert FIXTURE["version"] == 1
    assert len(NATIVE_CASES) >= 10
    assert len(CATS_CASES) >= 20
    assert len(NATIVE_CASES) + len(CATS_CASES) >= 20
    assert len(REDACTION_CASES) >= 3
    assert len(KNOWN_DIVERGENCES) >= 1

    ids = [case["id"] for case in NATIVE_CASES + CATS_CASES + KNOWN_DIVERGENCES]
    assert len(ids) == len(set(ids))
    for divergence in KNOWN_DIVERGENCES:
        assert divergence["kind"] == "cats"
        assert {"tsExpected", "pythonExpected"} <= set(divergence)


@pytest.mark.parametrize("case", CATS_CASES, ids=lambda case: case["id"])
def test_qq_mail_config_shared_fixture_parity(case):
    config = case["config"]
    expected = case["expected"]

    normalized, error = host._validate_qq_mail_config(config)
    branch_normalized, branch_error = host._validate_connector_config("qq_mail", config)

    if expected["status"] == "valid":
        assert expected["ok"] is True
        assert error is None
        assert normalized == expected["normalized"]
        assert branch_error is None
        assert branch_normalized == expected["normalized"]
    else:
        expected_error = expected["errors"][0]["message"]
        assert expected["ok"] is False
        assert normalized is None
        assert error == expected_error
        assert branch_normalized is None
        assert branch_error == expected_error

    if isinstance(config, dict):
        raw_secret = config.get("auth_code")
        if isinstance(raw_secret, str) and len(raw_secret) >= 4 and expected["status"] == "invalid":
            assert raw_secret not in f"{normalized!s} {error!s}"


@pytest.mark.parametrize("case", REDACTION_CASES, ids=lambda case: case["expectedMasked"] or "empty")
def test_qq_mail_secret_mask_matches_sidecar(case):
    assert host._mask_secret(case["secret"]) == case["expectedMasked"]


@pytest.mark.parametrize("case", KNOWN_DIVERGENCES, ids=lambda case: case["id"])
def test_known_divergences_are_pinned_on_python_side(case):
    expected = case["pythonExpected"]
    normalized, error = host._validate_qq_mail_config(case["config"])
    if expected["status"] == "valid":
        assert error is None
        assert normalized == expected["normalized"]
    else:
        assert normalized is None
        assert error == expected["error"]


def test_python_whitespace_strip_and_length_limits():
    # U+0085 is stripped by Python str.strip(); TS mirrors this explicitly.
    normalized, error = host._validate_qq_mail_config(
        {"email": "\u0085user@qq.com\u0085", "auth_code": "authcode1234"}
    )
    assert error is None
    assert normalized["email"] == "user@qq.com"

    email_at_limit = "a" * (320 - len("@qq.com")) + "@qq.com"
    assert len(email_at_limit) == 320
    normalized, error = host._validate_qq_mail_config(
        {"email": email_at_limit, "auth_code": "authcode1234"}
    )
    assert error is None
    assert normalized["email"] == email_at_limit

    normalized, error = host._validate_qq_mail_config(
        {"email": "a" + email_at_limit, "auth_code": "authcode1234"}
    )
    assert normalized is None
    assert error == "email must be a valid mailbox address"

    normalized, error = host._validate_qq_mail_config(
        {"email": "user@qq.com", "auth_code": "a" * 400}
    )
    assert error is None
    assert normalized["auth_code"] == "a" * 400

    normalized, error = host._validate_qq_mail_config(
        {"email": "user@qq.com", "auth_code": "a" * 401}
    )
    assert normalized is None
    assert error == "auth_code is required"

    emoji_secret = "😀" * 400
    assert len(emoji_secret) == 400
    normalized, error = host._validate_qq_mail_config(
        {"email": "user@qq.com", "auth_code": emoji_secret}
    )
    assert error is None
    assert normalized["auth_code"] == emoji_secret

    normalized, error = host._validate_qq_mail_config(
        {"email": "user@qq.com", "auth_code": emoji_secret + "😀"}
    )
    assert normalized is None
    assert error == "auth_code is required"

    # Host over-limit collapses to '' and falls back to the default host.
    normalized, error = host._validate_qq_mail_config(
        {
            "email": "user@qq.com",
            "auth_code": "authcode1234",
            "smtp_host": "a" * 256,
        }
    )
    assert error is None
    assert normalized["smtp_host"] == "smtp.qq.com"


def test_connector_branch_keeps_label_and_external_error_messages():
    normalized, error = host._validate_connector_config(
        "qq_mail",
        {"label": "  My Mail  ", "email": "user@qq.com", "auth_code": "authcode1234"},
    )
    assert error is None
    assert normalized == {
        "label": "My Mail",
        "email": "user@qq.com",
        "auth_code": "authcode1234",
        "smtp_host": "smtp.qq.com",
        "smtp_port": 465,
        "imap_host": "imap.qq.com",
        "imap_port": 993,
    }

    assert host._validate_connector_config(
        "qq_mail", {"email": "not-an-email", "auth_code": "abc"}
    ) == (None, "email must be a valid mailbox address")
    assert host._validate_connector_config(
        "qq_mail", {"email": "cat@qq.com"}
    ) == (None, "auth_code is required")
    assert host._validate_connector_config(
        "qq_mail", {"email": "cat@qq.com", "auth_code": "abc", "smtp_port": "abc"}
    ) == (None, "smtp_port must be an integer between 1 and 65535")