"""Secret redaction for sidecar logs and events.

Thin adapter over :mod:`nexus_browser_service.secret_redaction`; the canonical
rules live in one place so browser logs share the same coverage as the rest of
the repository while keeping the legacy ``***`` placeholder and line-wide
header masking behavior.
"""

from __future__ import annotations

from collections.abc import Iterable

from .secret_redaction import redact_secrets

REDACTED = "***"

# Preserve the historical browser-adapter behavior: very short literal secrets
# (< 4 chars) are ignored to avoid mangling ordinary log text.
_MIN_LITERAL_SECRET_LEN = 4


def redact(text: str, secrets: Iterable[str] | None = None) -> str:
    """Mask known secret values and common secret-shaped strings.

    ``secrets`` should contain the actual API key loaded from config; it is
    replaced verbatim before pattern-based masking so values without a
    recognizable prefix are still removed. Existing Authorization/Cookie/
    Set-Cookie header masking keeps the legacy ``Header= ***`` whole-line form.
    """

    if not text:
        return text

    literal_secrets = [
        secret
        for secret in (secrets or ())
        if isinstance(secret, str) and len(secret) >= _MIN_LITERAL_SECRET_LEN
    ]
    return redact_secrets(
        text,
        placeholder=REDACTED,
        key_placeholder=REDACTED,
        token_placeholder=REDACTED,
        extra_secrets=literal_secrets,
        consume_authorization_scheme=True,
        consume_header_lines=True,
    )