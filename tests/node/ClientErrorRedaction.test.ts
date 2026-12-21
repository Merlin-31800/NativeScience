import { describe, expect, it } from 'vitest'
import {
  CLIENT_ERROR_KEY_PLACEHOLDER,
  CLIENT_ERROR_TOKEN_PLACEHOLDER,
  PERSON_DETAIL_MAX_LENGTH,
  REDACTED_PATH_PLACEHOLDER,
  formatPersonDetail,
  redactClientError,
  redactClientErrorText,
  redactClientPaths,
} from '../../src/shared/clientErrorRedaction'

describe('ClientErrorRedaction: canonical + supplemental secret rules', () => {
  it('redacts Authorization, key tokens, URL userinfo, assignments, bare hex, and extra runtime secrets', () => {
    const authorization = redactClientError('request failed: Authorization: Bearer abcdef123456')
    expect(authorization).not.toContain('abcdef123456')
    expect(authorization).toContain('[REDACTED]')

    const key = redactClientError('provider error sk-ant-1234567890abcdef')
    expect(key).not.toContain('sk-ant-1234567890abcdef')
    expect(key).toContain(CLIENT_ERROR_KEY_PLACEHOLDER)

    const token = redactClientError('git push failed ghp_abcdefgh12345678')
    expect(token).not.toContain('ghp_abcdefgh12345678')
    expect(token).toContain(CLIENT_ERROR_TOKEN_PLACEHOLDER)

    const userinfo = redactClientError('fetch https://alice:s3cr3t@example.com/repo failed')
    expect(userinfo).not.toContain('alice')
    expect(userinfo).not.toContain('s3cr3t')
    expect(userinfo).toContain('https://[REDACTED]@example.com/repo')

    const assignment = redactClientError('password=hunter2 token=abc123 api_key=plainvalue')
    expect(assignment).not.toContain('hunter2')
    expect(assignment).not.toContain('abc123')
    expect(assignment).not.toContain('plainvalue')

    const pem = redactClientError(
      'bad key -----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END PRIVATE KEY-----'
    )
    expect(pem).not.toContain('MIIEowIBAAKCAQEAtest')

    const hex = redactClientError('trace 0123456789abcdef0123456789abcdef end')
    expect(hex).not.toContain('0123456789abcdef0123456789abcdef')
    expect(hex).toContain('[REDACTED]')

    const runtimeSecret = 'runtime-token-abc'
    expect(redactClientError('failure runtime-token-abc', { extraSecrets: [runtimeSecret] })).toBe(
      'failure [REDACTED]'
    )
  })

  it('redacts JWTs, emails, and underscore-prefixed env assignments', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuv'
    const jwtOut = redactClientError(`bearer-like ${jwt} rejected`)
    expect(jwtOut).not.toContain(jwt)
    expect(jwtOut).toBe('bearer-like [REDACTED] rejected')

    const emailOut = redactClientError('failed for alice.smith+ops@example.co.uk')
    expect(emailOut).not.toContain('alice.smith')
    expect(emailOut).not.toContain('example.co.uk')
    expect(emailOut).toBe('failed for [REDACTED]')

    const envOut = redactClientError(
      'env OPENAI_API_KEY=supersecret DATABASE_PASSWORD=hunter2 my_secret_key=abc123'
    )
    expect(envOut).not.toContain('supersecret')
    expect(envOut).not.toContain('hunter2')
    expect(envOut).not.toContain('abc123')
    expect(envOut).toBe(
      'env OPENAI_API_KEY=[REDACTED] DATABASE_PASSWORD=[REDACTED] my_secret_key=[REDACTED]'
    )

    // Ordinary words ending in "key" are not env assignments.
    expect(redactClientError('monkey=banana')).toBe('monkey=banana')
  })

  it('redacts Windows, UNC, quoted, JSON-escaped, and POSIX paths', () => {
    const win = redactClientError('open C:\\Users\\Alice\\secret.txt failed')
    expect(win).toBe('open [redacted:path] failed')
    expect(win).not.toContain('Alice')

    const quoted = redactClientError('open "C:\\Users\\Alice Smith\\My File.txt" failed')
    expect(quoted).toBe('open "[redacted:path]" failed')
    expect(quoted).not.toContain('Alice')

    const jsonEscaped = redactClientError('{"path":"C:\\\\Users\\\\Alice\\\\secret.txt"}')
    expect(jsonEscaped).toBe('{"path":"[redacted:path]"}')
    expect(jsonEscaped).not.toContain('Alice')

    const unc = redactClientError('\\\\fileserver\\share\\alice\\secret.txt')
    expect(unc).toBe(REDACTED_PATH_PLACEHOLDER)

    const posix = redactClientError('cannot read /home/alice/projects/app/.env')
    expect(posix).toBe('cannot read [redacted:path]')
    expect(posix).not.toContain('alice')

    // A normal URL route is not mistaken for a filesystem path.
    expect(redactClientError('request to https://example.com/api/v1 failed')).toBe(
      'request to https://example.com/api/v1 failed'
    )
  })

  it('supports Error/object/primitive inputs and does not truncate before formatting', () => {
    expect(redactClientError(new Error('boom at C:\\Users\\Alice\\app'))).toBe('boom at [redacted:path]')
    expect(redactClientError({ message: 'token=abc123' })).toBe('{"message":"token=[REDACTED]"}')
    expect(redactClientError(42)).toBe('42')
    expect(redactClientError(null)).toBe('')
    expect(redactClientError(undefined)).toBe('')

    const long = 'z'.repeat(700)
    expect(redactClientError(long)).toBe(long)
    expect(redactClientErrorText(long)).toBe(long)
  })
})

describe('ClientErrorRedaction: idempotence', () => {
  it('is idempotent for mixed secrets, paths, JWTs, emails, and env values', () => {
    const raw = [
      'Authorization: Bearer authsecret123',
      'OPENAI_API_KEY=sk-proj-1234567890abcdef',
      'contact alice@example.com',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuv',
      'path C:\\Users\\Alice\\secret.txt',
      'trace 0123456789abcdef0123456789abcdef',
      'runtime-token-abc',
    ].join(' | ')
    const options = { extraSecrets: ['runtime-token-abc'] }

    const once = redactClientError(raw, options)
    const twice = redactClientError(once, options)
    expect(twice).toBe(once)
    for (const secret of [
      'authsecret123',
      '1234567890abcdef',
      'alice@example.com',
      'eyJhbGciOiJIUzI1NiJ9',
      'C:\\Users\\Alice',
      '0123456789abcdef0123456789abcdef',
      'runtime-token-abc',
    ]) {
      expect(once, secret).not.toContain(secret)
    }
    expect(once).toContain(REDACTED_PATH_PLACEHOLDER)
    expect(once).toContain('[REDACTED]')
  })

  it('path redaction alone is idempotent', () => {
    const raw = 'C:\\Users\\Alice\\a.txt and /home/alice/b.txt and \\\\srv\\share\\c.txt'
    const once = redactClientPaths(raw)
    expect(redactClientPaths(once)).toBe(once)
    expect(once).toBe('[redacted:path] and [redacted:path] and [redacted:path]')
  })
})

describe('ClientErrorRedaction: formatPersonDetail', () => {
  it('truncates to <= 512 chars and strips trailing whitespace/periods', () => {
    expect(PERSON_DETAIL_MAX_LENGTH).toBe(512)

    const long = 'z'.repeat(600)
    const formatted = formatPersonDetail(long)
    expect(formatted.length).toBe(512)
    expect(formatted).toBe('z'.repeat(512))

    expect(formatPersonDetail('x'.repeat(510) + ' .')).toBe('x'.repeat(510))
    expect(formatPersonDetail('problem happened.   ')).toBe('problem happened')
    expect(formatPersonDetail('出错了。  ')).toBe('出错了')
    expect(formatPersonDetail('   ')).toBe('')

    expect(formatPersonDetail('abcdefghijklmnop', 10).length).toBeLessThanOrEqual(10)
    expect(formatPersonDetail('abcdefghijklmnop', 10)).toBe('abcdefghij')
    expect(formatPersonDetail(long, 9999).length).toBe(512)
    expect(formatPersonDetail(long, 0).length).toBe(1)
  })

  it('redacts before truncation, handles Error input, and avoids broken surrogate pairs', () => {
    const longSecret = formatPersonDetail('x'.repeat(500) + ' sk-ant-1234567890abcdef')
    expect(longSecret.length).toBeLessThanOrEqual(512)
    expect(longSecret).not.toContain('sk-ant-1234567890abcdef')
    expect(longSecret).not.toContain('1234567890abcdef')

    expect(formatPersonDetail(new Error('bad at C:\\Users\\Alice\\app'))).toBe(
      'bad at [redacted:path]'
    )
    expect(formatPersonDetail({ code: 'E_FAIL', token: 'abc123' }, 200)).toBe(
      '{"code":"E_FAIL","token":[REDACTED]}'
    )

    const emojiBoundary = formatPersonDetail('q'.repeat(511) + '😀')
    expect(emojiBoundary.length).toBeLessThanOrEqual(512)
    const lastCode = emojiBoundary.charCodeAt(emojiBoundary.length - 1)
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
    expect(emojiBoundary).toBe('q'.repeat(511))
  })

  it('is idempotent on formatted person detail', () => {
    const raw = `failed ${'x'.repeat(520)} Authorization: Bearer abcdef123456 at C:\\Users\\Alice\\a.txt`
    const once = formatPersonDetail(raw)
    expect(once.length).toBeLessThanOrEqual(512)
    expect(formatPersonDetail(once)).toBe(once)
    expect(formatPersonDetail(formatPersonDetail(once))).toBe(once)
  })
})