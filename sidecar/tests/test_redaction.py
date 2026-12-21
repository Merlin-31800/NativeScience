from __future__ import annotations

import logging

from nexus_browser_service.log_bridge import RedactingHandler
from nexus_browser_service.redaction import redact


def test_redact_known_secret_and_patterns() -> None:
    text = (
        "api_key=sk-abcdef123456 password: hunter2 "
        "Authorization: Bearer abcdefghijkl token=abc123"
    )
    output = redact(text, secrets=("sk-abcdef123456",))
    assert "sk-abcdef123456" not in output
    assert "hunter2" not in output
    assert "abcdefghijkl" not in output
    assert "abc123" not in output
    assert "***" in output


def test_handler_emits_level_and_redacted_message() -> None:
    captured: list[tuple[str, str]] = []
    handler = RedactingHandler(
        lambda level, message: captured.append((level, message)),
        secrets=("secret-value",),
    )
    record = logging.LogRecord(
        name="browser_use",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="using key secret-value and sk-12345678",
        args=(),
        exc_info=None,
    )
    handler.emit(record)
    assert captured == [("info", "using key *** and ***")]
