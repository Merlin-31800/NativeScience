import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  buildGroupContextWindow,
  serializeGroupContextWindow,
  truncateMessageForContext,
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_CONTEXT_MAX_MESSAGE_CHARS,
  type GroupContextMessage,
} from '../../src/main/cats/groupContextWindow'
import { CatsHostMetaStore } from '../../src/main/cats/CatsHostMetaStore'
import {
  CatsGroupRelayService,
  type CatsApiClient,
  type CatsApiClientRequest,
  type CatsApiClientResponse,
} from '../../src/main/cats/CatsGroupRelayService'

function roomMessage(
  id: string,
  body: string,
  senderCatId = 'cat-user',
  extra: Partial<GroupContextMessage> = {}
): GroupContextMessage {
  return {
    message_id: id,
    group_id: 'grp-rel2',
    sender_cat_id: senderCatId,
    sender_role: senderCatId === 'cat-user' ? 'user' : 'cat',
    body,
    created_at: '2026-12-19T00:00:00.000Z',
    ...extra,
  }
}

describe('Batch REL-2: groupContextWindow (Orca 40-message / incremental / 16K / 24KB)', () => {
  it('keeps only the most recent 40 room messages', () => {
    const messages = Array.from({ length: 45 }, (_, i) => roomMessage(`m-${i}`, `body-${i}`))
    const window = buildGroupContextWindow({ messages })
    expect(window).toHaveLength(40)
    expect(window[0].message_id).toBe('m-5')
    expect(window[window.length - 1].message_id).toBe('m-44')
  })

  it('takes only messages after the Cat last own reply (and skips its own reply)', () => {
    const messages = [
      roomMessage('m-1', 'hello', 'cat-user'),
      roomMessage('m-2', 'CatA previous answer', 'cat-a'),
      roomMessage('m-3', 'follow up', 'cat-user'),
      roomMessage('m-4', 'CatB previous answer', 'cat-b'),
      roomMessage('m-5', '@CatA please check', 'cat-user'),
    ]

    const catAWindow = buildGroupContextWindow({ messages, catId: 'cat-a' })
    expect(catAWindow.map(m => m.message_id)).toEqual(['m-3', 'm-4', 'm-5'])
    // Own prior reply is never fed back.
    expect(catAWindow.some(m => m.message_id === 'm-2')).toBe(false)

    const catBWindow = buildGroupContextWindow({ messages, catId: 'cat-b' })
    expect(catBWindow.map(m => m.message_id)).toEqual(['m-5'])

    // First visit for a Cat without a prior reply gets the whole window.
    const catCWindow = buildGroupContextWindow({ messages, catId: 'cat-c' })
    expect(catCWindow.map(m => m.message_id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5'])
  })

  it('truncates a >16,000-char message while preserving the @mention neighborhood', () => {
    const mention = '@CatBeta please review this'
    const body = 'a'.repeat(20_000) + mention + 'b'.repeat(8_000)
    const result = truncateMessageForContext(body)
    expect(result.truncated).toBe(true)
    expect(result.body.length).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_MESSAGE_CHARS)
    expect(result.body).toContain('@CatBeta')
    expect(result.body).toContain('...[truncated]')

    const window = buildGroupContextWindow({
      messages: [roomMessage('m-long', body, 'cat-user')],
    })
    expect(window).toHaveLength(1)
    expect(window[0].truncated).toBe(true)
    expect(String(window[0].body).length).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_MESSAGE_CHARS)
    expect(String(window[0].body)).toContain('@CatBeta')
  })

  it('truncates a >16,000-char message without mentions and keeps the marker', () => {
    const body = 'x'.repeat(20_000)
    const result = truncateMessageForContext(body)
    expect(result.truncated).toBe(true)
    expect(result.body.length).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_MESSAGE_CHARS)
    expect(result.body.endsWith('...[truncated]')).toBe(true)
  })

  it('drops oldest messages until the JSON context is <= 24,000 UTF-8 bytes', () => {
    const messages = Array.from({ length: 30 }, (_, i) =>
      roomMessage(`m-${i}`, `message-${i}-` + 'x'.repeat(1_900), 'cat-user')
    )
    const window = buildGroupContextWindow({ messages, catId: 'cat-a' })
    expect(window.length).toBeGreaterThan(0)
    expect(window.length).toBeLessThan(30)
    // Newest message is always preserved, oldest are dropped first.
    expect(window[window.length - 1].message_id).toBe('m-29')
    expect(window[0].message_id).not.toBe('m-0')
    const serialized = serializeGroupContextWindow(window)
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(GROUP_CONTEXT_MAX_BYTES)
    // Contiguous suffix of the original room history.
    const firstIndex = Number(String(window[0].message_id).slice(2))
    expect(window.map(m => m.message_id)).toEqual(
      Array.from({ length: window.length }, (_, i) => `m-${firstIndex + i}`)
    )
  })

  it('enforces the 24KB cap using UTF-8 bytes for multibyte (Chinese) bodies', () => {
    const messages = Array.from({ length: 20 }, (_, i) =>
      roomMessage(`cn-${i}`, `消息-${i}-` + '中'.repeat(1_000), 'cat-user')
    )
    const window = buildGroupContextWindow({ messages })
    expect(window.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(JSON.stringify(window), 'utf8')).toBeLessThanOrEqual(
      GROUP_CONTEXT_MAX_BYTES
    )
    expect(window[window.length - 1].message_id).toBe('cn-19')
  })
})

describe('Batch REL-2: CatsGroupRelayService room context integration', () => {
  let tempDir: string
  let store: CatsHostMetaStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cats-rel2-context-'))
    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    store.setGroupRelayPrefs({ group_id: 'grp-rel2', relay_mode: 'mentions_only', max_steps: 4 })
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('uses the per-Cat incremental JSON window from group history and keeps relay gates intact', async () => {
    const prompts: string[] = []
    const history: GroupContextMessage[] = [
      roomMessage('hist-1', 'old human message', 'cat-user'),
      roomMessage('hist-2', 'CatA already answered earlier', 'cat-a'),
      roomMessage('hist-3', 'new human follow up @CatA', 'cat-user'),
    ]
    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-rel2') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-rel2', state: 'active' },
              members: [{ cat_id: 'cat-a', state: 'active' }],
              messages: history,
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: { items: [{ cat_id: 'cat-a', display_name: 'CatA', state: 'active' }] } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/cat-a/chat') {
          prompts.push(String((req.body as { content?: string })?.content ?? ''))
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: 'CatA fresh reply', status: 'completed' },
              run: { run_id: 'run-1', status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/groups/grp-rel2/messages') {
          return {
            ok: true,
            status: 200,
            data: { message: { message_id: 'msg-new-1' } } as T,
          }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })
    const turn = await service.startMentionsTurn({
      groupId: 'grp-rel2',
      triggerMessageId: 'hist-3',
      messageText: 'new human follow up @CatA',
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    // Safety gate MAX_RELAY_STEPS=8 remains enforced.
    expect(done?.max_steps).toBeLessThanOrEqual(8)
    expect(prompts.length).toBeGreaterThanOrEqual(1)
    // The incremental window starts after CatA's last own reply.
    expect(prompts[0]).toContain('new human follow up @CatA')
    expect(prompts[0]).not.toContain('CatA already answered earlier')
    expect(prompts[0]).toContain('"message_id":"hist-3"')
    service.dispose()
  })
})