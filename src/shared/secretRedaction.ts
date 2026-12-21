/**
 * Canonical secret redaction shared by main, renderer and cross-language fixture tests.
 *
 * Pure TypeScript: no Node / Electron / React imports, safe to import from any layer.
 * Display surfaces inject their own placeholders through options instead of forking the
 * pattern set. Default placeholder matches the historical memory redactor
 * (`[REDACTED_SECRET]`) so default calls keep the old semantics.
 */

export const DEFAULT_SECRET_PLACEHOLDER = '[REDACTED_SECRET]'

export interface SecretRedactionOptions {
  /** Generic credential placeholder (PEM, URL userinfo, Bearer/Authorization, assignments, bare hex, extraSecrets). */
  placeholder?: string
  /** Placeholder for API-key-shaped tokens (`sk-`/`rk-`/`pk-`/`ak-`, `AIza...`). Defaults to placeholder. */
  keyPlaceholder?: string
  /** Placeholder for provider tokens (`ghp_...`, `AKIA...`, `xox...`). Defaults to keyPlaceholder. */
  tokenPlaceholder?: string
  /** Exact runtime secrets to replace before pattern matching (longest first). */
  extraSecrets?: string[]
  /** When true, `Authorization: Bearer ...` becomes `Authorization: <placeholder>` (failure banners). */
  consumeAuthorizationScheme?: boolean
}

const SENSITIVE_KEY_NAMES = [
  'x[_-]?cats[_-]?csrf',
  'x[_-]?csrf[_-]?token',
  'x[_-]?api[_-]?key',
  'api[_-]?key(?:[_-]?(?:value|val|id|header|hash))?',
  'access[_-]?key',
  'access[_-]?token(?:[_-]?(?:value|val|id|hash))?',
  'refresh[_-]?token(?:[_-]?(?:value|val|id|hash))?',
  'auth[_-]?token(?:[_-]?(?:value|val|id|hash))?',
  'auth[_-]?code',
  'client[_-]?secret(?:[_-]?(?:key|value|val|id|hash))?',
  'app[_-]?secret(?:[_-]?(?:key|value|val|id|hash))?',
  '(?:secret|private|signing|encryption)[_-]?key(?:[_-]?(?:pem|value|val|id|header|hash))?',
  'verification[_-]?token(?:[_-]?(?:value|val|id|hash))?',
  'id[_-]?token(?:[_-]?(?:value|val|id|hash))?',
  'webhook[_-]?url',
  'set-cookie',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'cookie',
  'signature',
  'sig',
  'secret',
  'token',
  'key',
].join('|')

// Authorization headers are handled by dedicated rules below so a kept `Bearer `
// prefix is not re-matched as a generic assignment value.
const QUERY_SENSITIVE_KEY_PATTERN = `authorization|${SENSITIVE_KEY_NAMES}`

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g

// scheme://user:password@host -> scheme://<placeholder>@host
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/g

const QUERY_SENSITIVE_PARAM_RE = new RegExp(
  `([?&#])(${QUERY_SENSITIVE_KEY_PATTERN})=([^&\\s#]+)`,
  'gi'
)

const AUTH_DIGEST_RE =
  /\b(authorization\s*[:=]\s*)Digest\s+[A-Za-z0-9_-]+=(?:"[^"]*"|'[^']*'|[^\s,;]+)(?:\s*,\s*[A-Za-z0-9_-]+=(?:"[^"]*"|'[^']*'|[^\s,;]+))*/gi

const AUTH_SCHEME_CONSUME_RE =
  /\b(authorization\s*[:=]\s*)(?:(?:Bearer|Basic|Token|Negotiate|ApiKey)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi

const AUTH_SCHEME_KEEP_RE =
  /\b(authorization\s*[:=]\s*)((?:Bearer|Basic|Token|Negotiate|ApiKey)\s+)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi

const AUTH_RAW_RE =
  /\b(authorization\s*[:=]\s*)(?!(?:Bearer|Basic|Token|Negotiate|ApiKey|Digest)\b)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi

// Key/value assignments: quoted values may contain spaces; bare values stop at
// delimiters so query strings and JSON neighbors stay intact. `]` is deliberately
// allowed so re-running over a placeholder assignment is idempotent.
const ASSIGNMENT_RE = new RegExp(
  `\\b(${SENSITIVE_KEY_NAMES})(["']?\\s*[:=]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'[^']*'|[^\\s,;&"')\\}]+)`,
  'gi'
)

// Standalone Bearer credential (keeps the "Bearer " prefix).
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi

// OpenAI / Anthropic / generic key-prefixed shapes (also covers the old rk/pk/ak rules).
const KEY_TOKEN_RE = /\b(?:sk|rk|pk|ak)-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b/g
// GitHub tokens (ghp_/gho_/ghu_/ghs_/ghr_)
const GITHUB_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g
// AWS access keys
const AWS_ACCESS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g
// Google API keys
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}\b/g
// Slack tokens
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g
// Bare long hex (>=32 chars)
const BARE_HEX_RE = /\b[0-9a-fA-F]{32,}\b/g

function replaceExactSecrets(
  text: string,
  secrets: string[] | undefined,
  placeholder: string
): string {
  if (!secrets || secrets.length === 0) return text
  const ordered = secrets
    .filter((secret): secret is string => typeof secret === 'string' && secret.length > 0)
    .sort((a, b) => b.length - a.length)
  let result = text
  for (const secret of ordered) {
    if (result.includes(secret)) {
      result = result.split(secret).join(placeholder)
    }
  }
  return result
}

export function redactSecrets(text: string, options: SecretRedactionOptions = {}): string {
  if (!text) return text

  const placeholder = options.placeholder ?? DEFAULT_SECRET_PLACEHOLDER
  const keyPlaceholder = options.keyPlaceholder ?? placeholder
  const tokenPlaceholder = options.tokenPlaceholder ?? keyPlaceholder
  const consumeAuthorizationScheme = options.consumeAuthorizationScheme ?? false

  let result = replaceExactSecrets(text, options.extraSecrets, placeholder)

  // 1) Whole PEM private-key blocks.
  result = result.replace(PEM_PRIVATE_KEY_RE, () => placeholder)

  // 2) URL userinfo and sensitive URL query/fragment parameters.
  result = result.replace(URL_USERINFO_RE, (_match, scheme: string) => `${scheme}${placeholder}@`)
  result = result.replace(
    QUERY_SENSITIVE_PARAM_RE,
    (_match, prefix: string, key: string) => `${prefix}${key}=${placeholder}`
  )

  // 3) Authorization headers (Digest first, then scheme-prefixed or raw values).
  result = result.replace(AUTH_DIGEST_RE, (_match, prefix: string) => `${prefix}${placeholder}`)
  if (consumeAuthorizationScheme) {
    result = result.replace(AUTH_SCHEME_CONSUME_RE, (_match, prefix: string) => `${prefix}${placeholder}`)
  } else {
    result = result.replace(
      AUTH_SCHEME_KEEP_RE,
      (_match, prefix: string, scheme: string) => `${prefix}${scheme}${placeholder}`
    )
    result = result.replace(AUTH_RAW_RE, (_match, prefix: string) => `${prefix}${placeholder}`)
  }

  // 4) Key/value assignments (including JSON keys, app_secret, auth_code, password, ...).
  result = result.replace(
    ASSIGNMENT_RE,
    (_match, key: string, separator: string) => `${key}${separator}${placeholder}`
  )

  // 5) Standalone Bearer credential.
  result = result.replace(BEARER_RE, (_match, prefix: string) => `${prefix}${placeholder}`)

  // 6) Token-shaped fallbacks.
  result = result.replace(KEY_TOKEN_RE, () => keyPlaceholder)
  result = result.replace(GOOGLE_API_KEY_RE, () => keyPlaceholder)
  result = result.replace(GITHUB_TOKEN_RE, () => tokenPlaceholder)
  result = result.replace(AWS_ACCESS_KEY_RE, () => tokenPlaceholder)
  result = result.replace(SLACK_TOKEN_RE, () => tokenPlaceholder)

  // 7) Bare 32+ hex strings.
  result = result.replace(BARE_HEX_RE, () => placeholder)

  return result
}

export default redactSecrets