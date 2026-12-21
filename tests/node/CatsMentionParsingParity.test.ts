import { describe, expect, it } from 'vitest'
import { resolveInlineMentionIds } from '../../src/shared/catsMentions'
import { resolveMentionIds } from '../../src/renderer/src/components/cats/CatGroupHomeChat'
import { resolveMentionsFromText } from '../../src/main/cats/CatsGroupRelayService'

const targets = [
  { cat_id: 'cat-game', display_name: 'Game Coder' },
  { cat_id: 'cat-coder', display_name: 'Coder' },
  { cat_id: 'cat-reviewer', display_name: 'Reviewer' },
  { cat_id: 'cat-beta', display_name: 'CatBeta' },
  { cat_id: 'cat-alpha', display_name: 'CatAlpha' },
  { cat_id: 'cat-example', display_name: 'example' },
]
const candidates = targets.map(target => ({
  type: 'session' as const,
  id: target.cat_id,
  name: target.display_name,
}))
const sharedTargets = targets.map(target => ({
  catId: target.cat_id,
  displayName: target.display_name,
}))

describe('Group @ mention parsing parity (home composer / relay service / shared resolver)', () => {
  it.each([
    { name: '@Coder请 (CJK boundary)', text: '@Coder请处理', expected: ['cat-coder'] },
    { name: '@Game Coder (multi-word display name)', text: '@Game Coder please', expected: ['cat-game'] },
    {
      name: '[Replying to ...] quote header ignored',
      text: '[Replying to Nova: ask @Coder] @Reviewer check',
      expected: ['cat-reviewer'],
    },
    { name: 'case and surrounding whitespace', text: '  @gAmE cOdEr  ', expected: ['cat-game'] },
    { name: 'glued @ after word char (respond@CatBeta)', text: 'respond@CatBeta', expected: ['cat-beta'] },
    { name: 'glued @ after word char (chain@CatAlpha)', text: 'chain@CatAlpha', expected: ['cat-alpha'] },
    { name: '@Coder请处理 (CJK boundary duplicate)', text: '@Coder请处理', expected: ['cat-coder'] },
    { name: 'email user@example.com does not resolve Cat example', text: 'user@example.com', expected: [] },
    { name: 'email user@example.cn does not resolve Cat example', text: 'user@example.cn', expected: [] },
    { name: 'email user@example.org does not resolve Cat example', text: 'user@example.org', expected: [] },
    { name: 'email 用户@example.com does not resolve Cat example', text: '用户@example.com', expected: [] },
  ])('$name', ({ text, expected }) => {
    expect(resolveInlineMentionIds(text, sharedTargets)).toEqual(expected)
    expect(resolveMentionIds(text, candidates)).toEqual(expected)
    expect(resolveMentionsFromText(text, targets, 8)).toEqual(expected)
  })
})