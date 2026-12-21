import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import { fileURLToPath } from 'url'
import {
  CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH,
  CATS_QQ_MAIL_DEFAULT_IMAP_HOST,
  CATS_QQ_MAIL_DEFAULT_IMAP_PORT,
  CATS_QQ_MAIL_DEFAULT_SMTP_HOST,
  CATS_QQ_MAIL_DEFAULT_SMTP_PORT,
  CATS_QQ_MAIL_EMAIL_MAX_LENGTH,
  CATS_QQ_MAIL_HOST_MAX_LENGTH,
  maskQqMailSecret,
  validateCatsQqMailConnectorConfig,
  validateNativeQqMailConfig,
} from '../../src/shared/qqMailConfig'
import type { MailerConfig } from '../../src/shared/types'

interface ExpectedValidation {
  status: string
  ok: boolean
  disabledReason?: string
  errors: Array<{ field: string; code: string; message: string }>
  normalized: unknown
}

interface Fixture {
  version: number
  nativeCases: Array<{ id: string; config: unknown; expected: ExpectedValidation }>
  catsCases: Array<{ id: string; config: unknown; expected: ExpectedValidation }>
  redactionCases: Array<{ secret: unknown; expectedMasked: string }>
  knownDivergences: Array<{
    id: string
    kind: string
    config: unknown
    tsExpected: ExpectedValidation
    pythonExpected: { status: string; normalized: unknown; error: string | null }
  }>
}

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/qqMailConfigCases.json', import.meta.url))
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as Fixture

function expectNativeResult(actual: ReturnType<typeof validateNativeQqMailConfig>, expected: ExpectedValidation) {
  expect(actual.status).toBe(expected.status)
  expect(actual.ok).toBe(expected.ok)
  expect(actual.errors).toEqual(expected.errors ?? [])
  if (expected.disabledReason !== undefined) {
    expect(actual.disabledReason).toBe(expected.disabledReason)
  } else {
    expect(actual.disabledReason).toBeUndefined()
  }
  expect(actual.normalized).toEqual(expected.normalized ?? null)
}

function expectCatsResult(actual: ReturnType<typeof validateCatsQqMailConnectorConfig>, expected: ExpectedValidation) {
  expect(actual.status).toBe(expected.status)
  expect(actual.ok).toBe(expected.ok)
  expect(actual.errors).toEqual(expected.errors ?? [])
  expect(actual.normalized).toEqual(expected.normalized ?? null)
}

describe('F11 QQ Mail shared validation contract — fixtures', () => {
  it('fixture set is well-formed and covers the required matrix', () => {
    expect(fixture.version).toBe(1)
    expect(fixture.nativeCases.length).toBeGreaterThanOrEqual(10)
    expect(fixture.catsCases.length).toBeGreaterThanOrEqual(20)
    expect(fixture.nativeCases.length + fixture.catsCases.length).toBeGreaterThanOrEqual(20)
    expect(fixture.redactionCases.length).toBeGreaterThanOrEqual(3)
    expect(fixture.knownDivergences.length).toBeGreaterThanOrEqual(1)

    const ids = [
      ...fixture.nativeCases.map((c) => c.id),
      ...fixture.catsCases.map((c) => c.id),
      ...fixture.knownDivergences.map((c) => c.id),
    ]
    expect(new Set(ids).size).toBe(ids.length)
  })

  it.each(fixture.nativeCases)('native $id matches legacy mailConfigured truthiness boundary', (testCase) => {
    const result = validateNativeQqMailConfig(testCase.config as MailerConfig | null)
    expectNativeResult(result, testCase.expected)
  })

  it.each(fixture.catsCases)('cats $id matches qq_mail connector validation', (testCase) => {
    const result = validateCatsQqMailConnectorConfig(testCase.config)
    expectCatsResult(result, testCase.expected)

    const rawSecret =
      testCase.config && typeof testCase.config === 'object' && !Array.isArray(testCase.config)
        ? (testCase.config as Record<string, unknown>).auth_code
        : undefined
    if (typeof rawSecret === 'string' && rawSecret.length >= 4 && result.status === 'invalid') {
      expect(JSON.stringify(result)).not.toContain(rawSecret)
    }
  })

  it.each(fixture.redactionCases)(
    'maskQqMailSecret($secret) mirrors sidecar _mask_secret',
    (testCase) => {
      expect(maskQqMailSecret(testCase.secret)).toBe(testCase.expectedMasked)
    }
  )

  it('documents known divergences with language-specific expectations (no silent drift)', () => {
    for (const divergence of fixture.knownDivergences) {
      expect(divergence.kind).toBe('cats')
      const result = validateCatsQqMailConnectorConfig(divergence.config)
      expectCatsResult(result, divergence.tsExpected)
    }
  })

  it('locks Python whitespace-strip and max-length rules in TS', () => {
    // U+0085 is Python whitespace but not JS String.trim() whitespace.
    const nbspTrimmed = validateCatsQqMailConnectorConfig({
      email: '\u0085user@qq.com\u0085',
      auth_code: 'authcode1234',
    })
    expect(nbspTrimmed.status).toBe('valid')
    expect(nbspTrimmed.normalized?.email).toBe('user@qq.com')

    // _clean_str: over-limit strings collapse to '' (missing/length rule).
    const emailAtLimit = 'a'.repeat(CATS_QQ_MAIL_EMAIL_MAX_LENGTH - '@qq.com'.length) + '@qq.com'
    expect(emailAtLimit.length).toBe(CATS_QQ_MAIL_EMAIL_MAX_LENGTH)
    expect(
      validateCatsQqMailConnectorConfig({ email: emailAtLimit, auth_code: 'authcode1234' }).status
    ).toBe('valid')
    const emailOverLimit = 'a' + emailAtLimit
    const overEmail = validateCatsQqMailConnectorConfig({
      email: emailOverLimit,
      auth_code: 'authcode1234',
    })
    expect(overEmail.status).toBe('invalid')
    expect(overEmail.errors[0].code).toBe('invalid_email')

    const authAtLimit = validateCatsQqMailConnectorConfig({
      email: 'user@qq.com',
      auth_code: 'a'.repeat(CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH),
    })
    expect(authAtLimit.status).toBe('valid')
    const authOverLimit = validateCatsQqMailConnectorConfig({
      email: 'user@qq.com',
      auth_code: 'a'.repeat(CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH + 1),
    })
    expect(authOverLimit.status).toBe('invalid')
    expect(authOverLimit.errors[0].code).toBe('missing_auth_code')

    // Python len() counts code points; TS must count code points too (emoji = 1 each).
    const emojiAuthAtLimit = validateCatsQqMailConnectorConfig({
      email: 'user@qq.com',
      auth_code: '😀'.repeat(CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH),
    })
    expect(emojiAuthAtLimit.status).toBe('valid')
    expect(emojiAuthAtLimit.normalized?.auth_code).toBe('😀'.repeat(CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH))
    const emojiAuthOverLimit = validateCatsQqMailConnectorConfig({
      email: 'user@qq.com',
      auth_code: '😀'.repeat(CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH + 1),
    })
    expect(emojiAuthOverLimit.status).toBe('invalid')
    expect(emojiAuthOverLimit.errors[0].code).toBe('missing_auth_code')

    // Host over-limit cleanStr collapses to '', then Python falls back to default host.
    const hostOverLimit = validateCatsQqMailConnectorConfig({
      email: 'user@qq.com',
      auth_code: 'authcode1234',
      smtp_host: 'a'.repeat(CATS_QQ_MAIL_HOST_MAX_LENGTH + 1),
    })
    expect(hostOverLimit.status).toBe('valid')
    expect(hostOverLimit.normalized?.smtp_host).toBe(CATS_QQ_MAIL_DEFAULT_SMTP_HOST)
  })

  it('exports the sidecar defaults/limits as canonical constants', () => {
    expect(CATS_QQ_MAIL_DEFAULT_SMTP_HOST).toBe('smtp.qq.com')
    expect(CATS_QQ_MAIL_DEFAULT_IMAP_HOST).toBe('imap.qq.com')
    expect(CATS_QQ_MAIL_DEFAULT_SMTP_PORT).toBe(465)
    expect(CATS_QQ_MAIL_DEFAULT_IMAP_PORT).toBe(993)
    expect(CATS_QQ_MAIL_EMAIL_MAX_LENGTH).toBe(320)
    expect(CATS_QQ_MAIL_AUTH_CODE_MAX_LENGTH).toBe(400)
    expect(CATS_QQ_MAIL_HOST_MAX_LENGTH).toBe(255)
  })
})