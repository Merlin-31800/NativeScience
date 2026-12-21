import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  buildCatAgentHostSessionId,
  hashSessionScopeId,
  normalizeSessionScope,
} from '../../src/main/cats/CatsAgentHostRunner'

interface SessionScopeCase {
  id: string
  raw: unknown
  expectedScope: string
  note?: string
}

interface SessionScopeFixture {
  description: string
  knownDivergences: unknown[]
  cases: SessionScopeCase[]
}

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/sessionScopeCases.json', import.meta.url), 'utf8')
) as SessionScopeFixture

describe('F07 session scope parity fixtures (TS)', () => {
  it('fixture set is well-formed and covers required shape categories', () => {
    expect(fixture.cases.length).toBe(76)
    const ids = fixture.cases.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)

    // J2Z: no split expectedTs/expectedPy or knownDivergence rows remain.
    expect(fixture.knownDivergences).toEqual([])
    for (const entry of fixture.cases) {
      expect(typeof entry.id).toBe('string')
      expect(typeof entry.expectedScope).toBe('string')
      expect(entry.expectedScope.length).toBeGreaterThan(0)
      expect(entry).not.toHaveProperty('expectedTs')
      expect(entry).not.toHaveProperty('expectedPy')
      expect(entry).not.toHaveProperty('knownDivergence')
    }

    const requiredIds = [
      'private-basic',
      'mail-basic',
      'connector-basic',
      'connector-with-id',
      'group-safe-basic',
      'auto-safe-basic',
      'group-case-preserved',
      'group-padded-ascii',
      'group-padded-nbsp',
      'auto-padded-ideographic',
      'group-emoji',
      'group-id-len-120',
      'group-id-len-121',
      'group-id-len-128',
      'group-id-len-129',
      'group-id-len-256',
      'group-nul-inner',
      'group-traversal-dotdot',
      'group-semicolon',
      'null-input',
      'number-input',
      'div-leading-bom',
      'div-leading-file-separator',
    ]
    for (const id of requiredIds) {
      expect(ids, `missing fixture case: ${id}`).toContain(id)
    }
  })

  for (const entry of fixture.cases) {
    it(`normalizeSessionScope: ${entry.id}`, () => {
      expect(normalizeSessionScope(entry.raw)).toBe(entry.expectedScope)
    })
  }

  it('locks sha256[:16] hash input format and 16-hex digest length', () => {
    expect(hashSessionScopeId('g 1')).toBe('136c8832aa05975f')
    expect(hashSessionScopeId('研发 1号')).toBe('4990afc1f9a81394')
    expect(hashSessionScopeId('x'.repeat(200))).toBe('aa20c23e32018340')
    expect(hashSessionScopeId('a'.repeat(200))).toBe('c2a908d98f5df987')
    expect(hashSessionScopeId('😺cat')).toBe('b4a2eb98993052ed')
    expect(hashSessionScopeId('y'.repeat(256))).toBe('80fa903654ca03d1')

    const hashCases = fixture.cases.filter((entry) => entry.expectedScope.includes(':h_'))
    expect(hashCases.length).toBeGreaterThanOrEqual(20)
    for (const entry of hashCases) {
      const expected = entry.expectedScope
      const [, digest] = expected.split(':h_')
      expect(digest, `digest for ${entry.id}`).toMatch(/^[0-9a-f]{16}$/)
      expect(typeof entry.raw).toBe('string')
      const trimmed = String(entry.raw).trim()
      const colon = trimmed.indexOf(':')
      const scopeId = trimmed.slice(colon + 1)
      expect(hashSessionScopeId(scopeId), `hash input for ${entry.id}`).toBe(digest)
    }
  })

  it('buildCatAgentHostSessionId keeps legacy private id and appends normalized scope suffix', () => {
    expect(buildCatAgentHostSessionId('cat-1', 2)).toBe('cats:cat-1:2')
    expect(buildCatAgentHostSessionId('cat-1', 2, undefined)).toBe('cats:cat-1:2')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'private')).toBe('cats:cat-1:2')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'mail')).toBe('cats:cat-1:2:mail')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'connector')).toBe('cats:cat-1:2:connector')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'group:g1')).toBe('cats:cat-1:2:group:g1')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'auto:a1')).toBe('cats:cat-1:2:auto:a1')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'group:g 1')).toBe(
      'cats:cat-1:2:group:h_136c8832aa05975f'
    )
    expect(buildCatAgentHostSessionId('cat-1', 2, '  group:研发 1号  ')).toBe(
      'cats:cat-1:2:group:h_4990afc1f9a81394'
    )
    expect(buildCatAgentHostSessionId('cat-1', 2, 'auto:🚀')).toBe(
      'cats:cat-1:2:auto:h_ebbc0b2870eb323f'
    )
    expect(buildCatAgentHostSessionId('cat-1', 2, 'connector:x')).toBe('cats:cat-1:2')
    expect(buildCatAgentHostSessionId('cat-1', 2, 'group:../escape')).toBe('cats:cat-1:2')
    // JS trim() removes leading BOM; J2Z aligned Python to the same output.
    expect(buildCatAgentHostSessionId('cat-1', 2, '\ufeffgroup:g1')).toBe(
      'cats:cat-1:2:group:g1'
    )
    // Neither JS trim() nor Python _JS_TRIM_CHARS strips U+001C: both fail closed.
    expect(buildCatAgentHostSessionId('cat-1', 2, 'group:g1\u001c')).toBe('cats:cat-1:2')
  })

  it('buildCatAgentHostSessionId follows every shared fixture vector', () => {
    for (const entry of fixture.cases) {
      const normalized = entry.expectedScope
      const expectedSession =
        normalized === 'private' ? 'cats:cat-7:5' : `cats:cat-7:5:${normalized}`
      expect(
        buildCatAgentHostSessionId('cat-7', 5, entry.raw as string | undefined),
        entry.id
      ).toBe(expectedSession)
    }
  })
})