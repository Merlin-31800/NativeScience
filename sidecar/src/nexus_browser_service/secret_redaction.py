"""Canonical secret redaction shared by sidecar Python surfaces.

Pure Python (stdlib ``re`` only). Rule order and thresholds mirror the TypeScript
canonical module in ``src/shared/secretRedaction.ts`` so both languages consume
the same ``tests/fixtures/secretRedactionCases.json`` golden cases.

Display/log surfaces inject their own placeholders via arguments instead of
forking the pattern set. ``consume_header_lines`` is an opt-in compatibility
extension used by the browser-log adapter for its legacy line-wide
``Authorization``/``Cookie``/``Set-Cookie`` masking; it defaults to ``False`` so
the canonical behavior matches TypeScript.
"""

from __future__ import annotations

import re
from collections.abc import Iterable

DEFAULT_PLACEHOLDER = "[REDACTED_SECRET]"

# JS `\b` is ASCII word-boundary based. Explicit lookarounds avoid Python's
# Unicode `\b` treating adjacent CJK characters as word characters while still
# keeping Python/JS-compatible Unicode whitespace in `\s`.
_WB_START = r"(?<![A-Za-z0-9_])"
_WB_END = r"(?![A-Za-z0-9_])"

_SENSITIVE_KEY_NAMES = "|".join(
    [
        "x[_-]?cats[_-]?csrf",
        "x[_-]?csrf[_-]?token",
        "x[_-]?api[_-]?key",
        "api[_-]?key(?:[_-]?(?:value|val|id|header|hash))?",
        "access[_-]?key",
        "access[_-]?token(?:[_-]?(?:value|val|id|hash))?",
        "refresh[_-]?token(?:[_-]?(?:value|val|id|hash))?",
        "auth[_-]?token(?:[_-]?(?:value|val|id|hash))?",
        "auth[_-]?code",
        "client[_-]?secret(?:[_-]?(?:key|value|val|id|hash))?",
        "app[_-]?secret(?:[_-]?(?:key|value|val|id|hash))?",
        "(?:secret|private|signing|encryption)[_-]?key(?:[_-]?(?:pem|value|val|id|header|hash))?",
        "verification[_-]?token(?:[_-]?(?:value|val|id|hash))?",
        "id[_-]?token(?:[_-]?(?:value|val|id|hash))?",
        "webhook[_-]?url",
        "set-cookie",
        "password",
        "passwd",
        "pwd",
        "passphrase",
        "cookie",
        "signature",
        "sig",
        "secret",
        "token",
        "key",
    ]
)

# Authorization headers are handled by dedicated rules below so a kept
# `Bearer ` prefix is not re-matched as a generic assignment value.
_QUERY_SENSITIVE_KEY_PATTERN = f"authorization|{_SENSITIVE_KEY_NAMES}"

_PEM_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)

# scheme://user:password@host -> scheme://<placeholder>@host
_URL_USERINFO_RE = re.compile(
    r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^\s/@:]+):([^\s/@]+)@"
)

_QUERY_SENSITIVE_PARAM_RE = re.compile(
    rf"([?&#])({_QUERY_SENSITIVE_KEY_PATTERN})=([^&\s#]+)",
    re.IGNORECASE,
)

# Compatibility extension for the browser sidecar adapter: the legacy browser
# redactor masked the whole header line (scheme and any values on that line).
_AUTH_HEADER_LINE_RE = re.compile(
    rf"{_WB_START}(authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+",
    re.IGNORECASE,
)

_AUTH_DIGEST_RE = re.compile(
    rf"""{_WB_START}(authorization\s*[:=]\s*)Digest\s+[A-Za-z0-9_-]+=(?:"[^"]*"|'[^']*'|[^\s,;]+)(?:\s*,\s*[A-Za-z0-9_-]+=(?:"[^"]*"|'[^']*'|[^\s,;]+))*""",
    re.IGNORECASE,
)

_AUTH_SCHEME_CONSUME_RE = re.compile(
    rf"""{_WB_START}(authorization\s*[:=]\s*)(?:(?:Bearer|Basic|Token|Negotiate|ApiKey)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)""",
    re.IGNORECASE,
)

_AUTH_SCHEME_KEEP_RE = re.compile(
    rf"""{_WB_START}(authorization\s*[:=]\s*)((?:Bearer|Basic|Token|Negotiate|ApiKey)\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)""",
    re.IGNORECASE,
)

_AUTH_RAW_RE = re.compile(
    rf"""{_WB_START}(authorization\s*[:=]\s*)(?!(?:Bearer|Basic|Token|Negotiate|ApiKey|Digest){_WB_END})(?:"[^"]*"|'[^']*'|[^\s,;]+)""",
    re.IGNORECASE,
)

# Key/value assignments: quoted values may contain spaces; bare values stop at
# delimiters so query strings and JSON neighbors stay intact. `]` is deliberately
# allowed so re-running over a placeholder assignment is idempotent.
_ASSIGNMENT_RE = re.compile(
    _WB_START
    + r"("
    + _SENSITIVE_KEY_NAMES
    + r""")(["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;&"')\}]+)""",
    re.IGNORECASE,
)

# Standalone Bearer credential (keeps the "Bearer " prefix).
_BEARER_RE = re.compile(
    rf"{_WB_START}(Bearer\s+)[A-Za-z0-9._~+/=-]+",
    re.IGNORECASE,
)

# OpenAI / Anthropic / generic key-prefixed shapes (also covers old rk/pk/ak rules).
_KEY_TOKEN_RE = re.compile(
    rf"{_WB_START}(?:sk|rk|pk|ak)-(?:ant-|proj-)?[A-Za-z0-9_-]{{8,}}{_WB_END}"
)
# GitHub tokens (ghp_/gho_/ghu_/ghs_/ghr_)
_GITHUB_TOKEN_RE = re.compile(
    rf"{_WB_START}gh[pousr]_[A-Za-z0-9]{{8,}}{_WB_END}"
)
# AWS access keys
_AWS_ACCESS_KEY_RE = re.compile(
    rf"{_WB_START}(?:AKIA|ASIA)[0-9A-Z]{{16}}{_WB_END}"
)
# Google API keys
_GOOGLE_API_KEY_RE = re.compile(
    rf"{_WB_START}AIza[0-9A-Za-z_-]{{16,}}{_WB_END}"
)
# Slack tokens
_SLACK_TOKEN_RE = re.compile(
    rf"{_WB_START}xox[baprs]-[A-Za-z0-9-]{{8,}}{_WB_END}"
)
# Bare long hex (>=32 chars)
_BARE_HEX_RE = re.compile(rf"{_WB_START}[0-9a-fA-F]{{32,}}{_WB_END}")


def _replace_exact_secrets(
    text: str,
    secrets: Iterable[str] | None,
    placeholder: str,
) -> str:
    if not secrets:
        return text
    ordered = sorted(
        (secret for secret in secrets if isinstance(secret, str) and secret),
        key=len,
        reverse=True,
    )
    result = text
    for secret in ordered:
        if secret in result:
            result = result.replace(secret, placeholder)
    return result


def redact_secrets(
    text: str,
    placeholder: str = DEFAULT_PLACEHOLDER,
    key_placeholder: str | None = None,
    token_placeholder: str | None = None,
    extra_secrets: Iterable[str] | None = None,
    consume_authorization_scheme: bool = False,
    *,
    consume_header_lines: bool = False,
) -> str:
    """Redact credential-shaped strings and explicit secrets from ``text``.

    The first six parameters mirror the TypeScript canonical options:
    ``placeholder``, ``key_placeholder``, ``token_placeholder``,
    ``extra_secrets`` and ``consume_authorization_scheme``. Defaults preserve
    the historical memory placeholder ``[REDACTED_SECRET]``.
    """

    if not text:
        return text

    placeholder = DEFAULT_PLACEHOLDER if placeholder is None else placeholder
    key_placeholder = placeholder if key_placeholder is None else key_placeholder
    token_placeholder = (
        key_placeholder if token_placeholder is None else token_placeholder
    )

    result = _replace_exact_secrets(text, extra_secrets, placeholder)

    if consume_header_lines:
        result = _AUTH_HEADER_LINE_RE.sub(
            lambda match: f"{match.group(1)}= {placeholder}",
            result,
        )

    # 1) Whole PEM private-key blocks.
    result = _PEM_PRIVATE_KEY_RE.sub(lambda _match: placeholder, result)

    # 2) URL userinfo and sensitive URL query/fragment parameters.
    result = _URL_USERINFO_RE.sub(
        lambda match: f"{match.group(1)}{placeholder}@",
        result,
    )
    result = _QUERY_SENSITIVE_PARAM_RE.sub(
        lambda match: f"{match.group(1)}{match.group(2)}={placeholder}",
        result,
    )

    # 3) Authorization headers (Digest first, then scheme-prefixed or raw values).
    result = _AUTH_DIGEST_RE.sub(
        lambda match: f"{match.group(1)}{placeholder}",
        result,
    )
    if consume_authorization_scheme:
        result = _AUTH_SCHEME_CONSUME_RE.sub(
            lambda match: f"{match.group(1)}{placeholder}",
            result,
        )
    else:
        result = _AUTH_SCHEME_KEEP_RE.sub(
            lambda match: f"{match.group(1)}{match.group(2)}{placeholder}",
            result,
        )
        result = _AUTH_RAW_RE.sub(
            lambda match: f"{match.group(1)}{placeholder}",
            result,
        )

    # 4) Key/value assignments (including JSON keys, app_secret, auth_code, ...).
    result = _ASSIGNMENT_RE.sub(
        lambda match: f"{match.group(1)}{match.group(2)}{placeholder}",
        result,
    )

    # 5) Standalone Bearer credential.
    result = _BEARER_RE.sub(
        lambda match: f"{match.group(1)}{placeholder}",
        result,
    )

    # 6) Token-shaped fallbacks.
    result = _KEY_TOKEN_RE.sub(lambda _match: key_placeholder, result)
    result = _GOOGLE_API_KEY_RE.sub(lambda _match: key_placeholder, result)
    result = _GITHUB_TOKEN_RE.sub(lambda _match: token_placeholder, result)
    result = _AWS_ACCESS_KEY_RE.sub(lambda _match: token_placeholder, result)
    result = _SLACK_TOKEN_RE.sub(lambda _match: token_placeholder, result)

    # 7) Bare 32+ hex strings.
    result = _BARE_HEX_RE.sub(lambda _match: placeholder, result)

    return result