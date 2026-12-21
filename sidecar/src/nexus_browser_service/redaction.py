"""Secret redaction for sidecar logs and events."""

from __future__ import annotations

import re
from collections.abc import Iterable

REDACTED = "***"

_AUTH_HEADER_RE = re.compile(r"(?i)\b(authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+")
_SECRET_PAIR_RE = re.compile(
    r"(?i)\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|password|passwd|secret)\b"
    r"\s*[:=]\s*([^\s,;]+)"
)
_SK_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b")
_BEARER_RE = re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._-]{8,}")


def redact(text: str, secrets: Iterable[str] | None = None) -> str:
    """Mask known secret values and common secret-shaped strings.

    ``secrets`` should contain the actual API key loaded from config; it is
    replaced verbatim before pattern-based masking so values without a
    recognizable prefix are still removed.
    """

    if not text:
        return text

    out = text
    for secret in secrets or ():
        if secret and len(secret) >= 4:
            out = out.replace(secret, REDACTED)

    out = _AUTH_HEADER_RE.sub(lambda match: f"{match.group(1)}= {REDACTED}", out)
    out = _SECRET_PAIR_RE.sub(lambda match: f"{match.group(1)}={REDACTED}", out)
    out = _SK_RE.sub(REDACTED, out)
    out = _BEARER_RE.sub(f"Bearer {REDACTED}", out)
    return out
