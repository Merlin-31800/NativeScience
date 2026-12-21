import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import canonicalRedactSecrets, {
  redactSecrets as namedCanonicalRedactSecrets,
  DEFAULT_SECRET_PLACEHOLDER,
  type SecretRedactionOptions,
} from '../../src/shared/secretRedaction'
import {
  redactSecrets as memoryRedactSecrets,
  REDACTED_SECRET,
} from '../../src/main/agent/memory/redactSecrets'
import { redactPreviewText } from '../../src/main/cats/CatsApprovalBridge'
import { redactFailureMessage } from '../../src/renderer/src/components/cats/redact'

interface SecretRedactionFixture {
  id: string
  input: string
  mustRedact: string[]
  mustKeep: string[]
  notes?: string
}

const FIXTURES: SecretRedactionFixture[] = JSON.parse(
  readFileSync(resolve(process.cwd(), 'tests/fixtures/secretRedactionCases.json'), 'utf8')
)

function expectFixtureContract(
  fixture: SecretRedactionFixture,
  output: string,
  adapterName: string
): void {
  for (const forbidden of fixture.mustRedact) {
    expect(output, `${adapterName} leaked "${forbidden}" for ${fixture.id}`).not.toContain(forbidden)
  }
  for (const kept of fixture.mustKeep) {
    expect(output, `${adapterName} lost "${kept}" for ${fixture.id}`).toContain(kept)
  }
  if (fixture.mustRedact.length === 0) {
    expect(output, `${adapterName} changed ordinary text for ${fixture.id}`).toBe(fixture.input)
  }
}

const ADAPTERS: Array<{ name: string; run: (input: string) => string }> = [
  { name: 'canonical', run: input => namedCanonicalRedactSecrets(input) },
  { name: 'memory', run: memoryRedactSecrets },
  { name: 'approval-preview', run: redactPreviewText },
  { name: 'failure-banner', run: redactFailureMessage },
]

describe('shared secret redaction golden fixtures', () => {
  it('covers the required fixture categories', () => {
    const ids = new Set(FIXTURES.map(fixture => fixture.id))
    expect(ids.has('pem-private-key-block')).toBe(true)
    expect(ids.has('github-personal-access-token')).toBe(true)
    expect(ids.has('aws-access-keys')).toBe(true)
    expect(ids.has('sk-and-key-tokens')).toBe(true)
    expect(ids.has('bearer-standalone')).toBe(true)
    expect(ids.has('url-userinfo')).toBe(true)
    expect(ids.has('url-query-sensitive-params')).toBe(true)
    expect(ids.has('key-value-assignments')).toBe(true)
    expect(ids.has('mixed-multiple-secrets')).toBe(true)
    expect(FIXTURES.some(fixture => fixture.mustRedact.length === 0)).toBe(true)
    for (const fixture of FIXTURES) {
      expect(typeof fixture.id).toBe('string')
      expect(typeof fixture.input).toBe('string')
      expect(Array.isArray(fixture.mustRedact)).toBe(true)
      expect(Array.isArray(fixture.mustKeep)).toBe(true)
    }
  })

  for (const fixture of FIXTURES) {
    for (const adapter of ADAPTERS) {
      it(`${fixture.id} :: ${adapter.name}`, () => {
        expectFixtureContract(fixture, adapter.run(fixture.input), adapter.name)
      })
    }
  }
})

describe('canonical options and default export', () => {
  it('keeps default export semantics aligned with the named function and legacy placeholder', () => {
    expect(DEFAULT_SECRET_PLACEHOLDER).toBe(REDACTED_SECRET)
    const input = 'api_key=supersecret sk-1234567890abcdef ghp_1234567890'
    expect(canonicalRedactSecrets(input)).toBe(namedCanonicalRedactSecrets(input))
    expect(canonicalRedactSecrets(input)).toBe(
      'api_key=[REDACTED_SECRET] [REDACTED_SECRET] [REDACTED_SECRET]'
    )
  })

  it('injects generic, key and token placeholders explicitly per surface', () => {
    const options: SecretRedactionOptions = {
      placeholder: '<GENERIC>',
      keyPlaceholder: '<KEY>',
      tokenPlaceholder: '<TOKEN>',
    }
    const out = namedCanonicalRedactSecrets(
      'api_key=supersecret sk-1234567890abcdef ghp_1234567890 Bearer tok12345678',
      options
    )
    expect(out).toContain('api_key=<GENERIC>')
    expect(out).toContain('<KEY>')
    expect(out).toContain('<TOKEN>')
    expect(out).toContain('Bearer <GENERIC>')
    expect(out).not.toContain('supersecret')
    expect(out).not.toContain('sk-1234567890abcdef')
    expect(out).not.toContain('ghp_1234567890')
    expect(out).not.toContain('tok12345678')
  })

  it('supports exact runtime extraSecrets before pattern matching, longest first', () => {
    const out = namedCanonicalRedactSecrets(
      'runtime=literal-secret plus literal-secret-long',
      {
        placeholder: '[REDACTED]',
        extraSecrets: ['', 'literal-secret', 'literal-secret-long'],
      }
    )
    expect(out).toBe('runtime=[REDACTED] plus [REDACTED]')
  })

  it('preserves each display surface placeholder convention', () => {
    expect(memoryRedactSecrets('sk-1234567890abcdef password=supersecret')).toBe(
      '[REDACTED_SECRET] password=[REDACTED_SECRET]'
    )
    expect(redactPreviewText('Bearer tok12345678 sk-1234567890abcdef api_key=supersecret')).toBe(
      'Bearer [REDACTED] [REDACTED_KEY] api_key=[REDACTED]'
    )
    expect(
      redactFailureMessage(
        'Authorization: Bearer authsecret sk-1234567890abcdef ghp_1234567890 xoxb-1234567890'
      )
    ).toBe('Authorization: [REDACTED] [REDACTED_KEY] [REDACTED_TOKEN] [REDACTED_TOKEN]')
    expect(
      memoryRedactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sig')
    ).toBe('Authorization: Bearer [REDACTED_SECRET]')
  })

  it('is idempotent for redacted output', () => {
    const input =
      'Authorization: Bearer authsecret https://user:hunter2@host?api_key=supersecret sk-1234567890abcdef ghp_1234567890'
    const once = redactFailureMessage(input)
    expect(redactFailureMessage(once)).toBe(once)
    const memoryOnce = memoryRedactSecrets(input)
    expect(memoryRedactSecrets(memoryOnce)).toBe(memoryOnce)
    const approvalOnce = redactPreviewText(input)
    expect(redactPreviewText(approvalOnce)).toBe(approvalOnce)
  })
})