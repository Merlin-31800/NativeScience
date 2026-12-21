import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  GROUP_MESSAGE_BODY_LIMIT_CHARS,
  neutralizeUpstreamMentions,
  truncateGroupBody,
} from '../../src/shared/catsMentions'
import { CatsHostMetaStore } from '../../src/main/cats/CatsHostMetaStore'
import {
  CatsGroupRelayService,
  prepareGroupReplyBodyForUpstream,
  type CatsApiClient,
  type CatsApiClientRequest,
  type CatsApiClientResponse,
} from '../../src/main/cats/CatsGroupRelayService'
import {
  CatsApiError,
  catsApi,
  clearCatsSessionForTests,
  type PostGroupMessageInput,
} from '../../src/renderer/src/services/catsApi'

const ZWSP = '\u200B'

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

/** Mirrors upstream `_MENTION_RE` capture + `rstrip(".,;:!?")` on a posted body. */
function collectUpstreamBodyMentionTokens(body: string): string[] {
  const tokens: string[] = []
  const re = /@([A-Za-z0-9][A-Za-z0-9._-]{0,127})/g
  let match: RegExpExecArray | null
  while ((match = re.exec(body)) !== null) {
    tokens.push(match[1].replace(/[.,;:!?]+$/, ''))
  }
  return tokens
}

describe('F1: neutralizeUpstreamMentions (shape-based fallback)', () => {
  it('inserts U+200B right after @ for member cat_id tokens (with or without member list)', () => {
    expect(neutralizeUpstreamMentions('ping @cat_abc now', ['cat_abc'])).toBe(`ping @${ZWSP}cat_abc now`)
    expect(neutralizeUpstreamMentions('hi @cat_deadbeef', [])).toBe(`hi @${ZWSP}cat_deadbeef`)
    expect(neutralizeUpstreamMentions('hi @cat_deadbeef')).toBe(`hi @${ZWSP}cat_deadbeef`)
    // Full sentence with punctuation around the token.
    expect(neutralizeUpstreamMentions('(@cat_abc), please look', ['cat_abc'])).toBe(
      `(@${ZWSP}cat_abc), please look`
    )
  })

  it('defuses every upstream-shaped @handle even when it is not in the member snapshot', () => {
    const text = '@CatBeta please sync with @cat_other and @Alpha Scholar, mail user@cat_abc.com or @'
    expect(neutralizeUpstreamMentions(text, ['cat-alpha', 'cat-beta'])).toBe(
      `@${ZWSP}CatBeta please sync with @${ZWSP}cat_other and @${ZWSP}Alpha Scholar, mail user@cat_abc.com or @`
    )
    expect(neutralizeUpstreamMentions('question @ someone', ['cat_abc'])).toBe('question @ someone')
    // Non-ASCII first chars and ASCII emails are left verbatim.
    expect(neutralizeUpstreamMentions('hi @猫猫', ['cat_abc'])).toBe('hi @猫猫')
    expect(neutralizeUpstreamMentions('mail a@b.com', [])).toBe('mail a@b.com')
  })

  it('neutralizes multiple distinct members and display-name handles in one body', () => {
    const body = 'loop: @cat_abc and @cat-def, also @cat.ghi! cc @CatAlpha and @CatBeta'
    expect(neutralizeUpstreamMentions(body, ['cat_abc', 'cat-def', 'cat.ghi', 'cat-alpha', 'cat-beta'])).toBe(
      `loop: @${ZWSP}cat_abc and @${ZWSP}cat-def, also @${ZWSP}cat.ghi! cc @${ZWSP}CatAlpha and @${ZWSP}CatBeta`
    )
  })

  it('applies the upstream shape case-insensitively and independently of membership', () => {
    expect(neutralizeUpstreamMentions('@CAT_ABC', ['cat_abc'])).toBe(`@${ZWSP}CAT_ABC`)
    expect(neutralizeUpstreamMentions('@Cat_Abc', ['cat_abc'])).toBe(`@${ZWSP}Cat_Abc`)
    expect(neutralizeUpstreamMentions('@UnKnown_Handle', [])).toBe(`@${ZWSP}UnKnown_Handle`)
  })

  it('follows upstream token boundaries: trailing punctuation and longer tokens are still shape-defused', () => {
    expect(neutralizeUpstreamMentions('ping @cat_abc.', ['cat_abc'])).toBe(`ping @${ZWSP}cat_abc.`)
    expect(neutralizeUpstreamMentions('ping @cat_abc...', ['cat_abc'])).toBe(`ping @${ZWSP}cat_abc...`)
    expect(neutralizeUpstreamMentions('ping @cat_abc, ok', ['cat_abc'])).toBe(`ping @${ZWSP}cat_abc, ok`)
    // Full-width CJK punctuation is not part of the token charset, so the token still matches.
    expect(neutralizeUpstreamMentions('@cat_abc。next', ['cat_abc'])).toBe(`@${ZWSP}cat_abc。next`)
    // Longer / suffixed tokens are defused as well (shape fallback does not rely on the snapshot).
    expect(neutralizeUpstreamMentions('@cat_abc_more @cat_abc.com @cat-def-x', ['cat_abc', 'cat-def'])).toBe(
      `@${ZWSP}cat_abc_more @${ZWSP}cat_abc.com @${ZWSP}cat-def-x`
    )
  })

  it('follows upstream lookbehind: ASCII word chars and @ block; dot/hyphen/punctuation do not', () => {
    // Upstream `(?<![\w@])` does not match these, so they stay verbatim.
    expect(neutralizeUpstreamMentions('mailto@cat_abc', ['cat_abc'])).toBe('mailto@cat_abc')
    expect(neutralizeUpstreamMentions('a_@cat_abc', ['cat_abc'])).toBe('a_@cat_abc')
    expect(neutralizeUpstreamMentions('@@cat_abc', ['cat_abc'])).toBe('@@cat_abc')
    // Upstream DOES match after `.` and `-` (neither is in its lookbehind), so these must be defused.
    expect(neutralizeUpstreamMentions('x.@cat_abc', ['cat_abc'])).toBe(`x.@${ZWSP}cat_abc`)
    expect(neutralizeUpstreamMentions('x-@cat_abc', ['cat_abc'])).toBe(`x-@${ZWSP}cat_abc`)
    // Python `\w` blocks CJK-adjacent tokens, matching the Unicode lookbehind; leave them untouched.
    expect(neutralizeUpstreamMentions('请@cat_abc处理', ['cat_abc'])).toBe('请@cat_abc处理')
    expect(neutralizeUpstreamMentions('用户@example.com', [])).toBe('用户@example.com')
    // Chained tokens: only the first is matchable upstream (second `@` is preceded by a word char).
    expect(neutralizeUpstreamMentions('@cat_abc@cat-def', ['cat_abc', 'cat-def'])).toBe(
      `@${ZWSP}cat_abc@cat-def`
    )
  })

  it('defuses tokens the upstream 128-char cap would resolve to a member id', () => {
    const id128 = `c${'a'.repeat(127)}`
    expect(neutralizeUpstreamMentions(`@${id128}`, [id128])).toBe(`@${ZWSP}${id128}`)
    // Upstream captures only the first 128 token chars, so a 129th char still resolves id128.
    expect(neutralizeUpstreamMentions(`@${id128}x`, [id128])).toBe(`@${ZWSP}${id128}x`)
    // Shape fallback also defuses over-long handles (zero visual cost).
    expect(neutralizeUpstreamMentions(`@${'b'.repeat(129)}`, [id128])).toBe(`@${ZWSP}${'b'.repeat(129)}`)
  })

  it('is idempotent and no-ops on empty text or plain text', () => {
    const once = neutralizeUpstreamMentions('@cat_abc hi', ['cat_abc'])
    expect(once).toBe(`@${ZWSP}cat_abc hi`)
    expect(neutralizeUpstreamMentions(once, ['cat_abc'])).toBe(once)
    expect(neutralizeUpstreamMentions(once)).toBe(once)
    expect(neutralizeUpstreamMentions('', ['cat_abc'])).toBe('')
    expect(neutralizeUpstreamMentions('no mention here', ['cat_abc'])).toBe('no mention here')
  })
})

describe('B1: truncateGroupBody', () => {
  it('returns text within the limit untouched, including exactly at the limit', () => {
    const exact = 'a'.repeat(32)
    expect(truncateGroupBody(exact, 32)).toBe(exact)
    expect(truncateGroupBody('short', 32)).toBe('short')
    const exactDefault = 'b'.repeat(GROUP_MESSAGE_BODY_LIMIT_CHARS)
    expect(GROUP_MESSAGE_BODY_LIMIT_CHARS).toBe(64 * 1024)
    expect(truncateGroupBody(exactDefault)).toBe(exactDefault)
  })

  it('truncates over-limit text to <= limit and appends an ellipsis marker', () => {
    const out = truncateGroupBody('a'.repeat(33), 32)
    expect(out).toBe(`${'a'.repeat(31)}…`)
    expect(out.length).toBe(32)

    const overDefault = truncateGroupBody('x'.repeat(64 * 1024 + 1))
    expect(overDefault.length).toBeLessThanOrEqual(64 * 1024)
    expect(overDefault.length).toBe(64 * 1024)
    expect(overDefault.endsWith('…')).toBe(true)
    expect(overDefault.startsWith('x'.repeat(64 * 1024 - 1))).toBe(true)
  })

  it('keeps multi-byte CJK characters intact', () => {
    const out = truncateGroupBody('中'.repeat(20), 10)
    expect(out).toBe(`${'中'.repeat(9)}…`)
    expect(out.length).toBe(10)
  })

  it('never splits a surrogate pair (emoji) at the cut point', () => {
    // 10 ASCII + emoji (2 code units) + 1 ASCII = length 13.
    const text = `${'a'.repeat(10)}😀b`
    // limit 12 -> naive cut index 11 would land between the high and low surrogates of 😀.
    const out = truncateGroupBody(text, 12)
    expect(out).toBe(`${'a'.repeat(10)}…`)
    expect(out.length).toBeLessThanOrEqual(12)
    expect(hasLoneSurrogate(out)).toBe(false)

    // limit 13 -> cut lands after the complete surrogate pair and keeps the emoji.
    const outWithEmoji = truncateGroupBody(`${text}cd`, 13)
    expect(outWithEmoji).toBe(`${'a'.repeat(10)}😀…`)
    expect(hasLoneSurrogate(outWithEmoji)).toBe(false)
  })

  it('handles tiny and zero limits without exceeding them', () => {
    expect(truncateGroupBody('abcdef', 0)).toBe('')
    expect(truncateGroupBody('abcdef', 1)).toBe('…')
    expect(truncateGroupBody('abcdef', 2)).toBe('a…')
    expect(truncateGroupBody('😀😀😀', 2)).toBe('…')
  })
})

describe('B1: prepareGroupReplyBodyForUpstream', () => {
  it('composes neutralization and 64KiB truncation', () => {
    const out = prepareGroupReplyBodyForUpstream(
      `@cat-abc ${'y'.repeat(GROUP_MESSAGE_BODY_LIMIT_CHARS)}`,
      ['cat-abc']
    )
    expect(out.startsWith(`@${ZWSP}cat-abc `)).toBe(true)
    expect(out.length).toBe(GROUP_MESSAGE_BODY_LIMIT_CHARS)
    expect(out.endsWith('…')).toBe(true)
  })

  it('leaves ordinary reply text untouched and shape-defuses ASCII @handles', () => {
    const plain = 'Implemented. @猫猫 please review.'
    expect(prepareGroupReplyBodyForUpstream(plain, ['cat-boss', 'cat-worker'])).toBe(plain)
    // F1 shape fallback: ASCII handles are defused even for non-member / display-name tokens.
    expect(
      prepareGroupReplyBodyForUpstream('Implemented. @CatWorker please review.', ['cat-boss', 'cat-worker'])
    ).toBe(`Implemented. @${ZWSP}CatWorker please review.`)
  })
})

const REPO_ROOT_URL = new URL('../../', import.meta.url)

function readRepoFile(relativePath: string): string {
  return readFileSync(new URL(relativePath, REPO_ROOT_URL), 'utf8')
}

function extractCallBlock(source: string, needle: string): string {
  const start = source.indexOf(needle)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = source.indexOf('})', start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end + 2)
}

describe('B1: static wiring of the two upstream group POST sites', () => {
  const homeChatSource = readRepoFile('src/renderer/src/components/cats/CatGroupHomeChat.tsx')
  const relaySource = readRepoFile('src/main/cats/CatsGroupRelayService.ts')

  it('CatGroupHomeChat postGroupMessage sends only sender_cat_id + defused/truncated body (no mentions field)', () => {
    const postBlock = extractCallBlock(homeChatSource, 'catsApi.postGroupMessage(')
    expect(postBlock).not.toMatch(/\bmentions\b/)
    expect(postBlock).toContain('sender_cat_id: sender.cat_id')
    expect(postBlock).toMatch(
      /body:\s*truncateGroupBody\(neutralizeUpstreamMentions\(body,\s*activeCatIds\)\)/
    )
  })

  it('CatGroupHomeChat still passes raw mentions and raw message text to catsRelayApi.startTurn', () => {
    const relayBlock = extractCallBlock(homeChatSource, 'catsRelayApi.startTurn({')
    expect(relayBlock).toMatch(/\bmentions,/)
    expect(relayBlock).toContain('messageText: relayMessageText')
    expect(relayBlock).not.toContain('neutralizeUpstreamMentions')
    expect(relayBlock).not.toContain('truncateGroupBody')
  })

  it('CatsGroupRelayService write-back body is defused+clamped while chain parsing keeps raw reply body', () => {
    const writeBackBlock = extractCallBlock(
      relaySource,
      'postRes = await this.apiClient.request<{ message?: { message_id?: string } }>({'
    )
    // P4: the parsed (quoted-annotation stripped) reply body is defused + clamped.
    expect(writeBackBlock).toContain(
      'body: prepareGroupReplyBodyForUpstream(replyBody, activeMemberCatIds)'
    )
    // §3.2-1: exact wire key set — no mentions, no parent.
    expect(writeBackBlock).toContain('broadcast: false')
    expect(writeBackBlock).not.toContain('mentions')
    expect(relaySource).toContain('const activeMemberCatIds = initial.member_snapshot.map(m => m.cat_id)')
    expect(relaySource).toMatch(/resolveMentionsFromText\(\s*replyBody,\s*initial\.member_snapshot,/)
  })
})

interface IsoRelayFixture {
  groupId: string
  members: Array<{ cat_id: string; display_name: string }>
  replies: Record<string, string>
}

function buildIsoRelayApiClient(fixture: IsoRelayFixture) {
  const posted: Array<{ sender: string; body: string; broadcast?: boolean }> = []
  const chatCalls: string[] = []
  const prompts: Array<{ catId: string; content: string }> = []

  const apiClient: CatsApiClient = {
    async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
      if (req.method === 'GET' && req.path === `/api/cats/groups/${fixture.groupId}`) {
        return {
          ok: true,
          status: 200,
          data: {
            group: { group_id: fixture.groupId, state: 'active' },
            members: fixture.members.map(m => ({ cat_id: m.cat_id, state: 'active' })),
          } as T,
        }
      }
      if (req.method === 'GET' && req.path === '/api/cats') {
        return {
          ok: true,
          status: 200,
          data: {
            items: fixture.members.map(m => ({
              cat_id: m.cat_id,
              display_name: m.display_name,
              state: 'active',
            })),
          } as T,
        }
      }
      if (req.method === 'POST' && req.path.endsWith('/chat')) {
        const catId = req.path.split('/')[3]
        const body = (req.body ?? {}) as { content?: string }
        chatCalls.push(catId)
        prompts.push({ catId, content: body.content ?? '' })
        const content = fixture.replies[catId] ?? `default reply from ${catId}`
        return {
          ok: true,
          status: 200,
          data: {
            assistant_message: { content, status: 'completed' },
            run: { run_id: `run-${catId}-${chatCalls.length}`, status: 'completed' },
          } as T,
        }
      }
      if (req.method === 'POST' && req.path === `/api/cats/groups/${fixture.groupId}/messages`) {
        const body = req.body as { sender_cat_id: string; body: string; broadcast?: boolean }
        posted.push({ sender: body.sender_cat_id, body: body.body, broadcast: body.broadcast })
        return {
          ok: true,
          status: 200,
          data: { message: { message_id: `msg-${posted.length}` } } as T,
        }
      }
      return {
        ok: false,
        status: 404,
        error: { code: 'not_found', message: `unexpected ${req.method} ${req.path}` },
      }
    },
  }

  return { apiClient, posted, chatCalls, prompts }
}

describe('B1: CatsGroupRelayService write-back isolation (runtime)', () => {
  let tempDir: string
  let store: CatsHostMetaStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cats-group-mention-iso-'))
    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    for (const groupId of ['grp-iso-chain', 'grp-iso-oversize']) {
      store.setGroupRelayPrefs({ group_id: groupId, relay_mode: 'mentions_only', max_steps: 4 })
    }
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('defuses exact @cat_id tokens in posted replies while chaining on the raw replyText', async () => {
    const fixture: IsoRelayFixture = {
      groupId: 'grp-iso-chain',
      members: [
        { cat_id: 'cat-boss', display_name: 'CatBoss' },
        { cat_id: 'cat-worker', display_name: 'CatWorker' },
      ],
      replies: {
        'cat-boss': 'Handoff to @cat-worker now; cc @CatWorker (display name).',
        'cat-worker': 'Ack from @cat-worker and @cat-boss.',
      },
    }
    const { apiClient, posted, chatCalls, prompts } = buildIsoRelayApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })

    const turn = await service.startMentionsTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-iso-chain',
      messageText: '@CatBoss start',
      maxSteps: 2,
    })
    expect(turn.target_cat_ids).toEqual(['cat-boss'])
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(2)

    // Chain still resolved from the raw replyText (`@cat-worker`), not the defused copy.
    expect(chatCalls).toEqual(['cat-boss', 'cat-worker'])
    expect(posted).toEqual([
      {
        sender: 'cat-boss',
        body: `Handoff to @${ZWSP}cat-worker now; cc @${ZWSP}CatWorker (display name).`,
        broadcast: false,
      },
      {
        sender: 'cat-worker',
        body: `Ack from @${ZWSP}cat-worker and @${ZWSP}cat-boss.`,
        broadcast: false,
      },
    ])

    // No posted body contains a raw upstream-matchable `@<member cat_id>` token.
    const memberIds = new Set(fixture.members.map(m => m.cat_id))
    for (const entry of posted) {
      const rawMemberTokens = collectUpstreamBodyMentionTokens(entry.body).filter(token => memberIds.has(token))
      expect(rawMemberTokens).toEqual([])
    }

    // Prompt/transcript context keeps the raw (undefused) reply text.
    expect(prompts[1].content).toContain(`[CatBoss]: ${fixture.replies['cat-boss']}`)
    expect(prompts[1].content).not.toContain(ZWSP)
    service.dispose()
  })

  it('clamps an oversized reply to 64KiB on write-back without breaking raw chain parsing', async () => {
    const hugeReply = `${'x'.repeat(70_000)} tail @cat-worker`
    const fixture: IsoRelayFixture = {
      groupId: 'grp-iso-oversize',
      members: [
        { cat_id: 'cat-boss', display_name: 'CatBoss' },
        { cat_id: 'cat-worker', display_name: 'CatWorker' },
      ],
      replies: {
        'cat-boss': hugeReply,
        'cat-worker': 'short done',
      },
    }
    const { apiClient, posted, chatCalls, prompts } = buildIsoRelayApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })

    const turn = await service.startMentionsTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-iso-oversize',
      messageText: '@CatBoss start',
      maxSteps: 2,
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(2)
    expect(chatCalls).toEqual(['cat-boss', 'cat-worker'])

    expect(posted).toHaveLength(2)
    expect(posted[0].sender).toBe('cat-boss')
    expect(posted[0].body.length).toBeLessThanOrEqual(64 * 1024)
    expect(posted[0].body.length).toBe(64 * 1024)
    expect(posted[0].body.endsWith('…')).toBe(true)
    expect(posted[1]).toEqual({ sender: 'cat-worker', body: 'short done', broadcast: false })
    // Raw transcript still contains the original mention token so the next step was planned.
    expect(prompts[1].content).toContain('@cat-worker')
    service.dispose()
  })
})


describe('E0: postGroupMessage transport strips runtime mentions (P3)', () => {
  const apiSource = readRepoFile('src/renderer/src/services/catsApi.ts')
  const g = globalThis as unknown as { window?: unknown }
  let hadWindow = false
  let savedWindow: unknown
  let requests: Array<{ method?: string; path?: string; body?: unknown }> = []
  let nextResponse: unknown

  beforeEach(() => {
    hadWindow = 'window' in g
    savedWindow = g.window
    requests = []
    nextResponse = {
      ok: true,
      status: 200,
      data: { message: { message_id: 'gm-e0' }, deliveries: [], blocked: [] },
    }
    g.window = {
      electronAPI: {
        cats: {
          ensureStarted: async () => ({ state: 'ready' }),
          request: async (req: unknown) => {
            requests.push(req as { method?: string; path?: string; body?: unknown })
            return nextResponse
          },
        },
      },
    }
    clearCatsSessionForTests()
  })

  afterEach(() => {
    clearCatsSessionForTests()
    if (hadWindow) g.window = savedWindow
    else delete g.window
  })

  it('PostGroupMessageInput type no longer declares mentions', () => {
    const start = apiSource.indexOf('export interface PostGroupMessageInput {')
    expect(start).toBeGreaterThanOrEqual(0)
    const end = apiSource.indexOf('}', start)
    expect(end).toBeGreaterThan(start)
    const block = apiSource.slice(start, end + 1)
    expect(block).not.toMatch(/\bmentions\b/)
    expect(block).toContain('sender_cat_id: string')
    expect(block).toContain('body: string')
  })

  it('sends only sender_cat_id + body even when a caller bypasses types with runtime mentions', async () => {
    const bypassed = {
      sender_cat_id: 'cat-alpha',
      body: 'ping @cat-new',
      mentions: ['cat-new'],
    } as unknown as PostGroupMessageInput
    await catsApi.postGroupMessage('grp-e0', bypassed)
    expect(requests).toHaveLength(1)
    expect(requests[0].method).toBe('POST')
    expect(requests[0].path).toBe('/api/cats/groups/grp-e0/messages')
    expect(requests[0].body).toEqual({ sender_cat_id: 'cat-alpha', body: 'ping @cat-new' })
    expect(Object.keys(requests[0].body as Record<string, unknown>).sort()).toEqual([
      'body',
      'sender_cat_id',
    ])
  })

  it('keeps parent_message_id when provided while still stripping mentions and stray fields', async () => {
    const bypassed = {
      sender_cat_id: 'cat-alpha',
      body: 'reply body',
      parent_message_id: 'gm-parent',
      mentions: ['cat-new'],
      broadcast: true,
    } as unknown as PostGroupMessageInput
    await catsApi.postGroupMessage('grp-e0', bypassed)
    expect(requests[0].body).toEqual({
      sender_cat_id: 'cat-alpha',
      body: 'reply body',
      parent_message_id: 'gm-parent',
    })
    expect(requests[0].body as Record<string, unknown>).not.toHaveProperty('mentions')
    expect(requests[0].body as Record<string, unknown>).not.toHaveProperty('broadcast')
  })

  it('preserves backend error code and status as CatsApiError', async () => {
    nextResponse = {
      ok: false,
      status: 422,
      error: { code: 'group_mention_rejected', message: 'mentions are not allowed' },
    }
    let caught: unknown
    try {
      await catsApi.postGroupMessage('grp-e0', { sender_cat_id: 'cat-alpha', body: 'hi' })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CatsApiError)
    expect((caught as CatsApiError).status).toBe(422)
    expect((caught as CatsApiError).code).toBe('group_mention_rejected')
    expect((caught as CatsApiError).message).toBe('mentions are not allowed')
  })
})