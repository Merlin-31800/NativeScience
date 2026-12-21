import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'mock',
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
  ipcMain: { handle: vi.fn() },
}))

import {
  CATS_TIDY_DRAFT_MAX_CHARS,
  CatsTidyDraftForwarder,
  normalizeCatsTidyResult,
  sanitizeCatsTidyResultCode,
  sanitizeCatsTidyResultStatus,
  type CatsTidyResultPayload,
} from '../../src/main/cats/catsTidyDraftForwarder'
import { resolveCatsRuntimePaths } from '../../src/main/cats/catsRuntimePaths'
import {
  RemoteService,
  createRemoteBridgeForPhone,
  resolveRemoteActsFor,
  type RemoteActsForResolver,
} from '../../src/main/remote/RemoteService'
import type { RemoteBridge, RemoteHostClient } from '../../src/main/remote/RemoteBridge'
import { REMOTE_VERSION } from '../../src/shared/remoteProtocol'

const REPO_ROOT_URL = new URL('../../', import.meta.url)

function readRepoFile(relativePath: string): string {
  return readFileSync(new URL(relativePath, REPO_ROOT_URL), 'utf8')
}

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
  vi.restoreAllMocks()
})

type ActsForRow = { catId?: string; actsFor?: string } | null

function makeStore(rows: Record<string, ActsForRow>) {
  return {
    getActsFor: vi.fn((sessionId: string): ActsForRow => rows[sessionId] ?? null),
  }
}

function appliedResponse(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    data: { ok: true, status: 'applied', code: null, run_id: 'sidecar-run', writes: [], ...overrides },
  }
}

function createForwarderHarness(options: {
  rows?: Record<string, ActsForRow>
  resolveCatId?: (sessionId: string) => string | null | undefined
  sidecar?: (method: string, path: string, body: Record<string, unknown>) => Promise<unknown>
  limit?: number
  emitResult?: (payload: CatsTidyResultPayload) => void
  warn?: (message: string) => void
} = {}) {
  const rows: Record<string, ActsForRow> = options.rows ?? {
    'session-1': { catId: 'cat-w6', actsFor: 'owner' },
    'session-space': { catId: 'cat 猫#1', actsFor: 'owner' },
  }
  const store = makeStore(rows)
  const posts: Array<{ method: string; path: string; body: Record<string, unknown> }> = []
  const events: CatsTidyResultPayload[] = []
  const sidecar =
    options.sidecar ?? (async () => appliedResponse())
  const forwarder = new CatsTidyDraftForwarder({
    resolveCatId: options.resolveCatId ?? (sessionId => store.getActsFor(sessionId)?.catId ?? null),
    requestSidecar: vi.fn(async (method: string, path: string, body?: Record<string, unknown>) => {
      posts.push({ method, path, body: body ?? {} })
      return sidecar(method, path, body ?? {})
    }),
    emitResult: payload => {
      events.push(payload)
      options.emitResult?.(payload)
    },
    warn: options.warn ?? (() => undefined),
    processedRunIdLimit: options.limit,
  })
  return { forwarder, store, posts, events }
}

function draftMessage(overrides: Record<string, unknown> = {}) {
  return {
    type: 'tidy-draft',
    hostEpoch: 'epoch-1',
    sessionId: 'session-1',
    runId: 'run-1',
    turnKind: 'tidy-up',
    botOfTidyUp: true,
    status: 'draft',
    draft: '- 用户喜欢喝美式\n- 用户在武汉',
    ...overrides,
  }
}

describe('B-INDEX-W6 C1: CatsTidyDraftForwarder', () => {
  it('forwards a valid draft to POST /api/cats/{encoded catId}/tidy-up/draft with the exact body and emits a 5-key applied result', async () => {
    const { forwarder, posts, events, store } = createForwarderHarness()
    const result = await forwarder.handle(draftMessage({ runId: randomUUID(), sessionId: 'session-space' }))

    expect(store.getActsFor).toHaveBeenCalledWith('session-space')
    expect(posts).toHaveLength(1)
    expect(posts[0].method).toBe('POST')
    expect(posts[0].path).toBe(`/api/cats/${encodeURIComponent('cat 猫#1')}/tidy-up/draft`)
    expect(posts[0].path).toContain('cat%20%E7%8C%AB%231')
    expect(Object.keys(posts[0].body).sort()).toEqual(['draft', 'run_id', 'session_id'])
    expect(posts[0].body).toEqual({
      draft: '- 用户喜欢喝美式\n- 用户在武汉',
      run_id: result?.runId,
      session_id: 'session-space',
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toBe(result)
    expect(Object.keys(events[0]).sort()).toEqual(['catId', 'code', 'ok', 'runId', 'status'])
    expect(events[0]).toEqual({
      catId: 'cat 猫#1',
      runId: posts[0].body.run_id,
      ok: true,
      status: 'applied',
      code: 'tidyUpApplied',
    })
    expect(JSON.stringify(events[0])).not.toContain('美式')
    expect(JSON.stringify(events[0])).not.toContain('含')
  })

  it('maps an unchanged compile to ok:true/status:unchanged and keeps the allowlisted memory_unchanged code', async () => {
    const { forwarder, events } = createForwarderHarness({
      sidecar: async () => ({
        ok: true,
        status: 200,
        data: { ok: true, status: 'unchanged', code: 'memory_unchanged', run_id: 'r', summary: 'secret-ish' },
      }),
    })
    await forwarder.handle(draftMessage())
    expect(events).toEqual([
      { catId: 'cat-w6', runId: 'run-1', ok: true, status: 'unchanged', code: 'memory_unchanged' },
    ])
  })

  it('does not POST for failed/error turns and emits a whitelisted failure event', async () => {
    const failed = createForwarderHarness()
    await failed.forwarder.handle(
      draftMessage({ runId: 'run-failed', status: 'failed', draft: 'partial draft', code: 'tidyUpUnfinished' }),
    )
    expect(failed.posts).toHaveLength(0)
    expect(failed.events).toEqual([
      { catId: 'cat-w6', runId: 'run-failed', ok: false, status: 'failed', code: 'tidyUpUnfinished' },
    ])

    // The spec words the failure status as "error"; the protocol uses "failed".
    // Both (and any unknown status) must short-circuit without touching the sidecar.
    const errored = createForwarderHarness()
    await errored.forwarder.handle(draftMessage({ runId: 'run-error', status: 'error', draft: 'partial', code: undefined }))
    expect(errored.posts).toHaveLength(0)
    expect(errored.events).toEqual([
      { catId: 'cat-w6', runId: 'run-error', ok: false, status: 'failed', code: 'tidyUpNoDraft' },
    ])

    // A malicious/unknown error code from the host is not trusted verbatim.
    const weird = createForwarderHarness()
    await weird.forwarder.handle(
      draftMessage({ runId: 'run-weird', status: 'failed', code: 'Bearer sk-live-1234567890abcdef' }),
    )
    expect(weird.posts).toHaveLength(0)
    expect(weird.events[0].code).toBe('tidyUpNoDraft')
    expect(JSON.stringify(weird.events[0])).not.toContain('sk-live')
  })

  it('dedupes duplicate runIds (including concurrent ones) and keeps the processed-runId set bounded', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const harness = createForwarderHarness({
      sidecar: async () => {
        await gate
        return appliedResponse()
      },
    })
    // Two concurrent deliveries of the same runId: only one POST and one event.
    const first = harness.forwarder.handle(draftMessage({ runId: 'run-dup' }))
    const second = harness.forwarder.handle(draftMessage({ runId: 'run-dup' }))
    expect(await second).toBeNull()
    release?.()
    expect((await first)?.runId).toBe('run-dup')
    expect(await harness.forwarder.handle(draftMessage({ runId: 'run-dup' }))).toBeNull()
    expect(harness.posts).toHaveLength(1)
    expect(harness.events).toHaveLength(1)

    const bounded = createForwarderHarness({ limit: 2 })
    for (const runId of ['r-1', 'r-2', 'r-3']) {
      await bounded.forwarder.handle(draftMessage({ runId, status: 'failed', code: 'tidyUpNoDraft' }))
    }
    expect(bounded.forwarder.processedRunIdCount).toBe(2)
    expect(bounded.forwarder.hasProcessedRunId('r-1')).toBe(false)
    expect(bounded.forwarder.hasProcessedRunId('r-2')).toBe(true)
    expect(bounded.forwarder.hasProcessedRunId('r-3')).toBe(true)
  })

  it('redacts secrets/paths from logs and never throws when the transport, sidecar code or logger misbehaves', async () => {
    const warnings: string[] = []
    const rejecting = createForwarderHarness({
      warn: message => warnings.push(message),
      sidecar: async () => {
        throw new Error(
          'compile failed: OPENAI_API_KEY=supersecret123 at C:\\Users\\alice\\cat\\memory\\MEMORY.md Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
        )
      },
    })
    const result = await rejecting.forwarder.handle(draftMessage({ runId: 'run-transport', draft: 'TOP-SECRET-DRAFT-BODY' }))
    expect(result).toEqual({
      catId: 'cat-w6',
      runId: 'run-transport',
      ok: false,
      status: 'failed',
      code: 'tidy_draft_forward_failed',
    })
    expect(rejecting.events).toHaveLength(1)
    const logText = warnings.join('\n')
    expect(logText).toContain('Cats tidy draft forward failed')
    for (const secret of ['supersecret123', 'alice', 'eyJhbGci', 'abcdefghijklmnop', 'TOP-SECRET-DRAFT-BODY']) {
      expect(logText).not.toContain(secret)
    }

    // Sidecar error code is allowlisted; arbitrary status/code shapes are rejected.
    const refused = createForwarderHarness({
      sidecar: async () => ({ ok: false, status: 403, error: { code: 'RPC_REFUSED', message: 'token=topsecret' } }),
    })
    await refused.forwarder.handle(draftMessage({ runId: 'run-403' }))
    expect(refused.events[0]).toMatchObject({ ok: false, status: 'failed', code: 'RPC_REFUSED' })

    const hostile = createForwarderHarness({
      sidecar: async () => ({
        ok: true,
        status: 200,
        data: { ok: true, status: 'applied <script>', code: 'Bearer sk-proj-ABCDEF123456', failure_code: null },
      }),
    })
    await hostile.forwarder.handle(draftMessage({ runId: 'run-hostile' }))
    expect(hostile.events).toEqual([
      { catId: 'cat-w6', runId: 'run-hostile', ok: false, status: 'failed', code: 'tidy_draft_forward_failed' },
    ])

    // Review request and emitResult/warn callbacks throwing never escape handle().
    const exploding = createForwarderHarness({
      emitResult: () => {
        throw new Error('window destroyed: C:\\Users\\bob\\secret.txt')
      },
      warn: () => {
        throw new Error('logger down')
      },
    })
    await expect(exploding.forwarder.handle(draftMessage({ runId: 'run-emit' }))).resolves.toMatchObject({ ok: true })
    const brokenStore = createForwarderHarness({
      resolveCatId: () => {
        throw new Error('sqlite busy at C:\\Users\\carol\\db.sqlite')
      },
      warn: message => warnings.push(message),
    })
    const storeResult = await brokenStore.forwarder.handle(draftMessage({ runId: 'run-store' }))
    expect(storeResult).toMatchObject({ ok: false, code: 'tidy_draft_invalid', catId: null })
    expect(brokenStore.posts).toHaveLength(0)
    expect(warnings.join('\n')).not.toContain('carol')
  })

  it('rejects invalid messages/drafts/bindings locally without POSTing', async () => {
    const h = createForwarderHarness({ rows: { 'session-1': null, 'session-bad': { actsFor: '../evil' } } })

    expect(await h.forwarder.handle(null)).toBeNull()
    expect(await h.forwarder.handle('tidy-draft')).toBeNull()
    expect(await h.forwarder.handle(draftMessage({ runId: '' }))).toBeNull()
    expect(await h.forwarder.handle(draftMessage({ runId: 'bad id with spaces' }))).toBeNull()
    expect(h.events).toHaveLength(0)
    expect(h.posts).toHaveLength(0)

    // Empty / whitespace draft.
    await h.forwarder.handle(draftMessage({ runId: 'run-empty', draft: '   \n\t ' }))
    // Oversized draft mirrors the sidecar 400 invalid_request contract.
    await h.forwarder.handle(draftMessage({ runId: 'run-long', draft: 'a'.repeat(CATS_TIDY_DRAFT_MAX_CHARS + 1) }))
    // No host-owned binding for the session.
    await h.forwarder.handle(draftMessage({ runId: 'run-nobind', sessionId: 'session-missing' }))
    // Binding points at a path-traversal style catId.
    await h.forwarder.handle(draftMessage({ runId: 'run-badcat', sessionId: 'session-bad' }))
    // Host says this tidy session is not bot-bound (even if a row exists).
    await h.forwarder.handle(
      draftMessage({ runId: 'run-nonbot', botOfTidyUp: false, sessionId: 'session-space' }),
    )
    // Empty sessionId.
    await h.forwarder.handle(draftMessage({ runId: 'run-nosession', sessionId: '' }))

    expect(h.posts).toHaveLength(0)
    expect(h.events.map(e => [e.runId, e.ok, e.status, e.code, e.catId])).toEqual([
      ['run-empty', false, 'failed', 'tidyUpNoDraft', null],
      ['run-long', false, 'failed', 'invalid_request', null],
      ['run-nobind', false, 'failed', 'tidy_draft_invalid', null],
      ['run-badcat', false, 'failed', 'tidy_draft_invalid', null],
      ['run-nonbot', false, 'failed', 'tidy_draft_invalid', null],
      ['run-nosession', false, 'failed', 'tidy_draft_invalid', null],
    ])
  })

  it('exposes strict status/code/response whitelists', () => {
    expect(sanitizeCatsTidyResultStatus('applied')).toBe('applied')
    expect(sanitizeCatsTidyResultStatus('unchanged')).toBe('unchanged')
    expect(sanitizeCatsTidyResultStatus('failed')).toBe('failed')
    expect(sanitizeCatsTidyResultStatus('disabled')).toBe('failed')
    expect(sanitizeCatsTidyResultStatus(undefined)).toBe('failed')
    expect(sanitizeCatsTidyResultStatus({})).toBe('failed')

    expect(sanitizeCatsTidyResultCode('tidyUpNoOps')).toBe('tidyUpNoOps')
    expect(sanitizeCatsTidyResultCode('http_502')).toBe('http_502')
    expect(sanitizeCatsTidyResultCode('RPC_REFUSED')).toBe('RPC_REFUSED')
    expect(sanitizeCatsTidyResultCode('Bearer sk-abc', 'fallback')).toBe('fallback')
    expect(sanitizeCatsTidyResultCode('arbitrary_user_text', 'fallback')).toBe('fallback')

    expect(normalizeCatsTidyResult(undefined)).toEqual({
      ok: false,
      status: 'failed',
      code: 'tidy_draft_forward_failed',
    })
    expect(normalizeCatsTidyResult({ ok: true, status: 200, data: { ok: true, status: 'applied', code: null } })).toEqual({
      ok: true,
      status: 'applied',
      code: 'tidyUpApplied',
    })
    expect(
      normalizeCatsTidyResult({ ok: true, data: { ok: false, status: 'failed', failure_code: 'tidyUpChanged' } }),
    ).toEqual({ ok: false, status: 'failed', code: 'tidyUpChanged' })
  })
})

describe('B-INDEX-W6 C4: resolveRemoteActsFor store adapter', () => {
  it('returns the stored acts_for value and fails closed to null for missing rows/errors', () => {
    const store = makeStore({
      's-owner': { actsFor: 'owner' },
      's-member': { actsFor: 'member:cat-1' },
      's-blank': { actsFor: '   ' },
      's-null': null,
    })
    expect(resolveRemoteActsFor(store, 's-owner')).toBe('owner')
    expect(resolveRemoteActsFor(store, 's-member')).toBe('member:cat-1')
    expect(resolveRemoteActsFor(store, 's-unknown')).toBeNull()
    expect(resolveRemoteActsFor(store, 's-blank')).toBeNull()
    expect(resolveRemoteActsFor(store, 's-null')).toBeNull()
    expect(resolveRemoteActsFor(store, '')).toBeNull()
    expect(resolveRemoteActsFor(store, undefined)).toBeNull()
    expect(resolveRemoteActsFor(undefined, 's-owner')).toBeNull()
    expect(resolveRemoteActsFor(null, 's-owner')).toBeNull()
    // Empty sessionIds never hit the store.
    expect(store.getActsFor).not.toHaveBeenCalledWith('')

    const throwing = {
      getActsFor: () => {
        throw new Error('db busy at C:\\Users\\carol\\db.sqlite')
      },
    }
    expect(resolveRemoteActsFor(throwing, 's-owner')).toBeNull()
    const malformed: Array<{ getActsFor(id: string): { actsFor?: unknown } | null }> = [
      { getActsFor: () => ({ actsFor: 42 }) },
      { getActsFor: () => ({ actsFor: { nested: true } }) },
      { getActsFor: () => ({}) },
    ]
    for (const candidate of malformed) {
      expect(resolveRemoteActsFor(candidate, 's-owner')).toBeNull()
    }
  })
})

describe('B-INDEX-W6 C4: RemoteService resolver plumbing', () => {
  it('stores the optional 6th constructor argument and stays compatible with 5-arg callers', () => {
    const resolver: RemoteActsForResolver = sessionId => (sessionId === 's-1' ? 'owner' : null)
    const withResolver = new RemoteService(
      'https://unit-test.invalid',
      join(tmpdir(), `remote-w6-${randomUUID()}.enc`),
      {} as RemoteHostClient,
      () => process.cwd(),
      vi.fn(),
      resolver,
    )
    expect(withResolver.getActsForResolver()).toBe(resolver)

    const legacy = new RemoteService(
      'https://unit-test.invalid',
      join(tmpdir(), `remote-w6-${randomUUID()}.enc`),
      {} as RemoteHostClient,
      () => process.cwd(),
      vi.fn(),
    )
    expect(legacy.getActsForResolver()).toBeUndefined()
  })

  it('createRemoteBridgeForPhone hands resolveActsFor to the real RemoteBridge as its rpc option', async () => {
    const makeBridge = (resolveActsFor?: RemoteActsForResolver) => {
      const replies: Array<Record<string, any>> = []
      const host = {
        call: vi.fn(async () => {
          throw new Error('host.call should not be reached by session.unsubscribe')
        }),
        ensureStarted: vi.fn(async () => undefined),
        subscribeEvents: vi.fn(() => () => undefined),
      } as unknown as RemoteHostClient
      const bridge: RemoteBridge = createRemoteBridgeForPhone(
        host,
        { workspaces: () => [], workspaceIds: () => [], writableWorkspaceIds: () => [] },
        reply => {
          replies.push(reply as unknown as Record<string, any>)
        },
        { queue: {} as never, phoneId: 'phone-w6', trusted: () => true },
        resolveActsFor,
      )
      return { bridge, replies }
    }
    const askUnsubscribe = async (bridge: RemoteBridge) => {
      const id = randomUUID()
      await bridge.receive({
        version: REMOTE_VERSION,
        id,
        request: { method: 'session.unsubscribe', params: { sessionId: 'session-w6' } },
      })
      return id
    }

    // Resolver returns owner: the owner-only write-shaped RPC is allowed.
    const ownerLookup = vi.fn<RemoteActsForResolver>(() => 'owner')
    const owner = makeBridge(ownerLookup)
    const ownerId = await askUnsubscribe(owner.bridge)
    expect(ownerLookup).toHaveBeenCalledWith('session-w6')
    expect(owner.replies).toEqual([{ type: 'response', id: ownerId, result: true }])

    // Resolver finds no binding (null): fail-closed refusal, not legacy owner.
    const nullLookup = vi.fn<RemoteActsForResolver>(() => null)
    const missing = makeBridge(nullLookup)
    const missingId = await askUnsubscribe(missing.bridge)
    expect(nullLookup).toHaveBeenCalledWith('session-w6')
    expect(missing.replies).toEqual([
      { type: 'response', id: missingId, error: { code: 'RPC_REFUSED', message: '远程请求被拒绝' } },
    ])

    // A non-owner binding is refused as well.
    const member = makeBridge(() => 'member:cat-1')
    const memberId = await askUnsubscribe(member.bridge)
    expect(member.replies[0]).toMatchObject({ type: 'response', id: memberId, error: { code: 'RPC_REFUSED' } })

    // Legacy bridge without a resolver keeps the historical owner default.
    const legacy = makeBridge(undefined)
    const legacyId = await askUnsubscribe(legacy.bridge)
    expect(legacy.replies).toEqual([{ type: 'response', id: legacyId, result: true }])
  })

  it('wires the resolver from the live CatsHostMetaStore into index.ts without falling back to owner', () => {
    const indexSource = readRepoFile('src/main/index.ts')
    expect(indexSource).toContain("import { RemoteService, resolveRemoteActsFor } from './remote/RemoteService'")
    expect(indexSource).toContain("import { CatsTidyDraftForwarder } from './cats/catsTidyDraftForwarder'")
    // index passes a resolver that queries the live store via the real getActsFor record shape.
    expect(indexSource).toMatch(
      /new RemoteService\([^\n]*, \(\) => currentWorkspace, updateRemoteTray, sessionId => resolveRemoteActsFor\(catsHostMeta, sessionId\)\)/,
    )
    expect(indexSource).toContain('catsHostMeta?.getActsFor(sessionId)?.catId ?? null')
    expect(indexSource).not.toContain('catsHostMeta?.getActsFor(sessionId)?.actsFor ?? null')

    // Mirror that expression against a fake store at runtime: found -> catId (NOT actsFor), missing/throw -> null.
    const resolver = (catsHostMeta: ReturnType<typeof makeStore> | undefined, sessionId: string) => {
      try {
        return catsHostMeta?.getActsFor(sessionId)?.catId ?? null
      } catch {
        return null
      }
    }
    expect(resolver(makeStore({ 'session-1': { catId: 'cat-w6', actsFor: 'owner' } }), 'session-1')).toBe('cat-w6')
    expect(resolver(makeStore({ 'session-1': { catId: 'cat-w6', actsFor: 'member:someone' } }), 'session-1')).toBe('cat-w6')
    expect(resolver(makeStore({ 'session-1': { catId: 'cat-w6' } }), 'session-1')).toBe('cat-w6')
    expect(resolver(makeStore({ 'session-1': { actsFor: 'owner' } }), 'session-1')).toBeNull()
    expect(resolver(makeStore({}), 'session-1')).toBeNull()
    expect(resolver(undefined, 'session-1')).toBeNull()
    expect(
      resolver(
        {
          getActsFor: () => {
            throw new Error('boom')
          },
        },
        'session-1',
      ),
    ).toBeNull()
  })
})

describe('B-INDEX-W6 C1: index.ts wiring (static + behavioural guards)', () => {
  const indexSource = readRepoFile('src/main/index.ts')
  const forwarderSource = readRepoFile('src/main/cats/catsTidyDraftForwarder.ts')

  it('assigns client.onTidyDraft in createAgentHost and routes it only through the forwarder', () => {
    const hostBlock = indexSource.slice(
      indexSource.indexOf('async function createAgentHost()'),
      indexSource.indexOf('/** 自动化 run 状态'),
    )
    expect(hostBlock).toContain('client.onTidyDraft = message => { void catsTidyDraftForwarder.handle(message) }')
    // tidy-draft must never be pushed into the agent:event-batch callback.
    const batchCallback = hostBlock.slice(hostBlock.indexOf('}, batch => {'), hostBlock.indexOf('client.onCronRun'))
    expect(batchCallback).toContain("mainWindow.webContents.send('agent:event-batch', batch)")
    expect(batchCallback).not.toMatch(/tidy/i)

    const forwarderBlock = indexSource.slice(
      indexSource.indexOf('const catsTidyDraftForwarder = new CatsTidyDraftForwarder({'),
      indexSource.indexOf('async function createAgentHost()'),
    )
    expect(forwarderBlock).toContain("mainWindow.webContents.send('cats-tidy:result', payload)")
    expect(forwarderBlock).toContain('requestCatsSidecarPassthrough(method, path, body)')
    expect(forwarderBlock).toContain('catsHostMeta?.getActsFor(sessionId)?.catId ?? null')
    // The forwarder delegates path/body construction (and catId encoding) to the pure module.
    expect(forwarderSource).toContain('const path = `/api/cats/${encodeURIComponent(catId)}/tidy-up/draft`')
    expect(forwarderSource).toContain('const body = { draft, run_id: runId, session_id: sessionId }')
  })

  it('keeps the pre-existing B-INDEX tidy wiring invariants intact', () => {
    // These literals are asserted by tests/node/CatsFinalWiring.test.ts; guard against accidental drift.
    expect(indexSource.split('startCatsAutomationIfAllowed()').length - 1).toBe(5)
    expect(indexSource).toContain("registerGatedIpcHandler('cats-tidy:get'")
    expect(indexSource).not.toContain('assertWritable')
    expect(forwarderSource).not.toContain('electron')
    expect(forwarderSource).not.toContain("from 'node:")
    expect(forwarderSource).not.toContain('webContents')
  })
})

describe('B-INDEX-W6-FOLLOWUP: runtime path wiring in index.ts', () => {
  const indexSource = readRepoFile('src/main/index.ts')

  it('calls resolveCatsRuntimePaths with Electron state and passes all three paths to CatsSidecarManager', () => {
    expect(indexSource).toContain("import { resolveCatsRuntimePaths } from './cats/catsRuntimePaths'")
    expect(indexSource).not.toContain('resolveCatsHostScriptPath')
    const start = indexSource.indexOf('const catsRuntimePaths = resolveCatsRuntimePaths({')
    expect(start).toBeGreaterThan(0)
    const end = indexSource.indexOf('agentHostRunner: catsAgentHostRunner', start)
    const block = indexSource.slice(start, end)
    expect(block).toContain('env: process.env,')
    expect(block).toContain('isPackaged: app.isPackaged,')
    expect(block).toContain('resourcesPath: process.resourcesPath,')
    expect(block).toContain('appPath: app.getAppPath(),')
    expect(block).not.toContain('devDefaultRepoPath')

    const managerAt = block.indexOf('new CatsSidecarManager({')
    expect(managerAt).toBeGreaterThan(block.indexOf('const catsRuntimePaths = resolveCatsRuntimePaths({'))
    const managerBlock = block.slice(managerAt)
    expect(managerBlock).toContain('scriptPath: catsRuntimePaths.scriptPath,')
    expect(managerBlock).toContain('catsRepoPath: catsRuntimePaths.catsRepoPath,')
    expect(managerBlock).toContain('pythonPath: catsRuntimePaths.pythonPath,')
    // The old partial wiring (script resolver + raw env repo) must be gone.
    expect(indexSource).not.toContain('catsRepoPath: process.env.CATS_REPO_PATH || undefined')
  })

  it('resolves packaged builds to <resources>/cats-runtime while keeping dev defaults/env overrides', () => {
    const root = mkdtempSync(join(tmpdir(), 'cats-w6-followup-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const resources = join(root, 'resources')
    mkdirSync(join(resources, 'sidecar'), { recursive: true })
    mkdirSync(join(resources, 'cats-runtime', 'python'), { recursive: true })
    writeFileSync(join(resources, 'sidecar', 'cats_host.py'), '# staged host script')
    writeFileSync(join(resources, 'cats-runtime', 'python', 'python.exe'), '')

    const packaged = resolveCatsRuntimePaths({
      env: {},
      isPackaged: true,
      resourcesPath: resources,
      appPath: join(root, 'app.asar'),
    })
    expect(packaged).toEqual({
      catsRepoPath: join(resources, 'cats-runtime'),
      pythonPath: join(resources, 'cats-runtime', 'python', 'python.exe'),
      scriptPath: join(resources, 'sidecar', 'cats_host.py'),
      source: 'packaged',
    })

    const packagedEnv = resolveCatsRuntimePaths({
      env: {
        CATS_REPO_PATH: join(root, 'env-repo'),
        CATS_PYTHON: join(root, 'env-python.exe'),
        CATS_HOST_SCRIPT: join(root, 'env-host.py'),
      },
      isPackaged: true,
      resourcesPath: resources,
      appPath: join(root, 'app.asar'),
    })
    expect(packagedEnv).toEqual({
      catsRepoPath: join(root, 'env-repo'),
      pythonPath: join(root, 'env-python.exe'),
      scriptPath: join(root, 'env-host.py'),
      source: 'env',
    })

    const devAppPath = join(root, 'dev-app')
    const dev = resolveCatsRuntimePaths({
      env: {},
      isPackaged: false,
      resourcesPath: join(root, 'empty-resources'),
      appPath: devAppPath,
    })
    expect(dev.catsRepoPath).toBe('D:\\workspace\\nexuscode\\cats')
    expect(dev.scriptPath).toBe(join(devAppPath, 'sidecar', 'cats_host.py'))
    const devVenvPython =
      process.platform === 'win32'
        ? join(dev.catsRepoPath, '.venv', 'Scripts', 'python.exe')
        : join(dev.catsRepoPath, '.venv', 'bin', 'python')
    const devStagedPython = join(
      dev.catsRepoPath,
      'python',
      process.platform === 'win32' ? 'python.exe' : 'python',
    )
    expect([devVenvPython, devStagedPython]).toContain(dev.pythonPath)

    // Dev env overrides keep parity with the previous index.ts behavior.
    const devEnv = resolveCatsRuntimePaths({
      env: {
        CATS_REPO_PATH: join(root, 'dev-repo'),
        CATS_PYTHON: join(root, 'dev-python.exe'),
        CATS_HOST_SCRIPT: join(root, 'dev-host.py'),
      },
      isPackaged: false,
      resourcesPath: join(root, 'empty-resources'),
      appPath: devAppPath,
    })
    expect(devEnv).toEqual({
      catsRepoPath: join(root, 'dev-repo'),
      pythonPath: join(root, 'dev-python.exe'),
      scriptPath: join(root, 'dev-host.py'),
      source: 'env',
    })
  })
})

describe('B-INDEX-W6-FOLLOWUP: gated IPC structured failure envelope', () => {
  const indexSource = readRepoFile('src/main/index.ts')

  it('returns redacted { ok:false, status, error:{code,message} } instead of throwing across Electron IPC', () => {
    const wrapperStart = indexSource.indexOf('function registerGatedIpcHandler(')
    const wrapperEnd = indexSource.indexOf('/**\n * Permission value validation', wrapperStart)
    const wrapper = indexSource.slice(wrapperStart, wrapperEnd)
    expect(wrapper).toContain('return toGatedIpcFailure(error)')
    expect(wrapper).not.toContain('throw toRedactedIpcError(error)')
    expect(wrapper.indexOf('guardDeclaredIpcRpc(rpcMethod)')).toBeLessThan(
      wrapper.indexOf('return await handler(event, ...args)'),
    )

    const helperStart = indexSource.indexOf('function toGatedIpcFailure(')
    const helper = indexSource.slice(helperStart, wrapperStart)
    expect(helper).toContain('const redacted = toRedactedIpcError(error)')
    expect(helper).toContain(
      "typeof redacted.status === 'number' && Number.isFinite(redacted.status) ? redacted.status : 500",
    )
    expect(helper).toContain('ok: false,')
    expect(helper).toContain('status,')
    expect(helper).toContain("error: { code: redacted.code || 'IPC_ERROR', message: redacted.message }")

    // Redaction path still guarantees client-safe messages.
    const redactedHelperStart = indexSource.indexOf('function toRedactedIpcError(')
    const redactedHelper = indexSource.slice(redactedHelperStart, helperStart)
    expect(redactedHelper).toContain('redactClientError(error)')
    expect(redactedHelper).toContain("source.code ? source.code : 'IPC_ERROR'")
  })

  it('keeps every gated channel registered exactly once on the structured wrapper boundary', () => {
    const gatedChannels = [
      'agent:set-permission-mode',
      'agent:get-permission-mode',
      'cats-meta:set-cat-permission-mode',
      'cats-tidy:get',
      'cats-tidy:runs',
      'cats-tidy:now',
      'cats-tidy:undo',
      'cats-memory:history',
      'cats-memory:undo',
      'cats-host:status',
    ]
    for (const channel of gatedChannels) {
      const literal = `registerGatedIpcHandler('${channel}'`
      expect(indexSource.split(literal).length - 1).toBe(1)
    }
    // Direct ipcMain.handle channels stay separate; none of the gated ones bypass the wrapper.
    for (const channel of gatedChannels) {
      expect(indexSource).not.toContain(`ipcMain.handle('${channel}'`)
    }
  })
})

describe('B-INDEX-W6-FOLLOWUP: renderer catsApi surfaces structured failures', () => {
  it('throws CatsApiError with real status/code/message for tidy, memory and host envelopes', async () => {
    const fakeWindow = {
      electronAPI: {
        cats: {
          tidy: {
            now: vi.fn(async () => ({
              ok: false,
              status: 403,
              error: { code: 'rpc_not_declared', message: 'RPC refused: cats.tidy.now (rpc_not_declared)' },
            })),
          },
          memory: {
            history: vi.fn(async () => ({
              ok: false,
              status: 400,
              error: { code: 'invalid_request', message: 'invalid cat_id' },
            })),
          },
          host: {
            getStatus: vi.fn(async () => ({
              ok: false,
              status: 403,
              error: { code: 'rpc_refused', message: 'RPC refused: host.runtime.status (rpc_refused)' },
            })),
          },
          setCatPermissionMode: vi.fn(async () => ({
            ok: false,
            status: 403,
            error: { code: 'rpc_refused', message: 'RPC refused: permission.set (rpc_refused)' },
          })),
        },
      },
    }
    const previousWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = fakeWindow
    try {
      const { catsTidyApi, catsMemoryApi, catsHostApi, CatsApiError } = await import(
        '../../src/renderer/src/services/catsApi'
      )
      const expectCatsError = async (
        pending: Promise<unknown>,
        expected: { status: number; code: string; message: string },
      ) => {
        const caught = await pending.then(
          () => null,
          error => error,
        )
        expect(caught).toBeInstanceOf(CatsApiError)
        expect((caught as InstanceType<typeof CatsApiError>).status).toBe(expected.status)
        expect((caught as InstanceType<typeof CatsApiError>).code).toBe(expected.code)
        expect((caught as InstanceType<typeof CatsApiError>).message).toBe(expected.message)
      }

      await expectCatsError(catsTidyApi.now('cat-1'), {
        status: 403,
        code: 'rpc_not_declared',
        message: 'RPC refused: cats.tidy.now (rpc_not_declared)',
      })
      await expectCatsError(catsMemoryApi.history('cat-1'), {
        status: 400,
        code: 'invalid_request',
        message: 'invalid cat_id',
      })
      await expectCatsError(catsHostApi.getStatus(), {
        status: 403,
        code: 'rpc_refused',
        message: 'RPC refused: host.runtime.status (rpc_refused)',
      })
      await expectCatsError(catsHostApi.setCatPermissionMode('cat-1', 'auto'), {
        status: 403,
        code: 'rpc_refused',
        message: 'RPC refused: permission.set (rpc_refused)',
      })
      expect(fakeWindow.electronAPI.cats.tidy.now).toHaveBeenCalledWith('cat-1', undefined)
      expect(fakeWindow.electronAPI.cats.memory.history).toHaveBeenCalledWith('cat-1', undefined)
      expect(fakeWindow.electronAPI.cats.host.getStatus).toHaveBeenCalledTimes(1)
      expect(fakeWindow.electronAPI.cats.setCatPermissionMode).toHaveBeenCalledWith('cat-1', 'auto')
    } finally {
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = previousWindow
    }
  })

  it('keeps envelope decoding for both bridge-call and sidecar-passthrough results', () => {
    const catsApiSource = readRepoFile('src/renderer/src/services/catsApi.ts')
    expect(catsApiSource).toContain('maybeEnvelope.ok === false')
    expect(catsApiSource).toContain('throw new CatsApiError(status, code, message)')
    expect(catsApiSource).toContain('throw new CatsApiError(status, code, message, envelope.data')
    expect(catsApiSource).toContain("throw new CatsApiError(503, 'cats_ipc_invalid_response'")
  })
})