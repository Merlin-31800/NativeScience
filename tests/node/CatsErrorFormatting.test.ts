import { describe, it, expect } from 'vitest'
import { CatsApiError } from '../../src/renderer/src/services/catsApi'
import { formatCatsError } from '../../src/renderer/src/components/cats/errors'
import type { CatsTextFn } from '../../src/renderer/src/i18n/cats'

interface TranslationCall {
  key: string
  vars?: Record<string, string | number>
}

function makeTranslator(): { t: CatsTextFn; calls: TranslationCall[] } {
  const calls: TranslationCall[] = []
  const t = ((key: string, vars?: Record<string, string | number>) => {
    calls.push({ key, vars })
    let text = `tr:${key}`
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.split(`{${k}}`).join(String(v))
      }
    }
    return text
  }) as unknown as CatsTextFn
  return { t, calls }
}

const SECRET_FRAGMENTS = [
  'hunter2',
  'supersecret',
  'authsecret',
  'baresecret',
  'sk-1234567890abcdef',
  'ghp_1234567890abcdef',
  'xoxb-1234567890-abcdefghijklmnop',
  'token=abc123secret',
]

function expectNoSecrets(text: string, extra: string[] = []): void {
  for (const secret of [...SECRET_FRAGMENTS, ...extra]) {
    expect(text).not.toContain(secret)
  }
}

describe('Cats shared error formatting (formatCatsError)', () => {
  it('uses the 401 translation key and redacts the error detail', () => {
    const { t, calls } = makeTranslator()
    const out = formatCatsError(
      new CatsApiError(401, 'unauthorized', 'Bearer sk-1234567890abcdef'),
      t
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].key).toBe('Cats session expired. Please refresh.')
    expect(out).toContain('tr:Cats session expired. Please refresh.')
    expectNoSecrets(out)
  })

  it('recognizes duck-typed 503 errors and passes already-redacted detail to the translator', () => {
    const { t, calls } = makeTranslator()
    const out = formatCatsError(
      {
        status: 503,
        code: 'cats_sidecar_unavailable',
        message: 'upstream failed https://user:hunter2@host api_key=supersecret ghp_1234567890abcdef',
      },
      t
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].key).toBe('Cats service unavailable (HTTP 503). {detail}')
    expect(calls[0].vars?.detail).toContain('[REDACTED]')
    expectNoSecrets(String(calls[0].vars?.detail))
    expect(out).toContain('tr:Cats service unavailable (HTTP 503).')
    expectNoSecrets(out)
  })

  it('uses the unified 409 configuration-conflict text and redacts detail', () => {
    const { t, calls } = makeTranslator()
    const out = formatCatsError(
      new CatsApiError(409, 'configuration_conflict', 'Conflict: Authorization: Bearer authsecret'),
      t
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].key).toBe('Configuration conflict (409). {detail}')
    expectNoSecrets(String(calls[0].vars?.detail))
    expect(out).toContain('tr:Configuration conflict (409).')
    expectNoSecrets(out)
  })

  it('formats other CatsApiError statuses with code/status and redacts message', () => {
    const { t, calls } = makeTranslator()
    const out = formatCatsError(
      new CatsApiError(500, 'internal_error', 'failed Bearer baresecret token=abc123secret'),
      t
    )
    expect(calls).toHaveLength(0)
    expect(out).toContain('internal_error:')
    expect(out).toContain('(HTTP 500)')
    expect(out).toContain('[REDACTED]')
    expectNoSecrets(out)
  })

  it('redacts non-API errors, strings, and unknown objects without leaking message content', () => {
    const { t } = makeTranslator()
    const errorOut = formatCatsError(
      new Error('failed https://user:hunter2@host/path?api_key=supersecret&token=abc123secret'),
      t
    )
    expect(errorOut).toContain('https://[REDACTED]@host/path')
    expectNoSecrets(errorOut)

    const stringOut = formatCatsError(
      'request failed: Authorization: Bearer authsecret sk-1234567890abcdef',
      t
    )
    expectNoSecrets(stringOut)
    expect(stringOut).toContain('[REDACTED]')

    const objectOut = formatCatsError({ message: 'Bearer baresecret' }, t)
    expect(objectOut).toBe('tr:Unknown error')
    expectNoSecrets(objectOut)

    expect(formatCatsError(null, t)).toBe('tr:Unknown error')
    expect(formatCatsError(undefined, t)).toBe('tr:Unknown error')
  })

  it('provides safe English fallbacks with no translator (401/503/409/other/unknown)', () => {
    const e401 = formatCatsError(new CatsApiError(401, 'unauthorized', 'Bearer baresecret'))
    expect(e401).toBe('Cats session expired. Please refresh.')
    expectNoSecrets(e401)

    const e503 = formatCatsError(
      new CatsApiError(503, 'unavailable', 'Bearer baresecret api_key=supersecret')
    )
    expect(e503).toContain('Cats service unavailable (HTTP 503).')
    expect(e503).toContain('[REDACTED]')
    expectNoSecrets(e503)

    const e409 = formatCatsError(
      new CatsApiError(409, 'conflict', 'https://user:hunter2@host conflict')
    )
    expect(e409).toContain('Configuration conflict (409).')
    expect(e409).toContain('https://[REDACTED]@host')
    expectNoSecrets(e409)

    const e500 = formatCatsError(
      new CatsApiError(500, 'internal_error', 'failed Bearer baresecret')
    )
    expect(e500).toContain('internal_error:')
    expect(e500).toContain('(HTTP 500)')
    expectNoSecrets(e500)

    expect(formatCatsError(null)).toBe('Unknown error')
    expect(formatCatsError('failed Bearer baresecret')).not.toContain('baresecret')
  })

  it('covers URL userinfo, query params, Authorization/Bearer, token shapes and key=value values', () => {
    const { t } = makeTranslator()
    const secretMessage =
      'https://user:hunter2@host/path?api_key=supersecret&token=abc123secret ' +
      'Authorization: Bearer authsecret Bare Bearer baresecret ' +
      'sk-1234567890abcdef ghp_1234567890abcdef xoxb-1234567890-abcdefghijklmnop '
    const out = formatCatsError(new CatsApiError(503, 'unavailable', secretMessage), t)
    expectNoSecrets(out)
    expect(out).toContain('https://[REDACTED]@host')
    expect(out).toContain('api_key=[REDACTED]')
    expect(out).toContain('Authorization: [REDACTED]')
    expect(out).toContain('Bearer [REDACTED]')
    expect(out).toContain('[REDACTED_KEY]')
    expect(out).toContain('[REDACTED_TOKEN]')
  })
})