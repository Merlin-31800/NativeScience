/**
 * Phase 1 / WP1: client-facing error redaction thin adapter.
 *
 * Canonical secret rules stay in `src/shared/secretRedaction.ts` (do not fork
 * them here). This module only fixes the client-facing placeholder semantics,
 * adds the server-side error-surface rules that canonical does not cover
 * (JWT / email / underscore-prefixed env assignments / filesystem paths), and
 * provides the person-facing detail formatter (<= 512 chars, trailing
 * whitespace/period cleanup).
 *
 * Wave 2 wires this at `serializeHostError`, RemoteBridge error responses, IPC
 * rejects, and sidecar/runner error surfaces. Rendering-side redaction remains
 * as a defense-in-depth fallback.
 */

import { redactSecrets as redactCanonicalSecrets } from './secretRedaction'

export const CLIENT_ERROR_PLACEHOLDER = '[REDACTED]'
export const CLIENT_ERROR_KEY_PLACEHOLDER = '[REDACTED_KEY]'
export const CLIENT_ERROR_TOKEN_PLACEHOLDER = '[REDACTED_TOKEN]'
export const REDACTED_PATH_PLACEHOLDER = '[redacted:path]'
export const PERSON_DETAIL_MAX_LENGTH = 512

export interface ClientErrorRedactionOptions {
  /** Runtime tokens (e.g. agentRunToken/toolRpcToken) that must be replaced literally. */
  readonly extraSecrets?: readonly string[]
}

const EXTRA_SECRET_PLACEHOLDER = CLIENT_ERROR_PLACEHOLDER

const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g

// Catches underscore-prefixed env names that canonical's word-boundary rules
// intentionally skip (e.g. OPENAI_API_KEY=..., DATABASE_PASSWORD=..., my_token=...).
const ENV_ASSIGNMENT_RE =
  /\b([A-Za-z][A-Za-z0-9_]*_(?:API_?KEY|ACCESS_?KEY|SECRET_?KEY|PRIVATE_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?|AUTH(?:_?TOKEN)?))(\s*=\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi

// Quoted Windows paths may contain spaces; handle them before the token-shaped rule.
const QUOTED_WINDOWS_PATH_RE = /(["'`])([A-Za-z]:[\\/][^"'`\r\n]*?)\1/g
const UNC_PATH_RE = /\\\\[A-Za-z0-9._$-]+\\[^\s"'`<>|?*,;:\r\n]+/g
const WINDOWS_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'`<>|?*,;:\r\n]+/g
const POSIX_PATH_RE =
  /(?<![A-Za-z0-9_.:-])\/(?:Users|home|tmp|var|etc|opt|private|root|mnt|Volumes|workspace|workspaces|srv|run|usr|bin|sbin|Library|Applications|data)(?:\/[^\s"'`<>|?*,;:\r\n]+)+/g

function rawDetail(input: unknown): string {
  if (typeof input === 'string') return input
  if (input instanceof Error) return input.message || input.name || 'Error'
  if (input === null || input === undefined) return ''
  if (typeof input === 'object') {
    try {
      return JSON.stringify(input)
    } catch {
      return String(input)
    }
  }
  return String(input)
}

/**
 * Apply canonical secret redaction plus the client-error-only supplemental
 * rules. Does not truncate and is idempotent.
 */
export function redactClientError(
  input: unknown,
  options: ClientErrorRedactionOptions = {}
): string {
  let result = rawDetail(input)

  result = redactCanonicalSecrets(result, {
    placeholder: CLIENT_ERROR_PLACEHOLDER,
    keyPlaceholder: CLIENT_ERROR_KEY_PLACEHOLDER,
    tokenPlaceholder: CLIENT_ERROR_TOKEN_PLACEHOLDER,
    extraSecrets: options.extraSecrets ? [...options.extraSecrets] : undefined,
    consumeAuthorizationScheme: true,
  })

  result = result.replace(
    ENV_ASSIGNMENT_RE,
    (_match, key: string, separator: string) =>
      `${key}${separator}${EXTRA_SECRET_PLACEHOLDER}`
  )
  result = result.replace(JWT_RE, () => EXTRA_SECRET_PLACEHOLDER)
  result = result.replace(EMAIL_RE, () => EXTRA_SECRET_PLACEHOLDER)
  result = redactClientPaths(result)

  return result
}

/** Alias for call sites that make the text-only nature explicit. */
export function redactClientErrorText(
  text: string,
  options: ClientErrorRedactionOptions = {}
): string {
  return redactClientError(text, options)
}

/** Replace absolute filesystem paths (Windows drive / UNC / POSIX) with `[redacted:path]`. */
export function redactClientPaths(text: string): string {
  if (!text) return text
  let result = text
  result = result.replace(
    QUOTED_WINDOWS_PATH_RE,
    (_match, quote: string) => `${quote}${REDACTED_PATH_PLACEHOLDER}${quote}`
  )
  result = result.replace(UNC_PATH_RE, () => REDACTED_PATH_PLACEHOLDER)
  result = result.replace(WINDOWS_PATH_RE, () => REDACTED_PATH_PLACEHOLDER)
  result = result.replace(POSIX_PATH_RE, () => REDACTED_PATH_PLACEHOLDER)
  return result
}

export interface PersonDetailOptions extends ClientErrorRedactionOptions {
  /** Clamped to 1..512; defaults to 512. */
  readonly maxLength?: number
}

/**
 * Format a person-facing error detail: redact first, then truncate to at most
 * 512 characters (never expanding the cap), and strip trailing whitespace and
 * sentence periods. Idempotent.
 */
export function formatPersonDetail(
  input: unknown,
  options: number | PersonDetailOptions = {}
): string {
  const normalized =
    typeof options === 'number'
      ? { maxLength: options }
      : options && typeof options === 'object'
        ? options
        : {}

  const requested = normalized.maxLength
  const numeric = typeof requested === 'number' && Number.isFinite(requested) ? Math.floor(requested) : PERSON_DETAIL_MAX_LENGTH
  const maxLength = Math.max(1, Math.min(PERSON_DETAIL_MAX_LENGTH, numeric))

  let detail = redactClientError(input, { extraSecrets: normalized.extraSecrets })
  if (detail.length > maxLength) {
    detail = detail.slice(0, maxLength)
    const lastCode = detail.charCodeAt(detail.length - 1)
    // Do not leave a dangling high surrogate when truncating emoji/CJK extension text.
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      detail = detail.slice(0, -1)
    }
  }
  return detail.replace(/[\s.。]+$/u, '')
}