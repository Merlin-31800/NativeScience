import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CatsHostMetaStore } from '../../src/main/cats/CatsHostMetaStore'
import {
  CatsGroupRelayService,
  type CatsApiClient,
  type CatsApiClientRequest,
  type CatsApiClientResponse,
} from '../../src/main/cats/CatsGroupRelayService'

interface RelayFixture {
  groupId: string
  members: Array<{ cat_id: string; display_name: string }>
  replies: Record<string, string>
  /** Optional per-Cat reply sequence for revisit/rework tests. */
  replySequences?: Record<string, string[]>
}

function buildApiClient(
  fixture: RelayFixture,
  options?: { chatDelayMs?: number; postFailure?: 'http500' | 'throw' }
) {
  const chatCalls: string[] = []
  const clientMessageIds: string[] = []
  const sessionScopes: string[] = []
  const prompts: Array<{ catId: string; content: string }> = []
  const posted: Array<{ sender: string; body: string; parent: string | null }> = []
  const perCatCallCount = new Map<string, number>()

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
        const body = (req.body ?? {}) as {
          content?: string
          client_message_id?: string
          session_scope?: string
        }
        chatCalls.push(catId)
        if (typeof body.client_message_id === 'string') clientMessageIds.push(body.client_message_id)
        if (typeof body.session_scope === 'string') sessionScopes.push(body.session_scope)
        prompts.push({ catId, content: body.content ?? '' })
        const priorCalls = perCatCallCount.get(catId) ?? 0
        perCatCallCount.set(catId, priorCalls + 1)
        const sequence = fixture.replySequences?.[catId]
        const content = sequence
          ? sequence[Math.min(priorCalls, sequence.length - 1)] ?? ''
          : fixture.replies[catId] ?? `default reply from ${catId}`
        if (options?.chatDelayMs) {
          await new Promise(resolve => setTimeout(resolve, options.chatDelayMs))
        }
        return {
          ok: true,
          status: 200,
          data: {
            assistant_message: { content, status: 'completed' },
            run: { run_id: `run-${catId}-${priorCalls + 1}`, status: 'completed' },
          } as T,
        }
      }
      if (req.method === 'POST' && req.path === `/api/cats/groups/${fixture.groupId}/messages`) {
        if (options?.postFailure === 'throw') {
          throw new Error('group message network down')
        }
        if (options?.postFailure === 'http500') {
          return {
            ok: false,
            status: 500,
            error: { code: 'internal_error', message: 'group post unavailable' },
          }
        }
        const body = req.body as { sender_cat_id: string; body: string; parent_message_id: string | null }
        posted.push({ sender: body.sender_cat_id, body: body.body, parent: body.parent_message_id })
        return {
          ok: true,
          status: 200,
          data: { message: { message_id: `msg-${posted.length}` } } as T,
        }
      }
      return { ok: false, status: 404, error: { code: 'not_found', message: `unexpected ${req.method} ${req.path}` } }
    },
  }

  return { apiClient, chatCalls, clientMessageIds, sessionScopes, prompts, posted }
}

interface PollingRunOptions {
  groupId?: string
  catId?: string
  displayName?: string
  /** Interval between observable progress updates (ms). */
  progressIntervalMs?: number
  /** Complete normally after this much elapsed time (ms). */
  completeAfterMs?: number
  /** Never complete; used with progressIntervalMs for hard-cap / stall tests. */
  neverComplete?: boolean
  /** Keep reporting new progress after completeAfterMs / forever. */
  alwaysProgress?: boolean
  finalReply?: string
  pollIntervalMs?: number
}

function buildPollingApiClient(options: PollingRunOptions = {}) {
  const groupId = options.groupId ?? 'grp-polling'
  const catId = options.catId ?? 'cat-slow'
  const displayName = options.displayName ?? 'CatSlow'
  const finalReply = options.finalReply ?? 'long task finished'
  const progressIntervalMs = options.progressIntervalMs ?? 60
  const completeAfterMs = options.completeAfterMs ?? 260
  const startedAt = Date.now()
  const cancelCalls: Array<{ catId: string; runId: string; reason?: string }> = []
  const posted: Array<{ sender: string; body: string }> = []
  let pollCount = 0

  const apiClient: CatsApiClient = {
    async request<T>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> {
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
          data: {
            items: [{ cat_id: catId, display_name: displayName, state: 'active' }],
          } as T,
        }
      }
      if (req.method === 'POST' && req.path === `/api/cats/${catId}/chat`) {
        return {
          ok: true,
          status: 200,
          data: {
            assistant_message: { content: '', status: 'streaming' },
            run: { run_id: 'run-slow-1', status: 'running' },
          } as T,
        }
      }
      if (req.method === 'GET' && req.path === `/api/cats/${catId}/chat/messages`) {
        pollCount += 1
        const elapsedMs = Date.now() - startedAt
        const shouldComplete =
          !options.neverComplete && !options.alwaysProgress && elapsedMs >= completeAfterMs
        if (shouldComplete) {
          return {
            ok: true,
            status: 200,
            data: {
              active_run: null,
              messages: [
                {
                  message_id: 'assistant-run-slow-1',
                  role: 'assistant',
                  run_id: 'run-slow-1',
                  status: 'completed',
                  content: finalReply,
                },
              ],
            } as T,
          }
        }
        const progressSteps = Math.floor(elapsedMs / progressIntervalMs) + 1
        const content = 'x'.repeat(progressSteps * 12)
        return {
          ok: true,
          status: 200,
          data: {
            active_run: { run_id: 'run-slow-1', status: 'running', updated_at: `t-${progressSteps}` },
            messages: [
              {
                message_id: 'assistant-run-slow-1',
                role: 'assistant',
                run_id: 'run-slow-1',
                status: 'streaming',
                content,
                updated_at: `t-${progressSteps}`,
              },
            ],
          } as T,
        }
      }
      if (req.method === 'POST' && req.path === `/api/cats/${catId}/runs/run-slow-1/cancel`) {
        const body = (req.body ?? {}) as { reason?: string }
        cancelCalls.push({ catId, runId: 'run-slow-1', reason: body.reason })
        return { ok: true, status: 200, data: {} as T }
      }
      if (req.method === 'POST' && req.path === `/api/cats/groups/${groupId}/messages`) {
        const body = req.body as { sender_cat_id: string; body: string }
        posted.push({ sender: body.sender_cat_id, body: body.body })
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
  return { apiClient, cancelCalls, posted, getPollCount: () => pollCount }
}

describe('Batch G1: CatsGroupRelayService multi-hop collaboration', () => {
  let tempDir: string
  let store: CatsHostMetaStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cats-group-relay-g1-'))
    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    for (const groupId of [
      'grp-all-no-chain', 'grp-broadcast', 'grp-cap', 'grp-chain', 'grp-explicit-deadline',
      'grp-hard-cap', 'grp-idle-progress', 'grp-idle-stall', 'grp-loop', 'grp-post-500',
      'grp-post-ok', 'grp-post-throw', 'grp-rework', 'grp-single-step-timeout', 'grp-step-deadline',
      'grp-steps-8', 'grp-steps-default-4',
    ]) {
      store.setGroupRelayPrefs({ group_id: groupId, relay_mode: 'all_bots', max_steps: 4 })
    }
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('broadcasts a no-@ message to all active members in member order (CatBoss -> CatWorker -> CatReviewer)', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-broadcast',
      members: [
        { cat_id: 'cat-boss', display_name: 'CatBoss' },
        { cat_id: 'cat-worker', display_name: 'CatWorker' },
        { cat_id: 'cat-reviewer', display_name: 'CatReviewer' },
      ],
      replies: {
        'cat-boss': 'Boss workspace: /orchestrator',
        'cat-worker': 'Worker workspace: /worktrees',
        'cat-reviewer': 'Reviewer workspace: /audit',
      },
    }
    const { apiClient, chatCalls, sessionScopes, prompts, posted } = buildApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })

    const turn = await service.startGroupTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-broadcast',
      messageText: 'What are your workspaces?',
      relayMode: 'all_bots',
    })
    expect(turn.target_cat_ids).toEqual(['cat-boss', 'cat-worker', 'cat-reviewer'])
    expect(turn.max_steps).toBeGreaterThanOrEqual(3)

    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(3)
    expect(chatCalls).toEqual(['cat-boss', 'cat-worker', 'cat-reviewer'])
    expect(sessionScopes).toEqual([
      'group:grp-broadcast',
      'group:grp-broadcast',
      'group:grp-broadcast',
    ])
    expect(posted.map(p => p.sender)).toEqual(['cat-boss', 'cat-worker', 'cat-reviewer'])
    // Later members can see the human's original message plus preceding Cat replies.
    expect(prompts[0].content).toContain('What are your workspaces?')
    expect(prompts[1].content).toContain('[CatBoss]: Boss workspace: /orchestrator')
    expect(prompts[2].content).toContain('[CatBoss]: Boss workspace: /orchestrator')
    expect(prompts[2].content).toContain('[CatWorker]: Worker workspace: /worktrees')
    service.dispose()
  })

  it('chains @CatBoss -> @CatWorker -> @CatReviewer automatically in one turn with prior replies in context', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-chain',
      members: [
        { cat_id: 'cat-boss', display_name: 'CatBoss' },
        { cat_id: 'cat-worker', display_name: 'CatWorker' },
        { cat_id: 'cat-reviewer', display_name: 'CatReviewer' },
      ],
      replies: {
        'cat-boss': 'Plan drafted. @CatWorker please implement it.',
        'cat-worker': 'Implementation done. @CatReviewer please review.',
        'cat-reviewer': 'Review complete: SHIP IT.',
      },
    }
    const { apiClient, chatCalls, prompts, posted } = buildApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })
    service.setPrefs({ group_id: fixture.groupId, relay_mode: 'mentions_only', max_steps: 4 })

    const turn = await service.startMentionsTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-chain',
      messageText: '@CatBoss start the release workflow',
    })
    // Only CatBoss is mentioned by the user; Worker/Reviewer are appended by chaining.
    expect(turn.target_cat_ids).toEqual(['cat-boss'])

    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(3)
    expect(chatCalls).toEqual(['cat-boss', 'cat-worker', 'cat-reviewer'])
    expect(posted.map(p => p.body)).toEqual([
      // Upstream write-back neutralizes @handles with U+200B; local prompts stay raw below.
      'Plan drafted. @\u200BCatWorker please implement it.',
      'Implementation done. @\u200BCatReviewer please review.',
      'Review complete: SHIP IT.',
    ])
    expect(prompts[1].content).toContain('[User]: @CatBoss start the release workflow')
    expect(prompts[1].content).toContain('[CatBoss]: Plan drafted. @CatWorker please implement it.')
    expect(prompts[2].content).toContain('[CatBoss]: Plan drafted. @CatWorker please implement it.')
    expect(prompts[2].content).toContain('[CatWorker]: Implementation done. @CatReviewer please review.')
    service.dispose()
  })

  it('bounds mutual @mentions between two Cats by MAX_PER_CAT_VISITS=2 without looping', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-loop',
      members: [
        { cat_id: 'cat-a', display_name: 'CatA' },
        { cat_id: 'cat-b', display_name: 'CatB' },
      ],
      replies: {
        'cat-a': 'A here, over to @CatB',
        'cat-b': 'B back to @CatA',
      },
    }
    const { apiClient, chatCalls, clientMessageIds } = buildApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })
    service.setPrefs({ group_id: fixture.groupId, relay_mode: 'mentions_only', max_steps: 4 })

    const turn = await service.startMentionsTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-loop',
      messageText: '@CatA ping pong',
      maxSteps: 8, // Higher than needed so termination is proven by per-Cat visit cap, not maxSteps.
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(4)
    expect(chatCalls).toEqual(['cat-a', 'cat-b', 'cat-a', 'cat-b'])
    expect(new Set(clientMessageIds).size).toBe(4)
    service.dispose()
  })

  it('supports a bounded Coder -> Reviewer -> Coder rework loop inside one turn', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-rework',
      members: [
        { cat_id: 'cat-coder', display_name: 'Coder' },
        { cat_id: 'cat-reviewer', display_name: 'Reviewer' },
      ],
      replies: {},
      replySequences: {
        'cat-coder': ['v1 implemented. @Reviewer please review.', 'Rework done after review feedback.'],
        'cat-reviewer': ['Found a bug. @Coder please rework it.'],
      },
    }
    const { apiClient, chatCalls, clientMessageIds, prompts, posted } = buildApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })
    service.setPrefs({ group_id: fixture.groupId, relay_mode: 'mentions_only', max_steps: 4 })

    const turn = await service.startMentionsTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-rework',
      messageText: '@Coder implement the feature',
    })
    expect(turn.target_cat_ids).toEqual(['cat-coder'])
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(3)
    expect(chatCalls).toEqual(['cat-coder', 'cat-reviewer', 'cat-coder'])
    expect(posted.map(p => p.body)).toEqual([
      'v1 implemented. @\u200BReviewer please review.',
      'Found a bug. @\u200BCoder please rework it.',
      'Rework done after review feedback.',
    ])
    expect(prompts[2].content).toContain('[Coder]: v1 implemented. @Reviewer please review.')
    expect(prompts[2].content).toContain('[Reviewer]: Found a bug. @Coder please rework it.')
    expect(clientMessageIds).toHaveLength(3)
    expect(clientMessageIds[0]).not.toBe(clientMessageIds[2])
    service.dispose()
  })

  it('renews the step deadline per Cat so 3 steps exceeding stepTimeoutMs together still complete', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-step-deadline',
      members: [
        { cat_id: 'cat-1', display_name: 'CatOne' },
        { cat_id: 'cat-2', display_name: 'CatTwo' },
        { cat_id: 'cat-3', display_name: 'CatThree' },
      ],
      replies: {
        'cat-1': 'one done',
        'cat-2': 'two done',
        'cat-3': 'three done',
      },
    }
    // Each step ~250ms < 500ms step timeout (250ms margin), but total ~750ms > 500ms.
    const { apiClient, chatCalls } = buildApiClient(fixture, { chatDelayMs: 250 })
    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient,
      pollIntervalMs: 5,
      stepTimeoutMs: 500,
    })

    const turn = await service.startGroupTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-step-deadline',
      messageText: 'Everyone respond briefly.',
      relayMode: 'all_bots',
      maxSteps: 4,
    })
    expect(turn.target_cat_ids).toEqual(['cat-1', 'cat-2', 'cat-3'])
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(3)
    expect(chatCalls).toEqual(['cat-1', 'cat-2', 'cat-3'])
    service.dispose()
  })

  it('keeps explicit input.deadlineMs as a deterministic whole-turn timeout cap', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-explicit-deadline',
      members: [{ cat_id: 'cat-slow', display_name: 'SlowCat' }],
      replies: { 'cat-slow': 'too late' },
    }
    const { apiClient, chatCalls } = buildApiClient(fixture, { chatDelayMs: 120 })
    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient,
      pollIntervalMs: 5,
      stepTimeoutMs: 5_000,
    })
    const turn = await service.startGroupTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-explicit-deadline',
      messageText: 'Slow one',
      relayMode: 'all_bots',
      deadlineMs: 50,
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('timed_out')
    expect(done?.current_step).toBe(1)
    expect(chatCalls).toEqual(['cat-slow'])
    service.dispose()
  })

  it('keeps default max_steps=4 and stops a 5-step rework chain at step 4 as completed', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-steps-default-4',
      members: [
        { cat_id: 'cat-arch', display_name: 'Arch' },
        { cat_id: 'cat-coder', display_name: 'Coder' },
        { cat_id: 'cat-reviewer', display_name: 'Reviewer' },
      ],
      replies: {},
      replySequences: {
        'cat-arch': ['Plan ready. @Coder implement it.'],
        'cat-coder': ['v1 done. @Reviewer review.', 'Rework done. @Reviewer re-review.'],
        'cat-reviewer': ['Found a bug. @Coder rework.', 'Looks good now.'],
      },
    }
    const { apiClient, chatCalls } = buildApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })
    expect(service.getPrefs(fixture.groupId).max_steps).toBe(4)
    const prefs = service.setPrefs({
      group_id: fixture.groupId,
      relay_mode: 'mentions_only',
      max_steps: 4,
    })
    expect(prefs.max_steps).toBe(4)

    const turn = await service.startMentionsTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-steps-default',
      messageText: '@Arch start the 5-step chain',
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.max_steps).toBe(4)
    expect(done?.current_step).toBe(4)
    expect(chatCalls).toEqual(['cat-arch', 'cat-coder', 'cat-reviewer', 'cat-coder'])
    service.dispose()
  })

  it('allows max_steps=8 and completes the full 5-step Arch -> Coder -> Reviewer -> Coder -> Reviewer chain', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-steps-8',
      members: [
        { cat_id: 'cat-arch', display_name: 'Arch' },
        { cat_id: 'cat-coder', display_name: 'Coder' },
        { cat_id: 'cat-reviewer', display_name: 'Reviewer' },
      ],
      replies: {},
      replySequences: {
        'cat-arch': ['Plan ready. @Coder implement it.'],
        'cat-coder': ['v1 done. @Reviewer review.', 'Rework done. @Reviewer re-review.'],
        'cat-reviewer': ['Found a bug. @Coder rework.', 'Looks good now.'],
      },
    }
    const { apiClient, chatCalls, prompts } = buildApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })
    const prefs = service.setPrefs({
      group_id: fixture.groupId,
      relay_mode: 'mentions_only',
      max_steps: 8,
    })
    expect(prefs.max_steps).toBe(8)
    expect(() =>
      service.setPrefs({ group_id: fixture.groupId, relay_mode: 'mentions_only', max_steps: 9 })
    ).toThrow(/between 1 and 8/)

    const turn = await service.startMentionsTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-steps-8',
      messageText: '@Arch start the 5-step chain',
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.max_steps).toBe(8)
    expect(done?.current_step).toBe(5)
    expect(chatCalls).toEqual(['cat-arch', 'cat-coder', 'cat-reviewer', 'cat-coder', 'cat-reviewer'])
    expect(prompts[4].content).toContain('[Reviewer]: Found a bug. @Coder rework.')
    service.dispose()
  })

  it('does not chain reply @mentions in all_bots mode (each active member speaks exactly once)', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-all-no-chain',
      members: [
        { cat_id: 'cat-1', display_name: 'CatOne' },
        { cat_id: 'cat-2', display_name: 'CatTwo' },
        { cat_id: 'cat-3', display_name: 'CatThree' },
      ],
      replies: {
        'cat-1': 'CatOne done, thanks @CatTwo',
        'cat-2': 'CatTwo done, thanks @CatThree',
        'cat-3': 'CatThree done, thanks @CatOne',
      },
    }
    const { apiClient, chatCalls, posted } = buildApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })

    const turn = await service.startGroupTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-all-no-chain',
      messageText: 'Everyone share one status line.',
      relayMode: 'all_bots',
      maxSteps: 8,
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(3)
    expect(chatCalls).toEqual(['cat-1', 'cat-2', 'cat-3'])
    expect(posted.map(p => p.sender)).toEqual(['cat-1', 'cat-2', 'cat-3'])
    service.dispose()
  })

  it('times out a single step when the Cat chat exceeds stepTimeoutMs', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-single-step-timeout',
      members: [
        { cat_id: 'cat-1', display_name: 'CatOne' },
        { cat_id: 'cat-2', display_name: 'CatTwo' },
      ],
      replies: { 'cat-1': 'slow response', 'cat-2': 'should not run' },
    }
    const { apiClient, chatCalls } = buildApiClient(fixture, { chatDelayMs: 350 })
    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient,
      pollIntervalMs: 5,
      stepTimeoutMs: 150,
    })

    const turn = await service.startGroupTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-step-timeout',
      messageText: 'Reply slowly.',
      relayMode: 'all_bots',
      maxSteps: 2,
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('timed_out')
    expect(done?.current_step).toBe(1)
    expect(chatCalls).toEqual(['cat-1'])
    service.dispose()
  })

  it('enforces the MAX_CHAIN_DEPTH=8 safety cap for a long mention chain', async () => {
    const members = Array.from({ length: 10 }, (_, i) => ({
      cat_id: `cat-${i + 1}`,
      display_name: `Cat${i + 1}`,
    }))
    const replies: Record<string, string> = {}
    for (let i = 0; i < members.length; i += 1) {
      replies[members[i].cat_id] = i + 1 < members.length ? `pass to @Cat${i + 2}` : 'tail'
    }
    const fixture: RelayFixture = { groupId: 'grp-cap', members, replies }
    const { apiClient, chatCalls } = buildApiClient(fixture)
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })

    const turn = await service.startGroupTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-user-cap',
      messageText: '@Cat1 chain',
      relayMode: 'mentions_only',
      maxSteps: 12,
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(8)
    expect(chatCalls).toHaveLength(8)
    expect(chatCalls[0]).toBe('cat-1')
    expect(chatCalls[7]).toBe('cat-8')
    service.dispose()
  })

  it('CATS-008: renews the idle timeout on observable progress so a 260ms stream completes (idle=120ms, hard=500ms)', async () => {
    const { apiClient, cancelCalls, posted, getPollCount } = buildPollingApiClient({
      groupId: 'grp-idle-progress',
      progressIntervalMs: 60,
      completeAfterMs: 260,
      finalReply: 'stream completed after repeated progress',
    })
    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient,
      pollIntervalMs: 10,
      idleTimeoutMs: 120,
      hardTimeoutMs: 500,
    })
    const turn = await service.startGroupTurn({
      groupId: 'grp-idle-progress',
      triggerMessageId: 'msg-idle-progress',
      messageText: 'Long but actively progressing task',
      relayMode: 'all_bots',
      maxSteps: 1,
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('completed')
    expect(done?.current_step).toBe(1)
    expect(posted).toEqual([
      { sender: 'cat-slow', body: 'stream completed after repeated progress' },
    ])
    expect(getPollCount()).toBeGreaterThan(2)
    expect(cancelCalls).toEqual([])
    service.dispose()
  })

  it('CATS-008: declares timed_out on a stalled run after the idle threshold and cancels the underlying run', async () => {
    const { apiClient, cancelCalls, posted } = buildPollingApiClient({
      groupId: 'grp-idle-stall',
      neverComplete: true,
      progressIntervalMs: 60,
    })
    // Freeze poll snapshots by keeping the run active with no messages.
    let stalledPolls = 0
    const stallClient: CatsApiClient = {
      request: async <T,>(req: CatsApiClientRequest): Promise<CatsApiClientResponse<T>> => {
        if (req.method === 'GET' && req.path.endsWith('/chat/messages')) {
          stalledPolls += 1
          return {
            ok: true,
            status: 200,
            data: { active_run: { run_id: 'run-slow-1', status: 'running' }, messages: [] } as T,
          }
        }
        return apiClient.request<T>(req)
      },
    }
    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient: stallClient,
      pollIntervalMs: 10,
      idleTimeoutMs: 120,
      hardTimeoutMs: 500,
    })
    const startedAt = Date.now()
    const turn = await service.startGroupTurn({
      groupId: 'grp-idle-stall',
      triggerMessageId: 'msg-idle-stall',
      messageText: 'Stalled task',
      relayMode: 'all_bots',
      maxSteps: 1,
    })
    const done = await service.waitForTurn(turn.turn_id)
    const elapsedMs = Date.now() - startedAt
    expect(done?.status).toBe('timed_out')
    expect(done?.current_step).toBe(1)
    expect(elapsedMs).toBeGreaterThanOrEqual(100)
    expect(elapsedMs).toBeLessThan(450)
    expect(stalledPolls).toBeGreaterThan(0)
    expect(posted).toEqual([])
    expect(cancelCalls).toHaveLength(1)
    expect(cancelCalls[0]).toMatchObject({ catId: 'cat-slow', runId: 'run-slow-1' })
    expect(cancelCalls[0].reason).toContain('timed out')
    service.dispose()
  })

  it('CATS-008: still hard-times-out a run that keeps making progress beyond hardTimeoutMs', async () => {
    const { apiClient, cancelCalls, posted } = buildPollingApiClient({
      groupId: 'grp-hard-cap',
      neverComplete: true,
      alwaysProgress: true,
      progressIntervalMs: 30,
    })
    const service = new CatsGroupRelayService({
      metaStore: store,
      apiClient,
      pollIntervalMs: 10,
      idleTimeoutMs: 120,
      hardTimeoutMs: 500,
    })
    const startedAt = Date.now()
    const turn = await service.startGroupTurn({
      groupId: 'grp-hard-cap',
      triggerMessageId: 'msg-hard-cap',
      messageText: 'Endlessly progressing task',
      relayMode: 'all_bots',
      maxSteps: 1,
    })
    const done = await service.waitForTurn(turn.turn_id)
    const elapsedMs = Date.now() - startedAt
    expect(done?.status).toBe('timed_out')
    expect(done?.current_step).toBe(1)
    expect(elapsedMs).toBeGreaterThanOrEqual(450)
    expect(elapsedMs).toBeLessThan(900)
    expect(posted).toEqual([])
    expect(cancelCalls).toHaveLength(1)
    expect(cancelCalls[0].reason).toContain('timed out')
    service.dispose()
  })

  it('P4/R-05: group POST HTTP 5xx is ambiguous — step indeterminate, turn interrupted, claim retained and never retried', async () => {
    const fixture: RelayFixture = {
      groupId: 'grp-post-500',
      members: [{ cat_id: 'cat-1', display_name: 'CatOne' }],
      replies: { 'cat-1': 'reply that could not be confirmed' },
    }
    const { apiClient, posted, chatCalls } = buildApiClient(fixture, { postFailure: 'http500' })
    const service = new CatsGroupRelayService({ metaStore: store, apiClient, pollIntervalMs: 5 })
    const turn = await service.startGroupTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-post-500',
      messageText: 'Respond',
      relayMode: 'all_bots',
      maxSteps: 1,
    })
    const done = await service.waitForTurn(turn.turn_id)
    expect(done?.status).toBe('interrupted')
    expect(done?.error).toBe('group_delivery_unverifiable')
    const step = store.getTurnStep(turn.turn_id, 1)
    expect(step?.state).toBe('indeterminate')
    expect(step?.reply_text).toBe('reply that could not be confirmed')
    expect(posted).toEqual([])
    const operationKey = `${turn.turn_id}:1:cat-1`
    // The claim is retained (never released on an ambiguous POST), so no replay can re-POST.
    expect(store.claimGroupDispatch(operationKey, turn.turn_id, 'cat-1')).toBe(false)
    expect(store.findGroupOperation(turn.turn_id)?.state).toBe('indeterminate')
    // Idempotent replay of the same operationId returns the interrupted turn with no new chat.
    const replay = await service.startGroupTurn({
      groupId: fixture.groupId,
      triggerMessageId: 'msg-post-500',
      messageText: 'Respond',
      relayMode: 'all_bots',
      maxSteps: 1,
      operationId: turn.turn_id,
    })
    expect(replay.status).toBe('interrupted')
    expect(chatCalls).toHaveLength(1)
    service.dispose()
  })

  it('P4/R-05: group POST throw is ambiguous (no release) while a persisted message_id is committed once with reply_tie/reply_order', async () => {
    const throwingFixture: RelayFixture = {
      groupId: 'grp-post-throw',
      members: [{ cat_id: 'cat-throw', display_name: 'CatThrow' }],
      replies: { 'cat-throw': 'reply lost to network' },
    }
    const throwingClient = buildApiClient(throwingFixture, { postFailure: 'throw' })
    const throwingService = new CatsGroupRelayService({
      metaStore: store,
      apiClient: throwingClient.apiClient,
      pollIntervalMs: 5,
    })
    const throwTurn = await throwingService.startGroupTurn({
      groupId: throwingFixture.groupId,
      triggerMessageId: 'msg-post-throw',
      messageText: 'Respond',
      relayMode: 'all_bots',
      maxSteps: 1,
    })
    const throwDone = await throwingService.waitForTurn(throwTurn.turn_id)
    expect(throwDone?.status).toBe('interrupted')
    expect(throwDone?.error).toBe('group_delivery_unverifiable')
    expect(store.getTurnStep(throwTurn.turn_id, 1)?.state).toBe('indeterminate')
    const throwKey = `${throwTurn.turn_id}:1:cat-throw`
    expect(store.claimGroupDispatch(throwKey, throwTurn.turn_id, 'cat-throw')).toBe(false)
    expect(throwingClient.posted).toEqual([])
    throwingService.dispose()

    const okFixture: RelayFixture = {
      groupId: 'grp-post-ok',
      members: [{ cat_id: 'cat-ok', display_name: 'CatOk' }],
      replies: { 'cat-ok': 'reply persisted' },
    }
    const okClient = buildApiClient(okFixture)
    const okService = new CatsGroupRelayService({
      metaStore: store,
      apiClient: okClient.apiClient,
      pollIntervalMs: 5,
    })
    const okTurn = await okService.startGroupTurn({
      groupId: okFixture.groupId,
      triggerMessageId: 'msg-post-ok',
      messageText: 'Respond',
      relayMode: 'all_bots',
      maxSteps: 1,
    })
    const okDone = await okService.waitForTurn(okTurn.turn_id)
    expect(okDone?.status).toBe('completed')
    const okKey = `${okTurn.turn_id}:1:cat-ok`
    // Persisted dispatch has message_id -> release must not delete it; re-claim stays blocked.
    expect(store.releaseGroupDispatch(okKey)).toBe(false)
    expect(store.claimGroupDispatch(okKey, okTurn.turn_id, 'cat-ok')).toBe(false)
    // §4.5: posted reply row carries store-allocated reply_tie + reply_order; step is posted.
    const okStep = store.getTurnStep(okTurn.turn_id, 1)
    expect(okStep?.state).toBe('posted')
    expect(okStep?.posted_message_id).toBe('msg-1')
    const postedRows = store.listPostedReplies(okFixture.groupId)
    expect(postedRows).toHaveLength(1)
    expect(postedRows[0]).toMatchObject({
      operation_key: okKey,
      message_id: 'msg-1',
      outcome: 'posted',
      cat_id: 'cat-ok',
    })
    expect(typeof postedRows[0].reply_tie).toBe('number')
    expect(okStep?.reply_tie).toBe(postedRows[0].reply_tie)
    expect(okStep?.reply_order).toBe(postedRows[0].reply_order)
    expect(store.getGroupTurn(okTurn.turn_id)?.last_reply_tie).toBe(postedRows[0].reply_tie)
    expect(okDone?.reply_order).toBe(postedRows[0].reply_order)
    okService.dispose()
  })
})