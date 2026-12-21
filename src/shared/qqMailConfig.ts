import type { MailerConfig } from './types'

/**
 * F11 phase 1: shared QQ Mail configuration validation contract.
 *
 * Native cron notifications (src/main/notifications/mailer.ts) and the Cats
 * sidecar `qq_mail` connector (sidecar/cats_host.py) have intentionally
 * different transports and storage formats. This module only centralizes
 * configuration validation/defaults/error vocabulary so both sides can be
 * fixture-tested against the same contract. It performs no I/O, logging or
 * network access, and never embeds credentials in error messages.
 */

export const NATIVE_QQ_MAIL_DEFAULT_PORT = 465
export const NATIVE_QQ_MAIL_DEFAULT_SECURE = true

export const CATS_QQ_MAIL_DEFAULT_SMTP_HOST = 'smtp.qq.com'
export const CATS_QQ_MAIL_DEFAULT_IMAP_HOST = 'imap.qq.com'
export const CATS_QQ_MAIL_DEFAULT_SMTP_PORT = 465
export const CATS_QQ_MAIL_DEFAULT_IMAP_PORT = 993
export const CATS_QQ_MAIL_EMAIL_MAX_LENGTH = 320
export const CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH = 400
export const CATS_QQ_MAIL_HOST_MAX_LENGTH = 255
export const CATS_QQ_MAIL_PORT_MIN = 1
export const CATS_QQ_MAIL_PORT_MAX = 65535

export type NativeQqMailConfigErrorCode =
  | 'missing_host'
  | 'missing_user'
  | 'missing_auth_code'
  | 'missing_recipient'

export type CatsQqMailConfigErrorCode =
  | 'config_not_object'
  | 'invalid_email'
  | 'missing_auth_code'
  | 'invalid_smtp_host'
  | 'invalid_imap_host'
  | 'invalid_smtp_port'
  | 'invalid_imap_port'

export type QqMailConfigErrorCode = NativeQqMailConfigErrorCode | CatsQqMailConfigErrorCode

export interface QqMailValidationError {
  field: string
  code: QqMailConfigErrorCode
  /** Never contains authCode/auth_code or other secret values. */
  message: string
}

export interface NativeQqMailConfigValidationResult {
  status: 'valid' | 'disabled' | 'invalid'
  ok: boolean
  /** Present only when status === 'disabled'. */
  disabledReason?: 'missing' | 'disabled'
  errors: QqMailValidationError[]
  /** Fresh copy of the original config when valid; never mutated. */
  normalized: MailerConfig | null
}

export interface CatsQqMailConnectorConfig {
  email: string
  auth_code: string
  smtp_host: string
  smtp_port: number
  imap_host: string
  imap_port: number
}

export interface CatsQqMailConfigValidationResult {
  status: 'valid' | 'invalid'
  ok: boolean
  errors: QqMailValidationError[]
  normalized: CatsQqMailConnectorConfig | null
}

/**
 * Native mailer config is consumed as-is from `<userData>/mailer.json`.
 *
 * To preserve existing `mailConfigured` acceptance boundaries exactly, this
 * validator keeps the legacy truthiness checks (`enabled/host/user/authCode/to`)
 * and does not add trimming, email syntax, hostname or port validation here.
 * Those stricter rules only apply to the Cats connector config below.
 */
export function validateNativeQqMailConfig(
  config: MailerConfig | null | undefined
): NativeQqMailConfigValidationResult {
  if (!config || typeof config !== 'object') {
    return {
      status: 'disabled',
      ok: false,
      disabledReason: 'missing',
      errors: [],
      normalized: null,
    }
  }
  if (!config.enabled) {
    return {
      status: 'disabled',
      ok: false,
      disabledReason: 'disabled',
      errors: [],
      normalized: null,
    }
  }

  const errors: QqMailValidationError[] = []
  if (!config.host) {
    errors.push({ field: 'host', code: 'missing_host', message: 'host is required' })
  }
  if (!config.user) {
    errors.push({ field: 'user', code: 'missing_user', message: 'user is required' })
  }
  if (!config.authCode) {
    errors.push({ field: 'authCode', code: 'missing_auth_code', message: 'auth_code is required' })
  }
  if (!config.to) {
    errors.push({ field: 'to', code: 'missing_recipient', message: 'to is required' })
  }

  if (errors.length > 0) {
    return { status: 'invalid', ok: false, errors, normalized: null }
  }
  return { status: 'valid', ok: true, errors: [], normalized: { ...config } }
}

/**
 * Python `str.isspace()` code points. Matching `_clean_str` in
 * sidecar/cats_host.py requires Python's strip set rather than JS `\s`
 * (which additionally strips U+FEFF and misses U+0085/U+001C..U+001F).
 */
const PY_WS_CHARS =
  '\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const PY_WS_EDGE_RE = new RegExp(`^[${PY_WS_CHARS}]+|[${PY_WS_CHARS}]+$`, 'g')
const EMAIL_RE = new RegExp(
  `^[^@${PY_WS_CHARS}]+@[^@${PY_WS_CHARS}.]+(\\.[^@${PY_WS_CHARS}.]+)+$`
)
const HOST_RE = /^[A-Za-z0-9._-]+$/

/** Strip using the same Unicode whitespace set as Python `str.strip()`. */
function pythonStrip(value: string): string {
  return value.replace(PY_WS_EDGE_RE, '')
}

/** Python `len(str)` counts Unicode code points, not UTF-16 code units. */
function codePointLength(value: string): number {
  return Array.from(value).length
}

/** Mirrors `_clean_str`: non-string/empty/over-limit all collapse to ''. */
function cleanStr(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  const text = pythonStrip(value)
  return text && codePointLength(text) <= limit ? text : ''
}

function normalizeCatsHost(value: unknown, fallback: string): string {
  return cleanStr(value, CATS_QQ_MAIL_HOST_MAX_LENGTH) || fallback
}

function normalizeCatsPort(raw: unknown): number | null {
  if (typeof raw === 'boolean') return null
  if (typeof raw === 'number') {
    return Number.isInteger(raw) ? raw : null
  }
  if (typeof raw === 'string') {
    const text = pythonStrip(raw)
    if (!/^[0-9]+$/.test(text)) return null
    const port = Number(text)
    return Number.isFinite(port) ? port : null
  }
  return null
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

/**
 * Mirrors the `qq_mail` branch of `_validate_connector_config` in
 * sidecar/cats_host.py: trim/length limits via `_clean_str`, email regex,
 * default hosts (smtp.qq.com / imap.qq.com), default ports (465 / 993),
 * 1..65535 integer ports, and first-error ordering/messages.
 */
export function validateCatsQqMailConnectorConfig(
  config: unknown
): CatsQqMailConfigValidationResult {
  const fail = (
    field: string,
    code: CatsQqMailConfigErrorCode,
    message: string
  ): CatsQqMailConfigValidationResult => ({
    status: 'invalid',
    ok: false,
    errors: [{ field, code, message }],
    normalized: null,
  })

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return fail('config', 'config_not_object', 'config must be an object')
  }
  const record = config as Record<string, unknown>

  const email = cleanStr(record.email, CATS_QQ_MAIL_EMAIL_MAX_LENGTH)
  const authCode = cleanStr(record.auth_code, CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH)
  if (!email || !EMAIL_RE.test(email)) {
    return fail('email', 'invalid_email', 'email must be a valid mailbox address')
  }
  if (!authCode) {
    return fail('auth_code', 'missing_auth_code', 'auth_code is required')
  }

  const smtpHost = normalizeCatsHost(record.smtp_host, CATS_QQ_MAIL_DEFAULT_SMTP_HOST)
  if (!HOST_RE.test(smtpHost)) {
    return fail('smtp_host', 'invalid_smtp_host', 'smtp_host must be a hostname')
  }
  const imapHost = normalizeCatsHost(record.imap_host, CATS_QQ_MAIL_DEFAULT_IMAP_HOST)
  if (!HOST_RE.test(imapHost)) {
    return fail('imap_host', 'invalid_imap_host', 'imap_host must be a hostname')
  }

  const rawSmtpPort = hasOwn(record, 'smtp_port')
    ? record.smtp_port
    : CATS_QQ_MAIL_DEFAULT_SMTP_PORT
  const smtpPort = normalizeCatsPort(rawSmtpPort)
  if (
    smtpPort === null ||
    smtpPort < CATS_QQ_MAIL_PORT_MIN ||
    smtpPort > CATS_QQ_MAIL_PORT_MAX
  ) {
    return fail(
      'smtp_port',
      'invalid_smtp_port',
      'smtp_port must be an integer between 1 and 65535'
    )
  }

  const rawImapPort = hasOwn(record, 'imap_port')
    ? record.imap_port
    : CATS_QQ_MAIL_DEFAULT_IMAP_PORT
  const imapPort = normalizeCatsPort(rawImapPort)
  if (
    imapPort === null ||
    imapPort < CATS_QQ_MAIL_PORT_MIN ||
    imapPort > CATS_QQ_MAIL_PORT_MAX
  ) {
    return fail(
      'imap_port',
      'invalid_imap_port',
      'imap_port must be an integer between 1 and 65535'
    )
  }

  return {
    status: 'valid',
    ok: true,
    errors: [],
    normalized: {
      email,
      auth_code: authCode,
      smtp_host: smtpHost,
      smtp_port: smtpPort,
      imap_host: imapHost,
      imap_port: imapPort,
    },
  }
}

/** Mirrors sidecar `_mask_secret` for tests/telemetry (never logs raw secrets). */
export function maskQqMailSecret(value: unknown): string {
  if (typeof value !== 'string' || !value) return ''
  const chars = Array.from(value)
  if (chars.length <= 8) return '***'
  return '***' + chars.slice(-4).join('')
}