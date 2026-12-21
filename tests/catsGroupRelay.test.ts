import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { CatsHostMetaStore } from '../src/main/cats/CatsHostMetaStore'
import {
  CatsGroupRelayService,
  resolveMentionsFromText,
  type CatsApiClient,
  type CatsApiClientRequest,
  type CatsApiClientResponse,
} from '../src/main/cats/CatsGroupRelayService'

describe('CatsGroupRelayService (P2-3a Mentions-only GroupTurn FSM)', () => {
  let tempDir: string
  let store: CatsHostMetaStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cats-group-relay-test-'))
    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    for (const groupId of [
      'grp-1', 'grp-all', 'grp-all-cancel', 'grp-backoff', 'grp-budget', 'grp-cancel',
      'grp-events', 'grp-f3-crash-prep', 'grp-f3-journal', 'grp-f3-posted', 'grp-f3-post-fail',
      'grp-f3-race', 'grp-f3-restart', 'grp-mig', 'grp-p1-fallback', 'grp-p1-many-mentions',
      'grp-p1-merge', 'grp-p1-only', 'grp-p4-human-sender', 'grp-p7-metrics',
      'grp-p7-long-default', 'grp-p7-long-explicit', 'grp-throw', 'grp-wake',
    ]) {
      store.setGroupRelayPrefs({ group_id: groupId, relay_mode: 'all_bots', max_steps: 4 })
    }
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('resolves @display_name and @cat_id mentions in order, deduplicated, and capped at maxSteps <= 4', () => {
    const members = [
      { cat_id: 'cat-1', display_name: 'Nova', state: 'active' },
      { cat_id: 'cat-2', display_name: 'Coder', state: 'active' },
      { cat_id: 'cat-3', display_name: 'Reviewer', state: 'active' },
      { cat_id: 'cat-4', display_name: 'Tidy', state: 'active' },
      { cat_id: 'cat-5', display_name: 'Spark', state: 'active' },
    ]
    const resolved = resolveMentionsFromText(
      'Hey @Coder, @cat-1, @Nova again, @Reviewer, @cat-4, and @Spark please check.',
      members,
      4
    )
    expect(resolved).toEqual(['cat-2', 'cat-1', 'cat-3', 'cat-4'])

    const capped = resolveMentionsFromText('@Nova @Coder @Reviewer', members, 2)
    expect(capped).toEqual(['cat-1', 'cat-2'])
  })

  it('ignores quoted reply headers and treats CJK characters as valid mention boundaries (G1-3/G1-6)', () => {
    const members = [
      { cat_id: 'cat-1', display_name: 'Nova', state: 'active' },
      { cat_id: 'cat-2', display_name: 'Coder', state: 'active' },
      { cat_id: 'cat-3', display_name: 'Reviewer', state: 'active' },
    ]
    // G1-3: a mention inside the quoted header must not wake its target.
    expect(
      resolveMentionsFromText('  [Replying to @Coder] @Reviewer ok', members, 4)
    ).toEqual(['cat-3'])
    expect(
      resolveMentionsFromText('  [Replying to Nova] [Replying to Coder] @Nova ok', members, 4)
    ).toEqual(['cat-1'])
    // G1-6: no whitespace between display_name and Chinese follow-up text.
    expect(resolveMentionsFromText('@Coder请处理这个任务', members, 4)).toEqual(['cat-2'])
    expect(resolveMentionsFromText('请@Reviewer检查一下', members, 4)).toEqual(['cat-3'])
  })

  it('executes mentioned Cats sequentially with bounded per-edge rework, no new turns, and trigger_message_id idempotency', async () => {
    const chatCalls: string[] = []
    const postedBodies: Array<{ sender: string; body: string; broadcast?: boolean }> = []

    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-1') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-1', state: 'active' },
              members: [
                { cat_id: 'cat-1', state: 'active' },
                { cat_id: 'cat-2', state: 'active' },
                { cat_id: 'cat-3', state: 'paused' },
              ],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: {
              items: [
                { cat_id: 'cat-1', display_name: 'Nova', state: 'active' },
                { cat_id: 'cat-2', display_name: 'Coder', state: 'active' },
                { cat_id: 'cat-3', display_name: 'Reviewer', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/chat')) {
          const catId = req.path.split('/')[3]
          chatCalls.push(catId)
          // Bot reply deliberately mentions @Coder / @Nova to verify anti-recursion!
          const reply = catId === 'cat-1' ? 'Hi @Coder, your turn!' : 'Done @Nova!'
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: reply, status: 'completed' },
              run: { run_id: `run-${catId}`, status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/groups/grp-1/messages') {
          const body = req.body as { sender_cat_id: string; body: string; broadcast?: boolean }
          postedBodies.push({ sender: body.sender_cat_id, body: body.body, broadcast: body.broadcast })
          return { ok: true, status: 200, data: { message: { message_id: `msg-${postedBodies.length}` } } as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    service.setPrefs({ group_id: 'grp-1', relay_mode: 'mentions_only', max_steps: 4 })

    const turn = await service.startMentionsTurn({
      groupId: 'grp-1',
      triggerMessageId: 'msg-human-1',
      messageText: '@Nova and @cat-2 and @Reviewer please review',
    })

    expect(turn.target_cat_ids).toEqual(['cat-1', 'cat-2'])
    const completed = await service.waitForTurn(turn.turn_id)
    expect(completed?.status).toBe('completed')
    expect(completed?.current_step).toBe(4)

    // Bot replies mentioning each other now chain within the SAME turn (bounded by
    // MAX_PER_CAT_VISITS=2 and maxSteps=4), but still never spawn a new relay turn.
    expect(chatCalls).toEqual(['cat-1', 'cat-2', 'cat-2', 'cat-1'])
    // F1: write-back now shape-defuses ASCII @handles even when they are display names,
    // so both bot replies are posted with U+200B inserted after '@'.
    // §3.2-1: wire payload carries exactly {sender_cat_id, body, broadcast:false} (no mentions, no parent).
    expect(postedBodies).toEqual([
      { sender: 'cat-1', body: 'Hi @\u200BCoder, your turn!', broadcast: false },
      { sender: 'cat-2', body: 'Done @\u200BNova!', broadcast: false },
      { sender: 'cat-2', body: 'Done @\u200BNova!', broadcast: false },
      { sender: 'cat-1', body: 'Hi @\u200BCoder, your turn!', broadcast: false },
    ])
    expect(service.listTurns('grp-1')).toHaveLength(1)

    // R-03: duplicate trigger_message_id with the same text returns the existing turn without re-running.
    const dup = await service.startMentionsTurn({
      groupId: 'grp-1',
      triggerMessageId: 'msg-human-1',
      messageText: '@Nova and @cat-2 and @Reviewer please review',
    })
    expect(dup.turn_id).toBe(turn.turn_id)
    expect(chatCalls).toEqual(['cat-1', 'cat-2', 'cat-2', 'cat-1'])
    // R-03 sub-case: same trigger with a different non-empty messageText is a conflict.
    await expect(
      service.startMentionsTurn({
        groupId: 'grp-1',
        triggerMessageId: 'msg-human-1',
        messageText: '@Nova and @cat-2',
      })
    ).rejects.toMatchObject({ code: 'group_operation_conflict' })
    expect(chatCalls).toEqual(['cat-1', 'cat-2', 'cat-2', 'cat-1'])
    service.dispose()
  })

  it('cancelTurn increments cancel_epoch and stops remaining Cats immediately', async () => {
    const chatCalls: string[] = []
    let releaseFirstCat!: () => void
    const firstCatStarted = new Promise<void>(resolve => {
      releaseFirstCat = resolve
    })

    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-cancel') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-cancel', state: 'active' },
              members: [
                { cat_id: 'cat-1', state: 'active' },
                { cat_id: 'cat-2', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: {
              items: [
                { cat_id: 'cat-1', display_name: 'Nova', state: 'active' },
                { cat_id: 'cat-2', display_name: 'Coder', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/chat')) {
          const catId = req.path.split('/')[3]
          chatCalls.push(catId)
          if (catId === 'cat-1') {
            releaseFirstCat()
            return {
              ok: true,
              status: 200,
              data: {
                assistant_message: { content: '', status: 'streaming' },
                run: { run_id: 'run-slow-1', status: 'running' },
              } as T,
            }
          }
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: 'Should not run', status: 'completed' },
              run: { run_id: 'run-2', status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'GET' && req.path.endsWith('/chat/messages')) {
          return {
            ok: true,
            status: 200,
            data: {
              active_run: { run_id: 'run-slow-1', status: 'running' },
              messages: [],
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/cancel')) {
          return { ok: true, status: 200, data: {} as T }
        }
        return { ok: true, status: 200, data: {} as T }
      },
    }

    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 20 })
    const turn = await service.startMentionsTurn({
      groupId: 'grp-cancel',
      triggerMessageId: 'msg-cancel-1',
      messageText: '@Nova @Coder please check',
    })

    await firstCatStarted
    const cancelled = service.cancelTurn(turn.turn_id)
    expect(cancelled?.status).toBe('cancelled')
    expect(cancelled?.cancel_epoch).toBe(1)

    const finalTurn = await service.waitForTurn(turn.turn_id)
    expect(finalTurn?.status).toBe('cancelled')
    expect(finalTurn?.cancel_epoch).toBe(1)
    expect(chatCalls).toEqual(['cat-1'])
    service.dispose()
  })

  it('all_bots sequentially dispatches active members up to max_steps without recursion', async () => {
    const chatCalls: string[] = []
    const postedBodies: Array<{ sender: string; body: string; broadcast?: boolean }> = []

    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-all') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-all', state: 'active' },
              members: [
                { cat_id: 'cat-1', state: 'active' },
                { cat_id: 'cat-2', state: 'paused' },
                { cat_id: 'cat-3', state: 'active' },
                { cat_id: 'cat-4', state: 'active' },
                { cat_id: 'cat-5', state: 'active' },
                { cat_id: 'cat-6', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: {
              items: [
                { cat_id: 'cat-1', display_name: 'Nova', state: 'active' },
                { cat_id: 'cat-2', display_name: 'Paused', state: 'active' },
                { cat_id: 'cat-3', display_name: 'Coder', state: 'active' },
                { cat_id: 'cat-4', display_name: 'Reviewer', state: 'active' },
                { cat_id: 'cat-5', display_name: 'Tidy', state: 'active' },
                { cat_id: 'cat-6', display_name: 'Spark', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/chat')) {
          const catId = req.path.split('/')[3]
          chatCalls.push(catId)
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: `Reply from ${catId} @Spark`, status: 'completed' },
              run: { run_id: `run-${catId}`, status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/groups/grp-all/messages') {
          const body = req.body as { sender_cat_id: string; body: string; broadcast?: boolean }
          postedBodies.push({ sender: body.sender_cat_id, body: body.body, broadcast: body.broadcast })
          return { ok: true, status: 200, data: { message: { message_id: `msg-${postedBodies.length}` } } as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    const prefs = service.setPrefs({ group_id: 'grp-all', relay_mode: 'all_bots', max_steps: 4 })
    expect(prefs.relay_mode).toBe('all_bots')

    const turn = await service.startGroupTurn({
      groupId: 'grp-all',
      triggerMessageId: 'msg-all-1',
      messageText: 'Everyone please share your thoughts.',
      maxSteps: 10, // Capped at 8
    })

    expect(turn.relay_mode).toBe('all_bots')
    expect(turn.max_steps).toBe(8)
    expect(turn.target_cat_ids).toEqual(['cat-1', 'cat-3', 'cat-4', 'cat-5', 'cat-6'])

    const completed = await service.waitForTurn(turn.turn_id)
    expect(completed?.status).toBe('completed')
    expect(completed?.current_step).toBe(5)
    expect(chatCalls).toEqual(['cat-1', 'cat-3', 'cat-4', 'cat-5', 'cat-6'])
    expect(postedBodies).toHaveLength(5)
    expect(service.listTurns('grp-all')).toHaveLength(1)
    service.dispose()
  })

  it('halts remaining Cats with budget_exceeded when token_budget is exhausted', async () => {
    const chatCalls: string[] = []

    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-budget') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-budget', state: 'active' },
              members: [
                { cat_id: 'cat-1', state: 'active' },
                { cat_id: 'cat-2', state: 'active' },
                { cat_id: 'cat-3', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: {
              items: [
                { cat_id: 'cat-1', display_name: 'Nova', state: 'active' },
                { cat_id: 'cat-2', display_name: 'Coder', state: 'active' },
                { cat_id: 'cat-3', display_name: 'Reviewer', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/chat')) {
          const catId = req.path.split('/')[3]
          chatCalls.push(catId)
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: `Ack from ${catId}`, status: 'completed' },
              run: { run_id: `run-${catId}`, status: 'completed', usage: { total_tokens: 60 } },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/groups/grp-budget/messages') {
          return { ok: true, status: 200, data: { message: { message_id: `msg-${chatCalls.length}` } } as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    service.setPrefs({ group_id: 'grp-budget', relay_mode: 'all_bots', max_steps: 4, token_budget: 100 })

    const turn = await service.startGroupTurn({
      groupId: 'grp-budget',
      triggerMessageId: 'msg-budget-1',
      messageText: 'Discuss budget',
    })

    const finished = await service.waitForTurn(turn.turn_id)
    expect(finished?.status).toBe('budget_exceeded')
    expect(finished?.current_step).toBe(2)
    expect(finished?.tokens_used).toBe(120)
    expect(finished?.token_budget).toBe(100)
    expect(chatCalls).toEqual(['cat-1', 'cat-2'])
    service.dispose()
  })

  it('cancelTurn mid-turn in all_bots mode stops remaining Cats', async () => {
    const chatCalls: string[] = []
    let releaseFirstCat!: () => void
    const firstCatStarted = new Promise<void>(resolve => {
      releaseFirstCat = resolve
    })

    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-all-cancel') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-all-cancel', state: 'active' },
              members: [
                { cat_id: 'cat-1', state: 'active' },
                { cat_id: 'cat-2', state: 'active' },
                { cat_id: 'cat-3', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: {
              items: [
                { cat_id: 'cat-1', display_name: 'Nova', state: 'active' },
                { cat_id: 'cat-2', display_name: 'Coder', state: 'active' },
                { cat_id: 'cat-3', display_name: 'Reviewer', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/chat')) {
          const catId = req.path.split('/')[3]
          chatCalls.push(catId)
          if (catId === 'cat-1') {
            releaseFirstCat()
            return {
              ok: true,
              status: 200,
              data: {
                assistant_message: { content: '', status: 'streaming' },
                run: { run_id: 'run-all-slow', status: 'running' },
              } as T,
            }
          }
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: 'Should not run', status: 'completed' },
              run: { run_id: `run-${catId}`, status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'GET' && req.path.endsWith('/chat/messages')) {
          return {
            ok: true,
            status: 200,
            data: {
              active_run: { run_id: 'run-all-slow', status: 'running' },
              messages: [],
            } as T,
          }
        }
        return { ok: true, status: 200, data: {} as T }
      },
    }

    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 20 })
    const turn = await service.startGroupTurn({
      groupId: 'grp-all-cancel',
      triggerMessageId: 'msg-all-cancel-1',
      messageText: 'All bots respond',
      relayMode: 'all_bots',
    })

    await firstCatStarted
    const cancelled = service.cancelTurn(turn.turn_id)
    expect(cancelled?.status).toBe('cancelled')

    const finalTurn = await service.waitForTurn(turn.turn_id)
    expect(finalTurn?.status).toBe('cancelled')
    expect(chatCalls).toEqual(['cat-1'])
    service.dispose()
  })

  it('polls immediately then backs off 10ms → 20ms → 40ms → 80ms cap', async () => {
    const pollTimes: number[] = []
    let postReturnedAt = 0
    let pollCount = 0

    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-backoff') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-backoff', state: 'active' },
              members: [{ cat_id: 'cat-1', state: 'active' }],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: { items: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }] } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/cat-1/chat') {
          postReturnedAt = performance.now()
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: '', status: 'streaming' },
              run: { run_id: 'run-backoff', status: 'running' },
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats/cat-1/chat/messages') {
          pollCount += 1
          pollTimes.push(performance.now())
          if (pollCount < 6) {
            return {
              ok: true,
              status: 200,
              data: { active_run: { run_id: 'run-backoff', status: 'running' }, messages: [] } as T,
            }
          }
          return {
            ok: true,
            status: 200,
            data: {
              active_run: null,
              messages: [
                { role: 'assistant', run_id: 'run-backoff', status: 'completed', content: 'done after backoff' },
              ],
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/messages')) {
          return { ok: true, status: 200, data: { message: { message_id: 'msg-backoff' } } as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const service = new CatsGroupRelayService({ metaStore: store, apiClient })
    const turn = await service.startGroupTurn({
      groupId: 'grp-backoff',
      triggerMessageId: 'msg-backoff-1',
      messageText: 'Nova please answer',
      relayMode: 'all_bots',
    })
    const finished = await service.waitForTurn(turn.turn_id)

    expect(finished?.status).toBe('completed')
    expect(finished?.current_step).toBe(1)
    expect(pollCount).toBe(6)
    const firstDelay = pollTimes[0] - postReturnedAt
    const secondDelay = pollTimes[1] - pollTimes[0]
    const thirdDelay = pollTimes[2] - pollTimes[1]
    const fourthDelay = pollTimes[3] - pollTimes[2]
    const fifthDelay = pollTimes[4] - pollTimes[3]
    // First poll is immediate (no fixed 25ms sleep); then 10ms, 20ms, 40ms, and 80ms cap.
    expect(firstDelay).toBeGreaterThanOrEqual(0)
    expect(firstDelay).toBeLessThan(50)
    expect(secondDelay).toBeGreaterThanOrEqual(5)
    expect(secondDelay).toBeLessThan(45)
    expect(thirdDelay).toBeGreaterThanOrEqual(12)
    expect(thirdDelay).toBeLessThan(70)
    expect(fourthDelay).toBeGreaterThanOrEqual(25)
    expect(fourthDelay).toBeLessThan(110)
    expect(fifthDelay).toBeGreaterThanOrEqual(55)
    expect(fifthDelay).toBeLessThan(180)
    service.dispose()
  })

  it('cancelTurn wakes a sleeping poll immediately without waiting for the backoff timer', async () => {
    let signalPostReturned!: () => void
    const postReturned = new Promise<void>(resolve => {
      signalPostReturned = resolve
    })
    let pollCalls = 0

    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-wake') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-wake', state: 'active' },
              members: [{ cat_id: 'cat-1', state: 'active' }],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: { items: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }] } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/cat-1/chat') {
          signalPostReturned()
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: '', status: 'streaming' },
              run: { run_id: 'run-wake', status: 'running' },
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats/cat-1/chat/messages') {
          pollCalls += 1
          return {
            ok: true,
            status: 200,
            data: { active_run: { run_id: 'run-wake', status: 'running' }, messages: [] } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/cancel')) {
          return { ok: true, status: 200, data: {} as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient,
      pollIntervalMs: 800,
      maxPollIntervalMs: 800,
    })
    const turn = await service.startGroupTurn({
      groupId: 'grp-wake',
      triggerMessageId: 'msg-wake-1',
      messageText: 'Nova please answer',
      relayMode: 'all_bots',
    })
    await postReturned
    // First poll is immediate; the awaited run is still active, so the next poll sleeps for 800ms.
    await new Promise<void>(resolve => setTimeout(resolve, 40))
    expect(pollCalls).toBe(1)

    const cancelAt = performance.now()
    service.cancelTurn(turn.turn_id)
    const finalTurn = await service.waitForTurn(turn.turn_id)
    const wakeMs = performance.now() - cancelAt

    expect(finalTurn?.status).toBe('cancelled')
    expect(pollCalls).toBe(1)
    expect(wakeMs).toBeLessThan(250)
    service.dispose()
  })

  it('migrates legacy group_turns table missing token_budget and tokens_used columns', async () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'cats-group-relay-legacy-'))
    try {
      const { createRequire } = await import('node:module')
      const req = createRequire(import.meta.url)
      const dbPath = join(legacyDir, 'host_meta.db')
      try {
        const SQLite = req('better-sqlite3') as new (file: string) => { exec(sql: string): void; close(): void }
        const db = new SQLite(dbPath)
        db.exec(`
          CREATE TABLE group_turns (
            turn_id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            trigger_message_id TEXT NOT NULL UNIQUE,
            relay_mode TEXT NOT NULL,
            member_snapshot_json TEXT NOT NULL,
            target_cat_ids_json TEXT NOT NULL,
            current_step INTEGER NOT NULL DEFAULT 0,
            max_steps INTEGER NOT NULL DEFAULT 4,
            cancel_epoch INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            error TEXT,
            deadline_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `)
        db.close()
      } catch {
        const { DatabaseSync } = req('node:sqlite') as {
          DatabaseSync: new (file: string) => { exec(sql: string): void; close(): void }
        }
        const db = new DatabaseSync(dbPath)
        db.exec(`
          CREATE TABLE group_turns (
            turn_id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            trigger_message_id TEXT NOT NULL UNIQUE,
            relay_mode TEXT NOT NULL,
            member_snapshot_json TEXT NOT NULL,
            target_cat_ids_json TEXT NOT NULL,
            current_step INTEGER NOT NULL DEFAULT 0,
            max_steps INTEGER NOT NULL DEFAULT 4,
            cancel_epoch INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            error TEXT,
            deadline_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `)
        db.close()
      }

      const migratedStore = new CatsHostMetaStore({ dataDir: legacyDir })
      migratedStore.init()
      const { turn, created } = migratedStore.createGroupTurnIfAbsent({
        turnId: 'turn-mig-1',
        groupId: 'grp-mig',
        triggerMessageId: 'msg-mig-1',
        relayMode: 'all_bots',
        memberSnapshot: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }],
        targetCatIds: ['cat-1'],
        maxSteps: 4,
        tokenBudget: 500,
        status: 'running',
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      })
      expect(created).toBe(true)
      expect(turn.token_budget).toBe(500)
      expect(turn.tokens_used).toBe(0)
      const fetched = migratedStore.getGroupTurn('turn-mig-1')
      expect(fetched?.token_budget).toBe(500)
      expect(fetched?.tokens_used).toBe(0)
      migratedStore.close()
    } finally {
      rmSync(legacyDir, { recursive: true, force: true })
    }
  })

  it('pushes GroupTurn state transitions through onTurnUpdated from creation through step progress to completion', async () => {
    const events: Array<{
      turn_id: string
      group_id: string
      status: string
      current_step: number
    }> = []
    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-events') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-events', state: 'active' },
              members: [
                { cat_id: 'cat-1', state: 'active' },
                { cat_id: 'cat-2', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: {
              items: [
                { cat_id: 'cat-1', display_name: 'Nova', state: 'active' },
                { cat_id: 'cat-2', display_name: 'Coder', state: 'active' },
              ],
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/chat')) {
          const catId = req.path.split('/')[3]
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: `reply-${catId}`, status: 'completed' },
              run: { run_id: `run-${catId}`, status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/groups/grp-events/messages') {
          return { ok: true, status: 200, data: { message: { message_id: 'posted-1' } } as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient,
      pollIntervalMs: 10,
      onTurnUpdated: turn => {
        events.push({
          turn_id: turn.turn_id,
          group_id: turn.group_id,
          status: turn.status,
          current_step: turn.current_step,
        })
      },
    })

    const turn = await service.startGroupTurn({
      groupId: 'grp-events',
      triggerMessageId: 'msg-events-1',
      messageText: 'please review',
      relayMode: 'all_bots',
      maxSteps: 2,
    })
    const completed = await service.waitForTurn(turn.turn_id)

    expect(completed?.status).toBe('completed')
    expect(events.length).toBeGreaterThanOrEqual(4)
    expect(events[0]).toEqual({
      turn_id: turn.turn_id,
      group_id: 'grp-events',
      status: 'running',
      current_step: 0,
    })
    expect(events.map(item => item.current_step)).toEqual([0, 1, 2, 2])
    expect(events[events.length - 1]).toMatchObject({
      turn_id: turn.turn_id,
      group_id: 'grp-events',
      status: 'completed',
      current_step: 2,
    })
    expect(events.every(item => item.turn_id === turn.turn_id && item.group_id === 'grp-events')).toBe(true)
    service.dispose()
  })

  it('emits cancelled via onTurnUpdated and isolates callback exceptions from relay state machine', async () => {
    let releaseChat: (() => void) | null = null
    const chatGate = new Promise<void>(resolve => {
      releaseChat = resolve
    })
    let markChatStarted: (() => void) | null = null
    const chatStarted = new Promise<void>(resolve => {
      markChatStarted = resolve
    })
    const cancelledEvents: Array<{ turn_id: string; status: string }> = []
    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-cancel') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-cancel', state: 'active' },
              members: [{ cat_id: 'cat-1', state: 'active' }],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: { items: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }] } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/cat-1/chat') {
          markChatStarted?.()
          await chatGate
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: 'late', status: 'completed' },
              run: { run_id: 'run-late', status: 'running' },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/cancel')) {
          return { ok: true, status: 200, data: {} as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient,
      pollIntervalMs: 10,
      onTurnUpdated: turn => {
        cancelledEvents.push({ turn_id: turn.turn_id, status: turn.status })
      },
    })

    const turn = await service.startGroupTurn({
      groupId: 'grp-cancel',
      triggerMessageId: 'msg-cancel-1',
      messageText: 'cancel me',
      relayMode: 'all_bots',
    })
    await chatStarted
    const cancelled = service.cancelTurn(turn.turn_id)
    expect(cancelled?.status).toBe('cancelled')
    releaseChat?.()
    const finalTurn = await service.waitForTurn(turn.turn_id)
    expect(finalTurn?.status).toBe('cancelled')
    expect(cancelledEvents.some(item => item.turn_id === turn.turn_id && item.status === 'cancelled')).toBe(true)
    expect(cancelledEvents[cancelledEvents.length - 1]).toEqual({
      turn_id: turn.turn_id,
      status: 'cancelled',
    })
    service.dispose()

    // A throwing listener must never break completion of a subsequent turn.
    const throwingApiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-throw') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-throw', state: 'active' },
              members: [{ cat_id: 'cat-1', state: 'active' }],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: { items: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }] } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/chat')) {
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: 'ok', status: 'completed' },
              run: { run_id: 'run-ok', status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/messages')) {
          return { ok: true, status: 200, data: { message: { message_id: 'posted-throw' } } as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }
    const throwingService = new CatsGroupRelayService({
      metaStore: store,
      apiClient: throwingApiClient,
      pollIntervalMs: 10,
      onTurnUpdated: () => {
        throw new Error('renderer gone')
      },
    })
    const throwTurn = await throwingService.startGroupTurn({
      groupId: 'grp-throw',
      triggerMessageId: 'msg-throw-1',
      messageText: 'still complete',
      relayMode: 'all_bots',
    })
    const throwCompleted = await throwingService.waitForTurn(throwTurn.turn_id)
    expect(throwCompleted?.status).toBe('completed')
    throwingService.dispose()
  })
})

describe('CatsGroupRelayService · P1 mentions_only dual-source resolution (input.mentions + @text)', () => {
  let tempDir: string
  let store: CatsHostMetaStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cats-group-relay-p1-'))
    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    for (const groupId of [
      'grp-1', 'grp-all', 'grp-all-cancel', 'grp-backoff', 'grp-budget', 'grp-cancel',
      'grp-events', 'grp-f3-crash-prep', 'grp-f3-journal', 'grp-f3-posted', 'grp-f3-post-fail',
      'grp-f3-race', 'grp-f3-restart', 'grp-mig', 'grp-p1-fallback', 'grp-p1-many-mentions',
      'grp-p1-merge', 'grp-p1-only', 'grp-p4-human-sender', 'grp-p7-metrics',
      'grp-p7-long-default', 'grp-p7-long-explicit', 'grp-throw', 'grp-wake',
    ]) {
      store.setGroupRelayPrefs({ group_id: groupId, relay_mode: 'all_bots', max_steps: 4 })
    }
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function makeApi(
    groupId: string,
    members: Array<{ cat_id: string; state?: string }>,
    cats: Array<{ cat_id: string; display_name: string; state?: string }>
  ): { apiClient: CatsApiClient; chatCalls: string[] } {
    const chatCalls: string[] = []
    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === `/api/cats/groups/${groupId}`) {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: groupId, state: 'active' },
              members: members.map(m => ({ cat_id: m.cat_id, state: m.state ?? 'active' })),
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: {
              items: cats.map(c => ({ cat_id: c.cat_id, display_name: c.display_name, state: c.state ?? 'active' })),
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/chat')) {
          const catId = req.path.split('/')[3]
          chatCalls.push(catId)
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: '', status: 'completed' },
              run: { run_id: `run-${catId}`, status: 'completed' },
            } as T,
          }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }
    return { apiClient, chatCalls }
  }

  it('resolves targets from input.mentions alone when the body has no @, excluding senderCatId', async () => {
    const { apiClient, chatCalls } = makeApi(
      'grp-p1-only',
      [{ cat_id: 'cat-1' }, { cat_id: 'cat-2' }, { cat_id: 'cat-3' }],
      [
        { cat_id: 'cat-1', display_name: 'Nova' },
        { cat_id: 'cat-2', display_name: 'Coder' },
        { cat_id: 'cat-3', display_name: 'Reviewer' },
      ]
    )
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    service.setPrefs({ group_id: 'grp-p1-only', relay_mode: 'mentions_only', max_steps: 4 })

    const turn = await service.startMentionsTurn({
      groupId: 'grp-p1-only',
      triggerMessageId: 'msg-p1-only-1',
      messageText: 'please take a look',
      senderCatId: 'cat-1',
      mentions: ['@cat-1', 'Coder', '@Reviewer'],
    })

    expect(turn.relay_mode).toBe('mentions_only')
    expect(turn.target_cat_ids).toEqual(['cat-2', 'cat-3'])

    const completed = await service.waitForTurn(turn.turn_id)
    expect(completed?.status).toBe('completed')
    expect(completed?.current_step).toBe(2)
    expect(chatCalls).toEqual(['cat-2', 'cat-3'])
    service.dispose()
  })

  it('keeps an explicitly @mentioned member for human triggers even if it is the pseudo senderCatId', async () => {
    const { apiClient, chatCalls } = makeApi(
      'grp-p4-human-sender',
      [{ cat_id: 'cat-arch' }, { cat_id: 'cat-coder' }],
      [
        { cat_id: 'cat-arch', display_name: 'Architect' },
        { cat_id: 'cat-coder', display_name: 'Coder' },
      ]
    )
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    service.setPrefs({ group_id: 'grp-p4-human-sender', relay_mode: 'mentions_only', max_steps: 4 })

    // Human composer pseudo sender = cat-coder; explicit @Coder must still be included.
    const humanTurn = await service.startGroupTurn({
      groupId: 'grp-p4-human-sender',
      triggerMessageId: 'msg-p4-human-1',
      messageText: '@Coder please implement this',
      senderCatId: 'cat-coder',
      mentions: ['cat-coder'],
      isHumanTrigger: true,
    })
    expect(humanTurn.target_cat_ids).toEqual(['cat-coder'])
    const humanDone = await service.waitForTurn(humanTurn.turn_id)
    expect(humanDone?.status).toBe('completed')
    expect(humanDone?.current_step).toBe(1)
    expect(chatCalls).toEqual(['cat-coder'])

    // Non-human trigger keeps the existing self-mention exclusion invariant.
    const botTurn = await service.startGroupTurn({
      groupId: 'grp-p4-human-sender',
      triggerMessageId: 'msg-p4-bot-1',
      messageText: 'I mention @Coder (myself)',
      senderCatId: 'cat-coder',
      mentions: ['cat-coder'],
    })
    expect(botTurn.target_cat_ids).toEqual([])
    expect(botTurn.status).toBe('completed')
    expect(chatCalls).toEqual(['cat-coder'])
    service.dispose()
  })

  it('merges input.mentions with inline @ mentions: dedupe, preserve order, exclude sender, and cap at maxSteps', async () => {
    const { apiClient, chatCalls } = makeApi(
      'grp-p1-merge',
      [
        { cat_id: 'cat-1' },
        { cat_id: 'cat-2' },
        { cat_id: 'cat-3' },
        { cat_id: 'cat-4' },
      ],
      [
        { cat_id: 'cat-1', display_name: 'Nova' },
        { cat_id: 'cat-2', display_name: 'Coder' },
        { cat_id: 'cat-3', display_name: 'Reviewer' },
        { cat_id: 'cat-4', display_name: 'Tidy' },
      ]
    )
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    service.setPrefs({ group_id: 'grp-p1-merge', relay_mode: 'mentions_only', max_steps: 4 })

    // Explicit mentions come first (Reviewer, self Nova ignored), then inline @Coder/@Reviewer/@Nova/@Tidy.
    const merged = await service.startGroupTurn({
      groupId: 'grp-p1-merge',
      triggerMessageId: 'msg-p1-merge-1',
      messageText: '@Coder and @Reviewer, cc @Nova @Tidy please review',
      senderCatId: 'cat-1',
      mentions: ['Reviewer', '@cat-1'],
    })
    expect(merged.target_cat_ids).toEqual(['cat-3', 'cat-2', 'cat-4'])
    const mergedDone = await service.waitForTurn(merged.turn_id)
    expect(mergedDone?.status).toBe('completed')
    expect(mergedDone?.current_step).toBe(3)

    // maxSteps=2: self-mention '@Nova' in explicit mentions must NOT consume a relay slot;
    // '@Tidy' is truncated after Reviewer (explicit) + Coder (inline).
    const capped = await service.startGroupTurn({
      groupId: 'grp-p1-merge',
      triggerMessageId: 'msg-p1-merge-2',
      messageText: '@Coder @Tidy',
      senderCatId: 'cat-1',
      mentions: ['@Nova', '@Reviewer'],
      maxSteps: 2,
    })
    expect(capped.max_steps).toBe(2)
    expect(capped.target_cat_ids).toEqual(['cat-3', 'cat-2'])
    const cappedDone = await service.waitForTurn(capped.turn_id)
    expect(cappedDone?.status).toBe('completed')
    expect(cappedDone?.current_step).toBe(2)

    expect(chatCalls).toEqual(['cat-3', 'cat-2', 'cat-4', 'cat-3', 'cat-2'])
    service.dispose()
  })

  it('falls back to inline @ mentions when input.mentions is omitted and ignores unknown explicit tokens', async () => {
    const { apiClient, chatCalls } = makeApi(
      'grp-p1-fallback',
      [{ cat_id: 'cat-1' }, { cat_id: 'cat-2' }],
      [
        { cat_id: 'cat-1', display_name: 'Nova' },
        { cat_id: 'cat-2', display_name: 'Coder' },
      ]
    )
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    service.setPrefs({ group_id: 'grp-p1-fallback', relay_mode: 'mentions_only', max_steps: 4 })

    const turn = await service.startMentionsTurn({
      groupId: 'grp-p1-fallback',
      triggerMessageId: 'msg-p1-fallback-1',
      messageText: '@Coder go',
      senderCatId: 'cat-1',
      mentions: ['ghost-cat'],
    })
    expect(turn.target_cat_ids).toEqual(['cat-2'])
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(chatCalls).toEqual(['cat-2'])
    service.dispose()
  })

  it('mentions_only does not drop targets when >4 unique members are explicitly @mentioned', async () => {
    const { apiClient, chatCalls } = makeApi(
      'grp-p1-many-mentions',
      [
        { cat_id: 'cat-1' },
        { cat_id: 'cat-2' },
        { cat_id: 'cat-3' },
        { cat_id: 'cat-4' },
        { cat_id: 'cat-5' },
        { cat_id: 'cat-6' },
      ],
      [
        { cat_id: 'cat-1', display_name: 'Nova' },
        { cat_id: 'cat-2', display_name: 'Coder' },
        { cat_id: 'cat-3', display_name: 'Reviewer' },
        { cat_id: 'cat-4', display_name: 'Tidy' },
        { cat_id: 'cat-5', display_name: 'Planner' },
        { cat_id: 'cat-6', display_name: 'Tester' },
      ]
    )
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    service.setPrefs({ group_id: 'grp-p1-many-mentions', relay_mode: 'mentions_only', max_steps: 4 })

    const turn = await service.startGroupTurn({
      groupId: 'grp-p1-many-mentions',
      triggerMessageId: 'msg-p1-many-1',
      messageText: '@Coder @Reviewer @Tidy @Planner @Tester please check',
      senderCatId: 'cat-1',
      maxSteps: 4,
    })
    expect(turn.target_cat_ids).toEqual(['cat-2', 'cat-3', 'cat-4', 'cat-5', 'cat-6'])
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(5)
    expect(chatCalls).toEqual(['cat-2', 'cat-3', 'cat-4', 'cat-5', 'cat-6'])
    service.dispose()
  })

  it('relaxes long-step poll cap to 200ms only after 5s and respects explicit maxPollIntervalMs (P2-5)', async () => {
    const runSyntheticLongPoll = async (
      groupId: string,
      triggerMessageId: string,
      completeAfterMs: number,
      options: { maxPollIntervalMs?: number } = {}
    ): Promise<number[]> => {
      const pollTimes: number[] = []
      let chatStartedAt = 0
      const apiClient: CatsApiClient = {
        async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
          if (req.method === 'GET' && req.path === `/api/cats/groups/${groupId}`) {
            return {
              ok: true,
              status: 200,
              data: {
                group: { group_id: groupId, state: 'active' },
                members: [{ cat_id: 'cat-1', state: 'active' }],
              } as T,
            }
          }
          if (req.method === 'GET' && req.path === '/api/cats') {
            return {
              ok: true,
              status: 200,
              data: { items: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }] } as T,
            }
          }
          if (req.method === 'POST' && req.path === '/api/cats/cat-1/chat') {
            chatStartedAt = Date.now()
            return {
              ok: true,
              status: 200,
              data: {
                assistant_message: { content: '', status: 'streaming' },
                run: { run_id: 'run-long-poll', status: 'running' },
              } as T,
            }
          }
          if (req.method === 'GET' && req.path === '/api/cats/cat-1/chat/messages') {
            const elapsed = Date.now() - chatStartedAt
            pollTimes.push(elapsed)
            if (elapsed < completeAfterMs) {
              return {
                ok: true,
                status: 200,
                data: { active_run: { run_id: 'run-long-poll', status: 'running' }, messages: [] } as T,
              }
            }
            return {
              ok: true,
              status: 200,
              data: {
                active_run: null,
                messages: [
                  { role: 'assistant', run_id: 'run-long-poll', status: 'completed', content: 'long task done' },
                ],
              } as T,
            }
          }
          if (req.method === 'GET' && req.path === '/api/cats/cat-1/host-traces') {
            return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
          }
          if (req.method === 'POST' && req.path.endsWith('/messages')) {
            return { ok: true, status: 200, data: { message: { message_id: `msg-${groupId}` } } as T }
          }
          return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
        },
      }

      const service = new CatsGroupRelayService({
        metaStore: store,
        apiClient,
        pollIntervalMs: 10,
        ...options,
      })
      let syntheticNow = 1_700_000_000_000
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => syntheticNow)
      ;(
        service as unknown as {
          waitForPollDelay: (delayMs: number, signal: AbortSignal) => Promise<boolean>
        }
      ).waitForPollDelay = async (delayMs: number) => {
        syntheticNow += delayMs
        return true
      }
      try {
        const turn = await service.startGroupTurn({
          groupId,
          triggerMessageId,
          messageText: 'go',
          relayMode: 'all_bots',
        })
        const done = await service.waitForTurn(turn.turn_id)
        expect(done?.status).toBe('completed')
        return pollTimes
      } finally {
        service.dispose()
        nowSpy.mockRestore()
      }
    }

    const defaultTimes = await runSyntheticLongPoll('grp-p7-long-default', 'msg-p7-long-1', 5300)
    const defaultDiffs = defaultTimes.slice(1).map((time, index) => time - defaultTimes[index])
    expect(defaultTimes[0]).toBe(0)
    expect(defaultDiffs.slice(0, 4)).toEqual([10, 20, 40, 80])
    const beforeFiveSeconds = defaultDiffs.filter((_, index) => defaultTimes[index + 1] <= 5000)
    expect(Math.max(...beforeFiveSeconds)).toBeLessThanOrEqual(80)
    expect(defaultDiffs).toContain(160)
    expect(defaultDiffs).toContain(200)
    expect(Math.max(...defaultDiffs)).toBe(200)

    const explicitTimes = await runSyntheticLongPoll('grp-p7-long-explicit', 'msg-p7-long-2', 5500, {
      maxPollIntervalMs: 50,
    })
    const explicitDiffs = explicitTimes.slice(1).map((time, index) => time - explicitTimes[index])
    expect(Math.max(...explicitDiffs)).toBeLessThanOrEqual(50)
    expect(explicitDiffs).not.toContain(200)
  })

  it('accumulates real host-trace token usage and records per-message step duration (P7 tokens / G1-8)', async () => {
    const postedAt: number[] = []
    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && req.path === '/api/cats/groups/grp-p7-metrics') {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: 'grp-p7-metrics', state: 'active' },
              members: [{ cat_id: 'cat-1', state: 'active' }],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: { items: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }] } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/cat-1/chat') {
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: '', status: 'streaming' },
              run: { run_id: 'run-real-usage', status: 'running' },
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats/cat-1/chat/messages') {
          return {
            ok: true,
            status: 200,
            data: {
              active_run: null,
              messages: [
                {
                  role: 'assistant',
                  run_id: 'run-real-usage',
                  status: 'completed',
                  content: 'real usage reply',
                },
              ],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats/cat-1/host-traces') {
          return {
            ok: true,
            status: 200,
            data: {
              traces: {
                'run-real-usage': {
                  run_id: 'run-real-usage',
                  usage: { input: 1234, output: 321, cacheRead: 900, cacheWrite: 0, requests: 2 },
                },
              },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path.endsWith('/messages')) {
          postedAt.push(Date.now())
          await new Promise(resolve => setTimeout(resolve, 40))
          return { ok: true, status: 200, data: { message: { message_id: 'msg-p7-duration' } } as T }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 10 })
    const turn = await service.startGroupTurn({
      groupId: 'grp-p7-metrics',
      triggerMessageId: 'msg-p7-metrics-1',
      messageText: 'please reply',
      relayMode: 'all_bots',
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    // Real host trace usage wins over the ~ceil(prompt+reply chars / 4) fallback estimate.
    expect(done?.tokens_used).toBe(1555)
    const durations = store.listGroupMessageDurations('grp-p7-metrics')
    expect(Object.keys(durations)).toEqual(['msg-p7-duration'])
    expect(durations['msg-p7-duration']).toBeGreaterThanOrEqual(25)
    expect(durations['msg-p7-duration']).toBeLessThan(2000)
    expect(store.listGroupMessageRuns('grp-p7-metrics')).toEqual({
      'msg-p7-duration': 'run-real-usage',
    })
    expect(postedAt).toHaveLength(1)
    service.dispose()
  })
})

describe('CatsGroupRelayService · F3 durable turn journal and operationId idempotency', () => {
  let tempDir: string
  let store: CatsHostMetaStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cats-group-relay-f3-'))
    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    for (const groupId of [
      'grp-1', 'grp-all', 'grp-all-cancel', 'grp-backoff', 'grp-budget', 'grp-cancel',
      'grp-events', 'grp-f3-crash-prep', 'grp-f3-journal', 'grp-f3-posted', 'grp-f3-post-fail',
      'grp-f3-race', 'grp-f3-restart', 'grp-mig', 'grp-p1-fallback', 'grp-p1-many-mentions',
      'grp-p1-merge', 'grp-p1-only', 'grp-p4-human-sender', 'grp-p7-metrics',
      'grp-p7-long-default', 'grp-p7-long-explicit', 'grp-throw', 'grp-wake',
    ]) {
      store.setGroupRelayPrefs({ group_id: groupId, relay_mode: 'all_bots', max_steps: 4 })
    }
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function makeApi(options?: {
    groupId?: string
    reply?: string
    detailDelayMs?: number
    postFailure?: boolean
  }) {
    const groupId = options?.groupId ?? 'grp-f3'
    const reply = options?.reply ?? 'f3 reply'
    const chatCalls: string[] = []
    const postCalls: Array<{ sender: string; body: string; parent: string | null }> = []
    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        if (req.method === 'GET' && (req.path === `/api/cats/groups/${groupId}` || req.path === '/api/cats')) {
          if (options?.detailDelayMs) {
            await new Promise(resolve => setTimeout(resolve, options.detailDelayMs))
          }
          if (req.path === `/api/cats/groups/${groupId}`) {
            return {
              ok: true,
              status: 200,
              data: {
                group: { group_id: groupId, state: 'active' },
                members: [{ cat_id: 'cat-1', state: 'active' }],
              } as T,
            }
          }
          return {
            ok: true,
            status: 200,
            data: { items: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }] } as T,
          }
        }
        if (req.method === 'POST' && req.path === '/api/cats/cat-1/chat') {
          chatCalls.push('cat-1')
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: reply, status: 'completed' },
              run: { run_id: `run-f3-${chatCalls.length}`, status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path === `/api/cats/groups/${groupId}/messages`) {
          if (options?.postFailure) {
            return {
              ok: false,
              status: 500,
              error: { code: 'internal_error', message: 'group post unavailable' },
            }
          }
          const body = req.body as { sender_cat_id: string; body: string; parent_message_id: string | null }
          postCalls.push({ sender: body.sender_cat_id, body: body.body, parent: body.parent_message_id })
          return {
            ok: true,
            status: 200,
            data: { message: { message_id: `msg-f3-${postCalls.length}` } } as T,
          }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }
    return { apiClient, chatCalls, postCalls }
  }

  it('generates <createdAtMs>-<hex32> operationId and journals the posted step', async () => {
    const api = makeApi({ groupId: 'grp-f3-journal', reply: 'hello journal' })
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const turn = await service.startGroupTurn({
      groupId: 'grp-f3-journal',
      triggerMessageId: 'msg-f3-journal-1',
      messageText: 'hi',
      relayMode: 'all_bots',
      maxSteps: 1,
    })
    expect(turn.turn_id).toMatch(/^\d{13}-[0-9a-f]{32}$/)
    expect(store.getGroupTurnOperationId(turn.turn_id)).toBe(turn.turn_id)
    expect(store.findTurnByOperationId(turn.turn_id)?.turn_id).toBe(turn.turn_id)

    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    const steps = service.getTurnSteps(turn.turn_id)
    expect(steps).toHaveLength(1)
    expect(steps[0]).toMatchObject({
      turn_id: turn.turn_id,
      step_index: 1,
      cat_id: 'cat-1',
      operation_key: `${turn.turn_id}:1:cat-1`,
      state: 'posted',
      run_id: 'run-f3-1',
      reply_text: 'hello journal',
      reply_hash: createHash('sha256').update('hello journal', 'utf8').digest('hex'),
      posted_message_id: 'msg-f3-1',
      error: null,
    })
    // operation_key is derived from step_index + cat_id and matches the dispatch claim key.
    expect(steps[0].operation_key).toBe(`${turn.turn_id}:${steps[0].step_index}:${steps[0].cat_id}`)
    expect(store.claimGroupDispatch(steps[0].operation_key, turn.turn_id, 'cat-1')).toBe(false)
    expect(api.postCalls).toHaveLength(1)
    service.dispose()
  })

  it('returns the same turn for the same operationId across restart without re-dispatching', async () => {
    const api = makeApi({ groupId: 'grp-f3-restart', reply: 'restart reply' })
    const service1 = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const first = await service1.startGroupTurn({
      groupId: 'grp-f3-restart',
      triggerMessageId: 'msg-f3-restart',
      messageText: 'hello',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId: 'op-f3-restart',
    })
    expect(first.turn_id).toBe('op-f3-restart')
    expect((await service1.waitForTurn(first.turn_id))?.status).toBe('completed')
    expect(api.chatCalls).toHaveLength(1)
    expect(api.postCalls).toHaveLength(1)
    service1.dispose()
    store.close()

    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    expect(store.recoverInterruptedGroupTurns()).toBe(0)
    const service2 = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const replaySameTrigger = await service2.startGroupTurn({
      groupId: 'grp-f3-restart',
      triggerMessageId: 'msg-f3-restart',
      messageText: 'hello',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId: 'op-f3-restart',
    })
    expect(replaySameTrigger.turn_id).toBe(first.turn_id)
    const replayDifferentTrigger = await service2.startGroupTurn({
      groupId: 'grp-f3-restart',
      triggerMessageId: 'msg-f3-restart-other',
      messageText: 'hello again',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId: 'op-f3-restart',
    })
    expect(replayDifferentTrigger.turn_id).toBe(first.turn_id)
    expect(service2.listTurns('grp-f3-restart')).toHaveLength(1)
    expect(api.chatCalls).toHaveLength(1)
    expect(api.postCalls).toHaveLength(1)
    service2.dispose()
  })

  it('creates only one turn for concurrent calls sharing the same operationId', async () => {
    const api = makeApi({ groupId: 'grp-f3-race', reply: 'race reply', detailDelayMs: 15 })
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const [first, second] = await Promise.all([
      service.startGroupTurn({
        groupId: 'grp-f3-race',
        triggerMessageId: 'msg-f3-race-a',
        messageText: 'hi from a',
        relayMode: 'all_bots',
        maxSteps: 1,
        operationId: 'op-f3-race',
      }),
      service.startGroupTurn({
        groupId: 'grp-f3-race',
        triggerMessageId: 'msg-f3-race-b',
        messageText: 'hi from b',
        relayMode: 'all_bots',
        maxSteps: 1,
        operationId: 'op-f3-race',
      }),
    ])
    expect(first.turn_id).toBe('op-f3-race')
    expect(second.turn_id).toBe(first.turn_id)
    expect((await service.waitForTurn(first.turn_id))?.status).toBe('completed')
    expect(service.listTurns('grp-f3-race')).toHaveLength(1)
    expect(service.getTurnSteps(first.turn_id)).toHaveLength(1)
    expect(api.chatCalls).toHaveLength(1)
    expect(api.postCalls).toHaveLength(1)
    service.dispose()
  })

  it('marks a post_pending crash indeterminate during recovery with zero extra group POSTs', async () => {
    const deadline = new Date(Date.now() + 60_000).toISOString()
    store.createGroupTurnIfAbsent({
      turnId: 'op-f3-crash-prep',
      operationId: 'op-f3-crash-prep',
      groupId: 'grp-f3-crash-prep',
      triggerMessageId: 'msg-f3-crash-prep',
      relayMode: 'all_bots',
      memberSnapshot: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }],
      targetCatIds: ['cat-1'],
      maxSteps: 1,
      status: 'running',
      deadlineAt: deadline,
    })
    store.beginTurnStep('op-f3-crash-prep', 1, 'cat-1')
    store.markStepState('op-f3-crash-prep', 1, 'run_started', { runId: 'run-crash-prep' })
    store.markStepState('op-f3-crash-prep', 1, 'run_completed', {
      replyText: 'reply before crash',
      replyHash: 'c'.repeat(64),
    })
    store.markStepState('op-f3-crash-prep', 1, 'post_pending', {
      replyText: 'reply before crash',
      replyHash: 'c'.repeat(64),
    })
    expect(store.claimGroupDispatch('op-f3-crash-prep:1:cat-1', 'op-f3-crash-prep', 'cat-1')).toBe(true)
    store.close()

    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(store.recoverInterruptedGroupTurns()).toBe(1)
    } finally {
      warn.mockRestore()
    }
    expect(store.getGroupTurn('op-f3-crash-prep')?.status).toBe('interrupted')
    const step = store.getTurnStep('op-f3-crash-prep', 1)
    expect(step?.state).toBe('indeterminate')
    expect(step?.reply_text).toBe('reply before crash')
    expect(step?.reply_hash).toBe('c'.repeat(64))
    expect(step?.error).toContain('Host restarted')

    const api = makeApi({ groupId: 'grp-f3-crash-prep' })
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const replay = await service.startGroupTurn({
      groupId: 'grp-f3-crash-prep',
      triggerMessageId: 'msg-f3-crash-prep',
      messageText: 'hi',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId: 'op-f3-crash-prep',
    })
    expect(replay.turn_id).toBe('op-f3-crash-prep')
    expect(replay.status).toBe('interrupted')
    expect(api.chatCalls).toEqual([])
    expect(api.postCalls).toEqual([])
    // The uncommitted post_pending claim was retained, blocking any automatic repost.
    expect(store.claimGroupDispatch('op-f3-crash-prep:1:cat-1', 'op-f3-crash-prep', 'cat-1')).toBe(false)
    service.dispose()
  })

  it('preserves a posted step through recovery and never re-posts it', async () => {
    const deadline = new Date(Date.now() + 60_000).toISOString()
    store.createGroupTurnIfAbsent({
      turnId: 'op-f3-posted',
      operationId: 'op-f3-posted',
      groupId: 'grp-f3-posted',
      triggerMessageId: 'msg-f3-posted',
      relayMode: 'all_bots',
      memberSnapshot: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }],
      targetCatIds: ['cat-1'],
      maxSteps: 1,
      status: 'running',
      deadlineAt: deadline,
    })
    store.beginTurnStep('op-f3-posted', 1, 'cat-1')
    store.markStepState('op-f3-posted', 1, 'run_started', { runId: 'run-posted' })
    store.markStepState('op-f3-posted', 1, 'run_completed', {
      replyText: 'posted reply',
      replyHash: 'd'.repeat(64),
    })
    store.markStepPosted('op-f3-posted', 1, 'msg-f3-already')
    expect(store.claimGroupDispatch('op-f3-posted:1:cat-1', 'op-f3-posted', 'cat-1')).toBe(true)
    expect(store.markGroupDispatchDone('op-f3-posted:1:cat-1', 'msg-f3-already')).toBe(true)
    store.close()

    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(store.recoverInterruptedGroupTurns()).toBe(1)
    } finally {
      warn.mockRestore()
    }
    expect(store.getGroupTurn('op-f3-posted')?.status).toBe('interrupted')
    const step = store.getTurnStep('op-f3-posted', 1)
    expect(step?.state).toBe('posted')
    expect(step?.posted_message_id).toBe('msg-f3-already')
    expect(step?.reply_text).toBe('posted reply')
    expect(step?.reply_hash).toBe('d'.repeat(64))

    const api = makeApi({ groupId: 'grp-f3-posted' })
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const replay = await service.startGroupTurn({
      groupId: 'grp-f3-posted',
      triggerMessageId: 'msg-f3-posted',
      messageText: 'hi',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId: 'op-f3-posted',
    })
    expect(replay.status).toBe('interrupted')
    expect(api.chatCalls).toEqual([])
    expect(api.postCalls).toEqual([])
    expect(store.claimGroupDispatch('op-f3-posted:1:cat-1', 'op-f3-posted', 'cat-1')).toBe(false)
    service.dispose()
  })

  it('P4/R-05: marks the step indeterminate and turn interrupted when group POST returns 5xx (ambiguous: claim retained, never retried)', async () => {
    const api = makeApi({ groupId: 'grp-f3-post-fail', reply: 'reply to fail post', postFailure: true })
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const turn = await service.startGroupTurn({
      groupId: 'grp-f3-post-fail',
      triggerMessageId: 'msg-f3-post-fail',
      messageText: 'hi',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId: 'op-f3-post-fail',
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('interrupted')
    expect(done?.error).toBe('group_delivery_unverifiable')
    const step = store.getTurnStep(turn.turn_id, 1)
    expect(step?.state).toBe('indeterminate')
    expect(step?.error).toContain('group post unavailable')
    expect(step?.reply_text).toBe('reply to fail post')
    expect(step?.reply_hash).toBe(
      createHash('sha256').update('reply to fail post', 'utf8').digest('hex')
    )
    // Ambiguous POST: the dispatch claim is retained so no replay can double-post.
    expect(store.claimGroupDispatch(`${turn.turn_id}:1:cat-1`, turn.turn_id, 'cat-1')).toBe(false)
    expect(store.findGroupOperation(turn.turn_id)?.state).toBe('indeterminate')
    // Pending row cleared by markTurnUnverifiableRecorded; replay returns the interrupted turn.
    expect(store.listPendingGroupOperations()).toEqual([])
    const replay = await service.startGroupTurn({
      groupId: 'grp-f3-post-fail',
      triggerMessageId: 'msg-f3-post-fail',
      messageText: 'hi',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId: 'op-f3-post-fail',
    })
    expect(replay.status).toBe('interrupted')
    expect(api.postCalls).toHaveLength(0)
    expect(api.chatCalls).toHaveLength(1)
    service.dispose()
  })
})

describe('CatsGroupRelayService · F11 hardening (relay off gate, operationId bounds, journal failures)', () => {
  let tempDir: string
  let store: CatsHostMetaStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cats-group-relay-f11-'))
    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function makeF11Api(groupId: string, catId = 'cat-1') {
    let requestCalls = 0
    const chatCalls: string[] = []
    const apiClient: CatsApiClient = {
      async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
        requestCalls += 1
        if (req.method === 'GET' && req.path === `/api/cats/groups/${groupId}`) {
          return {
            ok: true,
            status: 200,
            data: {
              group: { group_id: groupId, state: 'active' },
              members: [{ cat_id: catId, state: 'active' }],
            } as T,
          }
        }
        if (req.method === 'GET' && req.path === '/api/cats') {
          return {
            ok: true,
            status: 200,
            data: { items: [{ cat_id: catId, display_name: 'Nova', state: 'active' }] } as T,
          }
        }
        if (req.method === 'POST' && req.path === `/api/cats/${encodeURIComponent(catId)}/chat`) {
          chatCalls.push(catId)
          return {
            ok: true,
            status: 200,
            data: {
              assistant_message: { content: 'F11 reply', status: 'completed' },
              run: { run_id: 'run-f11', status: 'completed' },
            } as T,
          }
        }
        if (req.method === 'POST' && req.path === `/api/cats/groups/${groupId}/messages`) {
          return {
            ok: true,
            status: 200,
            data: { message: { message_id: 'msg-f11-reply' } } as T,
          }
        }
        return { ok: false, status: 404, error: { code: 'not_found', message: 'not found' } }
      },
    }
    return { apiClient, chatCalls, getRequestCalls: () => requestCalls }
  }

  it('F11/F1-02: persisted off hard-gates startGroupTurn/startMentionsTurn despite explicit relayMode', async () => {
    store.setGroupRelayPrefs({ group_id: 'grp-f11-off', relay_mode: 'off', max_steps: 4 })
    const offApi = makeF11Api('grp-f11-off')
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: offApi.apiClient, pollIntervalMs: 5 })
    try {
      for (const relayMode of ['all_bots', 'mentions_only'] as const) {
        await expect(
          service.startGroupTurn({
            groupId: 'grp-f11-off',
            triggerMessageId: `msg-off-${relayMode}`,
            messageText: 'ping',
            relayMode,
          })
        ).rejects.toMatchObject({ code: 'relay_mode_off' })
      }
      await expect(
        service.startMentionsTurn({
          groupId: 'grp-f11-off',
          triggerMessageId: 'msg-off-mentions-turn',
          messageText: 'ping @Nova',
          relayMode: 'mentions_only',
        })
      ).rejects.toMatchObject({ code: 'relay_mode_off' })
      const defaultOffApi = makeF11Api('grp-f11-default-off')
      const defaultOffService = new CatsGroupRelayService({
        metaStore: store,
        apiClient: defaultOffApi.apiClient,
        pollIntervalMs: 5,
      })
      await expect(
        defaultOffService.startGroupTurn({
          groupId: 'grp-f11-default-off',
          triggerMessageId: 'msg-default-off',
          messageText: 'ping',
          relayMode: 'all_bots',
        })
      ).rejects.toThrow(/relay_mode off cannot start a group turn/)
      expect(store.listGroupTurns('grp-f11-off')).toEqual([])
      expect(store.listGroupTurns('grp-f11-default-off')).toEqual([])
      expect(offApi.getRequestCalls()).toBe(0)
      expect(defaultOffApi.getRequestCalls()).toBe(0)
      expect(offApi.chatCalls).toEqual([])
      defaultOffService.dispose()
    } finally {
      service.dispose()
    }
  })

  it('F11/F1-02: enabled prefs still start and complete a mentions turn normally', async () => {
    store.setGroupRelayPrefs({ group_id: 'grp-f11-on', relay_mode: 'mentions_only', max_steps: 4 })
    const api = makeF11Api('grp-f11-on')
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const turn = await service.startMentionsTurn({
      groupId: 'grp-f11-on',
      triggerMessageId: 'msg-f11-on',
      messageText: '@Nova hello',
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(api.chatCalls).toEqual(['cat-1'])
    service.dispose()
  })

  it('F11/F3-01: rejects overlong external operationId with explicit validation error and no turn', async () => {
    store.setGroupRelayPrefs({ group_id: 'grp-f11-long-op', relay_mode: 'all_bots', max_steps: 4 })
    const api = makeF11Api('grp-f11-long-op')
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const overlong = 'a'.repeat(129)
    try {
      await expect(
        service.startGroupTurn({
          groupId: 'grp-f11-long-op',
          triggerMessageId: 'msg-f11-long-op',
          messageText: 'ping',
          relayMode: 'all_bots',
          operationId: overlong,
        })
      ).rejects.toMatchObject({
        code: 'group_operation_id_invalid',
        message: expect.stringMatching(/group_operation_id_invalid/),
      })
      expect(store.findTurnByOperationId(overlong)).toBeNull()
      expect(store.listGroupTurns('grp-f11-long-op')).toEqual([])
      expect(api.getRequestCalls()).toBe(0)
    } finally {
      service.dispose()
    }
  })

  it('F11/F3-01: bounds composite operation_key for a 128-char operationId and long cat id', async () => {
    const longCatId = `cat-${'c'.repeat(95)}`
    store.setGroupRelayPrefs({ group_id: 'grp-f11-long-key', relay_mode: 'all_bots', max_steps: 4 })
    const api = makeF11Api('grp-f11-long-key', longCatId)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const operationId = 't'.repeat(128)
    const turn = await service.startGroupTurn({
      groupId: 'grp-f11-long-key',
      triggerMessageId: 'msg-f11-long-key',
      messageText: 'ping',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId,
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    const step = store.getTurnStep(turn.turn_id, 1)
    expect(step?.operation_key.length).toBeLessThanOrEqual(200)
    expect(step?.operation_key).not.toBe(`${turn.turn_id}:1:${longCatId}`)
    expect(step?.operation_key).toContain(':1:')
    expect(step?.operation_key.startsWith(operationId.slice(0, 40))).toBe(true)
    service.dispose()
  })

  it('F11/F3-01: beginTurnStep failure marks the turn failed instead of leaving it running', async () => {
    store.setGroupRelayPrefs({ group_id: 'grp-f11-journal-fail', relay_mode: 'all_bots', max_steps: 4 })
    const api = makeF11Api('grp-f11-journal-fail')
    const service = new CatsGroupRelayService({ metaStore: store, apiClient: api.apiClient, pollIntervalMs: 5 })
    const spy = vi.spyOn(store, 'beginTurnStepRecorded').mockImplementationOnce(() => {
      throw new Error('journal disk full')
    })
    try {
      const turn = await service.startGroupTurn({
        groupId: 'grp-f11-journal-fail',
        triggerMessageId: 'msg-f11-journal-fail',
        messageText: 'ping',
        relayMode: 'all_bots',
        maxSteps: 1,
        operationId: 'op-f11-journal-fail',
      })
      const done = await service.waitForTurn(turn.turn_id)
      expect(done?.status).toBe('failed')
      expect(done?.status).not.toBe('running')
      expect(done?.error).toContain('journal disk full')
      expect(api.chatCalls).toEqual([])
      expect(service.getTurnSteps(turn.turn_id)).toEqual([])
    } finally {
      spy.mockRestore()
      service.dispose()
    }
  })
})
