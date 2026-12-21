import { describe, it, expect } from 'vitest'
import {
  GROUP_MESSAGE_BODY_LIMIT_CHARS,
  neutralizeUpstreamMentions,
  truncateGroupBody,
} from '../../src/shared/catsMentions'

const ZWSP = '\u200B'

/**
 * JS stand-in for upstream `cats/groups.py::_MENTION_RE` (ASCII-superset lookbehind):
 * `(?<![\w@])@([A-Za-z0-9][A-Za-z0-9._-]{0,127})`. If this finds nothing, upstream's
 * Python `\w` variant finds nothing either.
 */
function upstreamMentionTokens(body: string): string[] {
  const re = /(?<![A-Za-z0-9_@])@([A-Za-z0-9][A-Za-z0-9._-]{0,127})/g
  const tokens: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(body)) !== null) tokens.push(match[1])
  return tokens
}

describe('F1: shape-based neutralizeUpstreamMentions', () => {
  it('defuses a brand-new member cat_id even with an empty or omitted member list', () => {
    const out = neutralizeUpstreamMentions('hi @cat_deadbeef', [])
    expect(out).toBe(`hi @${ZWSP}cat_deadbeef`)
    expect(upstreamMentionTokens(out)).toEqual([])
    // memberCatIds is optional and kept for call-site compatibility only.
    expect(neutralizeUpstreamMentions('hi @cat_deadbeef')).toBe(out)
    expect(neutralizeUpstreamMentions('hi @cat_deadbeef', ['cat-alpha'])).toBe(out)
  })

  it('defuses a handle absent from the stale snapshot after a member was added', () => {
    const staleSnapshot = ['cat-alpha', 'cat-beta']
    const body = 'cc @cat-new and @cat-alpha please look'
    const out = neutralizeUpstreamMentions(body, staleSnapshot)
    expect(out).toBe(`cc @${ZWSP}cat-new and @${ZWSP}cat-alpha please look`)
    expect(upstreamMentionTokens(out)).toEqual([])
  })

  it('leaves emails, non-ASCII handles and bare @ verbatim', () => {
    const untouched = 'mail a@b.com or user.name@example.co.uk, ask @猫猫, bare @ sign'
    expect(neutralizeUpstreamMentions(untouched, [])).toBe(untouched)
    expect(upstreamMentionTokens(neutralizeUpstreamMentions(untouched, []))).toEqual([])
    expect(neutralizeUpstreamMentions('@', ['cat-a'])).toBe('@')
  })

  it('matches Unicode lookbehind parity: CJK-adjacent emails/handles stay byte-for-byte untouched', () => {
    const untouched =
      '请联系用户@example.com、用户@example.cn；请@cat_abc处理；下划线前缀 corp_user@example.com；连字符前缀 team-user@example.com；连续 @@cat_abc'
    expect(neutralizeUpstreamMentions(untouched, ['cat_abc'])).toBe(untouched)
    expect(neutralizeUpstreamMentions('用户@example.com', [])).toBe('用户@example.com')
    expect(neutralizeUpstreamMentions('corp_user@bot.name', [])).toBe('corp_user@bot.name')
    // Punctuation/space boundaries still defuse real upstream-shaped handles.
    expect(neutralizeUpstreamMentions('请 @cat_abc 处理', ['cat_abc'])).toBe(`请 @${ZWSP}cat_abc 处理`)
    expect(neutralizeUpstreamMentions('用户，@bot.name!', [])).toBe(`用户，@${ZWSP}bot.name!`)
  })

  it('follows the upstream lookbehind and boundaries', () => {
    // Blocked by the upstream `(?<![\w@])` lookbehind.
    expect(neutralizeUpstreamMentions('mailto@cat_abc', [])).toBe('mailto@cat_abc')
    expect(neutralizeUpstreamMentions('a_@cat_abc', [])).toBe('a_@cat_abc')
    expect(neutralizeUpstreamMentions('@@cat_abc', [])).toBe('@@cat_abc')
    // Matched by the upstream shape.
    expect(neutralizeUpstreamMentions('x.@cat_abc', [])).toBe(`x.@${ZWSP}cat_abc`)
    expect(neutralizeUpstreamMentions('x-@cat_abc', [])).toBe(`x-@${ZWSP}cat_abc`)
    expect(neutralizeUpstreamMentions('ting @cat-1, @cat.2! (@cat_3)', [])).toBe(
      `ting @${ZWSP}cat-1, @${ZWSP}cat.2! (@${ZWSP}cat_3)`
    )
  })

  it('is idempotent: already-defused text (including existing U+200B) is unchanged', () => {
    const once = neutralizeUpstreamMentions('@cat-new hi @cat-alpha', ['cat-alpha'])
    expect(once).toBe(`@${ZWSP}cat-new hi @${ZWSP}cat-alpha`)
    expect(neutralizeUpstreamMentions(once, ['cat-alpha'])).toBe(once)
    expect(neutralizeUpstreamMentions(once)).toBe(once)
    expect(neutralizeUpstreamMentions('', [])).toBe('')
    expect(neutralizeUpstreamMentions('plain text', [])).toBe('plain text')
  })
})

describe('F1: truncateGroupBody behavior unchanged', () => {
  it('returns text within the limit untouched and clamps over-limit text with an ellipsis', () => {
    expect(GROUP_MESSAGE_BODY_LIMIT_CHARS).toBe(64 * 1024)
    expect(truncateGroupBody('short', 32)).toBe('short')
    const exact = 'a'.repeat(32)
    expect(truncateGroupBody(exact, 32)).toBe(exact)
    const clamped = truncateGroupBody('a'.repeat(33), 32)
    expect(clamped).toBe(`${'a'.repeat(31)}…`)
    expect(clamped.length).toBe(32)
    const defusedAndClamped = truncateGroupBody(
      neutralizeUpstreamMentions(`@cat-new ${'y'.repeat(GROUP_MESSAGE_BODY_LIMIT_CHARS)}`, []),
      64
    )
    expect(defusedAndClamped.length).toBe(64)
    expect(defusedAndClamped.endsWith('…')).toBe(true)
    expect(defusedAndClamped.startsWith(`@${ZWSP}cat-new `)).toBe(true)
  })
})