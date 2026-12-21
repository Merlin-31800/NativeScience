/**
 * B-ITEMS-HOST contract test (P2-C / P0A §6.6.4).
 *
 * Verifies end-to-end through a fake ipcMain + fake sidecar manager:
 *  - the 18 `cats-items:*` channels and shared types/envelopes
 *  - every channel's success envelope and normalized error envelope
 *  - mock sidecar error normalization (canonical, legacy, bridge-level, thrown)
 *  - forged renderer headers (X-Cats-Call-Cat-Id / Run-Id / Internal-Items / CSRF)
 *    are stripped; identity only comes from the main-process service context
 *  - invalid path/id and missing fields are rejected at the IPC boundary
 *  - `cats-items:mail-sent` is restricted to the owner/internal service path
 *  - `read_only` passes through untouched
 *  - preload exposes the typed `catsItems` bridge and main wires the registrar
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, beforeEach } from 'vitest'
import {
  CATS_ITEMS_BRIDGE_KEY,
  CATS_ITEMS_CHANNELS,
  CATS_ITEMS_CHANNEL_LIST,
  ITEM_ERROR_CODES,
  ITEM_ERROR_STATUS,
  type CatsItemsBridge,
  type CatsItemsChannel,
} from '../src/shared/catsItems'
import {
  CatsItemsService,
  handleCatsItemsIpcRequest,
  registerCatsItemsIpc,
  toIpcFailure,
  type CatsItemsIpcMainLike,
  type CatsItemsSidecarClient,
  type RegisterCatsItemsIpcOptions,
} from '../src/main/cats/CatsItemsService'
import type { CatsBridgeRequest, CatsBridgeResponse } from '../src/shared/catsBridgeTypes'

const REPO_ROOT = path.resolve(process.cwd())

function ok(data: unknown, status = 200): CatsBridgeResponse {
  return { ok: true, status, data }
}

function fail(status: number, body?: unknown, error?: { code: string; message: string }): CatsBridgeResponse {
  const res: CatsBridgeResponse = { ok: false, status }
  if (body !== undefined) res.data = body
  if (error !== undefined) res.error = error
  return res
}

interface FakeIpc extends CatsItemsIpcMainLike {
  handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
}

function createFakeIpc(): FakeIpc {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  return {
    handlers,
    handle(channel, listener) {
      if (handlers.has(channel)) throw new Error(`duplicate handler: ${channel}`)
      handlers.set(channel, listener)
    },
    async invoke(channel, ...args) {
      const listener = handlers.get(channel)
      if (!listener) throw new Error(`no handler registered for ${channel}`)
      return listener({ senderFrame: { url: 'file://renderer/index.html' } }, ...args)
    },
  }
}

class FakeSidecar implements CatsItemsSidecarClient {
  calls: CatsBridgeRequest[] = []
  responder: (req: CatsBridgeRequest) => CatsBridgeResponse | Promise<CatsBridgeResponse> = () => ok({})

  async request(req: CatsBridgeRequest): Promise<CatsBridgeResponse> {
    this.calls.push(JSON.parse(JSON.stringify(req)) as CatsBridgeRequest)
    return this.responder(req)
  }
}

const ITEM = {
  item_uid: 'item_1',
  cat_id: 'cat_1',
  title: 'Ship items host',
  state: 'working',
  status: 'working',
  version: 2,
  number: 1,
  description: '',
  done_means: null,
  chat_id: 'cat_1',
  snoozed: false,
  stale: false,
  links: [],
  links_fingerprint: 'fp',
  mail_summary: { owed: 0, sent: 0, last_owed_event: null },
}

const MUTATION = {
  item: ITEM,
  events: [],
  event: null,
  action: 'e10',
  version: 2,
  links: [],
  links_fingerprint: 'fp',
}

const LIST_BODY = {
  items: [ITEM],
  count: 1,
  next_cursor: null,
  counts: { open: 1, needs_you: 0, stale: 0 },
  read_only: false,
}

const SHOW_BODY = {
  item: ITEM,
  links: [],
  links_fingerprint: 'fp',
  mail_summary: { owed: 0, sent: 0, last_owed_event: null },
  events: [],
  wait: null,
  read_only: false,
}

const EVENTS_BODY = { events: [], next_cursor: null, read_only: false }
const OWED_BODY = { mail: [], count: 0, read_only: false }
const SENT_BODY = {
  event_id: 'e12',
  mail: 'sent',
  action: 'e10',
  chat_id: 'cat_1',
  sent_at: '2026-12-21T00:00:00Z',
}

interface Fixture {
  bridgeMethod: keyof CatsItemsBridge
  channelKey: keyof typeof CATS_ITEMS_CHANNELS
  channel: CatsItemsChannel
  payload: Record<string, unknown>
  method: string
  path: string
  body?: unknown
  response: unknown
  expectedData?: unknown
  idempotencyKey?: string
}

const FIXTURES: Fixture[] = [
  {
    bridgeMethod: 'list',
    channelKey: 'list',
    channel: 'cats-items:list',
    payload: { query: { status: 'working' } },
    method: 'GET',
    path: '/api/cats/items?status=working',
    response: LIST_BODY,
  },
  {
    bridgeMethod: 'show',
    channelKey: 'show',
    channel: 'cats-items:show',
    payload: { id: 'item_1' },
    method: 'GET',
    path: '/api/cats/items/item_1',
    response: SHOW_BODY,
  },
  {
    bridgeMethod: 'add',
    channelKey: 'add',
    channel: 'cats-items:add',
    payload: { input: { title: 'New item' }, idempotencyKey: 'idem-1' },
    method: 'POST',
    path: '/api/cats/items',
    body: { title: 'New item' },
    idempotencyKey: 'idem-1',
    response: MUTATION,
  },
  {
    bridgeMethod: 'set',
    channelKey: 'set',
    channel: 'cats-items:set',
    payload: { id: 'item_1', input: { expected_version: 2, title: 'Renamed' } },
    method: 'PATCH',
    path: '/api/cats/items/item_1',
    body: { expected_version: 2, title: 'Renamed' },
    response: MUTATION,
  },
  {
    bridgeMethod: 'comment',
    channelKey: 'comment',
    channel: 'cats-items:comment',
    payload: { id: 'item_1', input: { text: 'hello', expected_version: 2 } },
    method: 'POST',
    path: '/api/cats/items/item_1/comment',
    body: { text: 'hello', expected_version: 2 },
    response: MUTATION,
  },
  {
    bridgeMethod: 'done',
    channelKey: 'done',
    channel: 'cats-items:done',
    payload: { id: 'item_1', input: { expected_version: 2 } },
    method: 'POST',
    path: '/api/cats/items/item_1/done',
    body: { expected_version: 2 },
    response: MUTATION,
  },
  {
    bridgeMethod: 'cancel',
    channelKey: 'cancel',
    channel: 'cats-items:cancel',
    payload: { id: 'item_1', input: { reason: 'duplicate', expected_version: 2 } },
    method: 'POST',
    path: '/api/cats/items/item_1/cancel',
    body: { reason: 'duplicate', expected_version: 2 },
    response: MUTATION,
  },
  {
    bridgeMethod: 'link',
    channelKey: 'link',
    channel: 'cats-items:link',
    payload: { id: 'item_1', input: { kind: 'url', ref: 'https://example.com/x', expected_version: 2 } },
    method: 'POST',
    path: '/api/cats/items/item_1/link',
    body: { kind: 'url', ref: 'https://example.com/x', expected_version: 2 },
    response: MUTATION,
  },
  {
    bridgeMethod: 'unlink',
    channelKey: 'unlink',
    channel: 'cats-items:unlink',
    payload: { id: 'item_1', input: { kind: 'url', ref: 'https://example.com/x', expected_version: 2 } },
    method: 'POST',
    path: '/api/cats/items/item_1/unlink',
    body: { kind: 'url', ref: 'https://example.com/x', expected_version: 2 },
    response: MUTATION,
  },
  {
    bridgeMethod: 'reassign',
    channelKey: 'reassign',
    channel: 'cats-items:reassign',
    payload: { id: 'item_1', input: { assignee_kind: 'owner', assignee_id: null, expected_version: 2 } },
    method: 'POST',
    path: '/api/cats/items/item_1/reassign',
    body: { assignee_kind: 'owner', assignee_id: null, expected_version: 2 },
    response: MUTATION,
  },
  {
    bridgeMethod: 'snooze',
    channelKey: 'snooze',
    channel: 'cats-items:snooze',
    payload: { id: 'item_1', input: { expected_version: 2, days: 3 } },
    method: 'POST',
    path: '/api/cats/items/item_1/snooze',
    body: { expected_version: 2, days: 3 },
    response: MUTATION,
  },
  {
    bridgeMethod: 'unsnooze',
    channelKey: 'unsnooze',
    channel: 'cats-items:unsnooze',
    payload: { id: 'item_1', input: { expected_version: 2 } },
    method: 'POST',
    path: '/api/cats/items/item_1/unsnooze',
    body: { expected_version: 2 },
    response: MUTATION,
  },
  {
    bridgeMethod: 'decide',
    channelKey: 'decide',
    channel: 'cats-items:decide',
    payload: { id: 'item_1', input: { decision: 'approve', reason: 'ok', expected_version: 2 } },
    method: 'POST',
    path: '/api/cats/items/item_1/decide',
    body: { decision: 'approve', reason: 'ok', expected_version: 2 },
    response: { ...MUTATION, decision: 'approve', approval_event_id: 'e10' },
  },
  {
    bridgeMethod: 'reopen',
    channelKey: 'reopen',
    channel: 'cats-items:reopen',
    payload: { id: 'item_1', input: { expected_version: 2, status: 'working' } },
    method: 'POST',
    path: '/api/cats/items/item_1/reopen',
    body: { expected_version: 2, status: 'working' },
    response: MUTATION,
  },
  {
    bridgeMethod: 'opened',
    channelKey: 'opened',
    channel: 'cats-items:opened',
    payload: { id: 'item_1' },
    method: 'POST',
    path: '/api/cats/items/item_1/opened',
    body: {},
    response: { item: ITEM },
    expectedData: ITEM,
  },
  {
    bridgeMethod: 'events',
    channelKey: 'events',
    channel: 'cats-items:events',
    payload: { id: 'item_1', page: { limit: 5 } },
    method: 'GET',
    path: '/api/cats/items/item_1/events?limit=5',
    response: EVENTS_BODY,
  },
  {
    bridgeMethod: 'listOwedMail',
    channelKey: 'mailOwed',
    channel: 'cats-items:mail-owed',
    payload: { query: { limit: 10 } },
    method: 'GET',
    path: '/api/cats/items/mail/owed?limit=10',
    response: OWED_BODY,
  },
  {
    bridgeMethod: 'markMailSent',
    channelKey: 'mailSent',
    channel: 'cats-items:mail-sent',
    payload: { eventId: 'e12' },
    method: 'POST',
    path: '/api/cats/items/mail/e12/sent',
    body: {},
    response: SENT_BODY,
  },
]

function makeOptions(sidecar: FakeSidecar, overrides: Partial<RegisterCatsItemsIpcOptions> = {}): RegisterCatsItemsIpcOptions {
  return {
    getService: () => new CatsItemsService(sidecar),
    ...overrides,
  }
}

function expectErrorEnvelope(
  result: unknown,
  expected: { code: string; status: number; message?: string; details?: unknown }
): void {
  expect(result).toHaveProperty('ok', false)
  const envelope = result as { ok: false; error: Record<string, unknown> }
  expect(Object.keys(envelope).sort()).toEqual(['error', 'ok'])
  const error = envelope.error
  expect(error.code).toBe(expected.code)
  expect(error.status).toBe(expected.status)
  expect(typeof error.message).toBe('string')
  expect((error.message as string).length).toBeGreaterThan(0)
  if (expected.message !== undefined) expect(error.message).toBe(expected.message)
  if (expected.details !== undefined) expect(error.details).toEqual(expected.details)
  // plain envelope only: no stack, no Error instance, no transport secrets
  for (const key of Object.keys(error)) {
    expect(['code', 'message', 'status', 'details']).toContain(key)
  }
  expect(error.stack).toBeUndefined()
  expect(() => JSON.stringify(envelope)).not.toThrow()
}

describe('catsItems shared contract', () => {
  it('declares exactly the 18 canonical cats-items:* channels and 8 error codes', () => {
    const expectedChannels = [
      'cats-items:list',
      'cats-items:show',
      'cats-items:add',
      'cats-items:set',
      'cats-items:comment',
      'cats-items:done',
      'cats-items:cancel',
      'cats-items:link',
      'cats-items:unlink',
      'cats-items:reassign',
      'cats-items:snooze',
      'cats-items:unsnooze',
      'cats-items:decide',
      'cats-items:reopen',
      'cats-items:opened',
      'cats-items:events',
      'cats-items:mail-owed',
      'cats-items:mail-sent',
    ]
    expect(CATS_ITEMS_CHANNEL_LIST).toHaveLength(18)
    expect(new Set(CATS_ITEMS_CHANNEL_LIST).size).toBe(18)
    expect([...CATS_ITEMS_CHANNEL_LIST]).toEqual(expectedChannels)
    expect(Object.values(CATS_ITEMS_CHANNELS)).toEqual(expectedChannels)
    expect(CATS_ITEMS_BRIDGE_KEY).toBe('catsItems')

    expect([...ITEM_ERROR_CODES]).toEqual([
      'not_found',
      'item_closed',
      'not_owner',
      'items_read_only',
      'items_unavailable',
      'item_changed',
      'item_has_open_work',
      'question_closed',
    ])
    expect(ITEM_ERROR_STATUS).toMatchObject({
      not_found: 404,
      item_closed: 409,
      not_owner: 403,
      items_read_only: 409,
      items_unavailable: 503,
      item_changed: 409,
      item_has_open_work: 409,
      question_closed: 409,
    })
    expect(Object.keys(CATS_ITEMS_CHANNELS)).toHaveLength(18)
    expect(FIXTURES.map(f => f.bridgeMethod).sort()).toEqual(
      [
        'add',
        'cancel',
        'comment',
        'decide',
        'done',
        'events',
        'link',
        'list',
        'listOwedMail',
        'markMailSent',
        'opened',
        'reassign',
        'reopen',
        'set',
        'show',
        'snooze',
        'unlink',
        'unsnooze',
      ].sort()
    )
  })
})

describe('catsItems IPC — registration + success envelopes for all 18 channels', () => {
  let ipc: FakeIpc
  let sidecar: FakeSidecar

  beforeEach(() => {
    ipc = createFakeIpc()
    sidecar = new FakeSidecar()
    registerCatsItemsIpc(ipc, makeOptions(sidecar))
  })

  it('registers every channel once via registerCatsItemsIpc', () => {
    expect(ipc.handlers.size).toBe(18)
    for (const channel of CATS_ITEMS_CHANNEL_LIST) expect(ipc.handlers.has(channel)).toBe(true)
  })

  it('returns {ok:true,data} and calls the right sidecar route for every channel', async () => {
    for (const fixture of FIXTURES) {
      sidecar.calls.length = 0
      sidecar.responder = () => ok(fixture.response, fixture.bridgeMethod === 'add' ? 201 : 200)
      const result = await ipc.invoke(fixture.channel, fixture.payload)
      expect(result, fixture.channel).toEqual({
        ok: true,
        data: fixture.expectedData !== undefined ? fixture.expectedData : fixture.response,
      })
      expect(Object.keys(result as object).sort(), fixture.channel).toEqual(['data', 'ok'])
      expect(sidecar.calls, fixture.channel).toHaveLength(1)
      const req = sidecar.calls[0]
      expect(req.method, fixture.channel).toBe(fixture.method)
      expect(req.path, fixture.channel).toBe(fixture.path)
      if (fixture.body !== undefined) expect(req.body, fixture.channel).toEqual(fixture.body)
      else expect(req.body, fixture.channel).toBeUndefined()
      if (fixture.idempotencyKey) {
        expect(req.headers, fixture.channel).toEqual({ 'Idempotency-Key': fixture.idempotencyKey })
      } else {
        // owner-scoped service never sends forged/caller headers
        expect(req.headers, fixture.channel).toBeUndefined()
      }
    }
  })

  it('passes read_only responses through the envelope unchanged', async () => {
    const readOnlyList = { ...LIST_BODY, read_only: true, read_only_reason: 'upstream_schema_newer' }
    sidecar.responder = () => ok(readOnlyList)
    const listed = await ipc.invoke(CATS_ITEMS_CHANNELS.list, { query: {} })
    expect(listed).toEqual({ ok: true, data: readOnlyList })
    expect((listed as { ok: true; data: typeof readOnlyList }).data.read_only).toBe(true)
    expect((listed as { ok: true; data: typeof readOnlyList }).data.read_only_reason).toBe('upstream_schema_newer')

    const readOnlyOwed = { ...OWED_BODY, read_only: true, read_only_reason: 'snapshot_unavailable' }
    sidecar.responder = () => ok(readOnlyOwed)
    expect(await ipc.invoke(CATS_ITEMS_CHANNELS.mailOwed, {})).toEqual({ ok: true, data: readOnlyOwed })

    const readOnlyEvents = { ...EVENTS_BODY, read_only: true, read_only_reason: 'adapter_schema_newer' }
    sidecar.responder = () => ok(readOnlyEvents)
    expect(await ipc.invoke(CATS_ITEMS_CHANNELS.events, { id: 'item_1' })).toEqual({ ok: true, data: readOnlyEvents })

    sidecar.responder = () =>
      fail(409, {
        error: { code: 'items_read_only', message: 'items are read-only', details: { reason: 'upstream_schema_newer' } },
      })
    const denied = await ipc.invoke(CATS_ITEMS_CHANNELS.cancel, { id: 'item_1', input: { reason: 'x', expected_version: 1 } })
    expectErrorEnvelope(denied, {
      code: 'items_read_only',
      status: 409,
      message: 'items are read-only',
      details: { reason: 'upstream_schema_newer' },
    })
  })
})

describe('catsItems IPC — error envelopes for all 18 channels', () => {
  let ipc: FakeIpc
  let sidecar: FakeSidecar

  beforeEach(() => {
    ipc = createFakeIpc()
    sidecar = new FakeSidecar()
    registerCatsItemsIpc(ipc, makeOptions(sidecar))
  })

  it('returns a normalized {ok:false,error} envelope for sidecar errors on every channel', async () => {
    const codes = [...ITEM_ERROR_CODES]
    for (let i = 0; i < FIXTURES.length; i += 1) {
      const fixture = FIXTURES[i]
      const code = codes[i % codes.length]
      const status = ITEM_ERROR_STATUS[code]
      const details = i % 3 === 0 ? { reason: `detail-${i}` } : undefined
      sidecar.responder = () =>
        fail(status, { error: { code, message: `msg:${code}:${fixture.channel}`, ...(details ? { details } : {}) } })
      const result = await ipc.invoke(fixture.channel, fixture.payload)
      expectErrorEnvelope(result, {
        code,
        status,
        message: `msg:${code}:${fixture.channel}`,
        details,
      })
    }
    // error envelope never throws, even when responder rejects
    sidecar.responder = () => {
      throw new Error('sidecar socket closed secret-internal-token')
    }
    const thrown = await ipc.invoke(CATS_ITEMS_CHANNELS.list, { query: {} })
    expectErrorEnvelope(thrown, { code: 'items_unavailable', status: 503 })
    expect(JSON.stringify(thrown)).not.toContain('secret-internal-token')
  })

  it('normalizes legacy sidecar errors and bridge codes through the IPC envelope', async () => {
    const cases: Array<{ response: CatsBridgeResponse; code: string; status: number; message?: string }> = [
      {
        response: fail(404, { detail: 'item not found' }, { code: 'http_404', message: 'Not Found' }),
        code: 'not_found',
        status: 404,
        message: 'item not found',
      },
      {
        response: fail(409, { error: { code: 'version_conflict', message: 'version conflict' } }),
        code: 'item_changed',
        status: 409,
        message: 'version conflict',
      },
      {
        response: fail(403, { error: { code: 'owner_required', message: 'owner required' } }),
        code: 'not_owner',
        status: 403,
      },
      {
        response: fail(503, { error: { code: 'handoff_unavailable', message: 'handoff unavailable' } }),
        code: 'items_unavailable',
        status: 503,
      },
      {
        response: fail(503, undefined, { code: 'cats_sidecar_starting', message: 'Cats sidecar is starting' }),
        code: 'items_unavailable',
        status: 503,
      },
      {
        response: fail(409, { error: { code: 'approval_required', message: 'approval required' } }),
        code: 'question_closed',
        status: 409,
      },
      {
        response: fail(400, { detail: 'title is required' }, { code: 'http_400', message: 'Bad Request' }),
        code: 'invalid_request',
        status: 400,
        message: 'title is required',
      },
      {
        response: fail(500),
        code: 'items_unavailable',
        status: 503,
      },
    ]
    for (const c of cases) {
      sidecar.responder = () => c.response
      const result = await ipc.invoke(CATS_ITEMS_CHANNELS.set, { id: 'item_1', input: { expected_version: 1, title: 'x' } })
      expectErrorEnvelope(result, { code: c.code, status: c.status, message: c.message })
    }
  })
})

describe('catsItems IPC — boundary validation (invalid path/id, missing fields)', () => {
  let ipc: FakeIpc
  let sidecar: FakeSidecar

  beforeEach(() => {
    ipc = createFakeIpc()
    sidecar = new FakeSidecar()
    registerCatsItemsIpc(ipc, makeOptions(sidecar))
  })

  it('rejects missing/invalid payloads for every channel as invalid_request without calling the sidecar', async () => {
    const badPayloads: Array<[CatsItemsChannel, unknown]> = [
      [CATS_ITEMS_CHANNELS.list, { query: { status: 'bogus' } }],
      [CATS_ITEMS_CHANNELS.show, {}],
      [CATS_ITEMS_CHANNELS.add, { input: { title: '' } }],
      [CATS_ITEMS_CHANNELS.set, { id: 'item_1', input: {} }],
      [CATS_ITEMS_CHANNELS.comment, { id: 'item_1', input: { expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.done, { id: 'item_1', input: { force: true, expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.cancel, { id: 'item_1', input: { expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.link, { id: 'item_1', input: { kind: 'url', expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.unlink, { id: 'item_1', input: { kind: 'work', ref: 'x', expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.reassign, { id: 'item_1', input: { assignee_kind: 'bot', assignee_id: null, expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.snooze, { id: 'item_1', input: { expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.unsnooze, { id: 'item_1', input: {} }],
      [CATS_ITEMS_CHANNELS.decide, { id: 'item_1', input: { decision: 'maybe', expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.reopen, { id: 'item_1', input: { expected_version: 1, status: 'done' } }],
      [CATS_ITEMS_CHANNELS.opened, { id: 'item_1', input: { expected_version: -1 } }],
      [CATS_ITEMS_CHANNELS.events, { id: 'item_1', page: { limit: 51 } }],
      [CATS_ITEMS_CHANNELS.mailOwed, { query: { limit: 101 } }],
      [CATS_ITEMS_CHANNELS.mailSent, {}],
    ]
    expect(badPayloads.map(([channel]) => channel).sort()).toEqual([...CATS_ITEMS_CHANNEL_LIST].sort())

    for (const [channel, payload] of badPayloads) {
      const result = await ipc.invoke(channel, payload)
      expect(result, channel).toHaveProperty('ok', false)
      const envelope = result as { ok: false; error: { code: string; status: number; message: string } }
      expect(envelope.error.code, channel).toBe('invalid_request')
      expect(envelope.error.status, channel).toBe(400)
      expect(envelope.error.message, channel).toBeTruthy()
      expect(Object.keys(envelope.error).sort(), channel).toEqual(['code', 'message', 'status'])
    }
    // non-object payloads are rejected too
    for (const channel of CATS_ITEMS_CHANNEL_LIST) {
      for (const payload of [undefined, null, 'string', 42, ['list']]) {
        const result = await ipc.invoke(channel, payload)
        expect(result, `${channel} ${String(payload)}`).toHaveProperty('ok', false)
        expect((result as { ok: false; error: { code: string; status: number } }).error).toMatchObject({
          code: 'invalid_request',
          status: 400,
        })
      }
    }
    expect(sidecar.calls).toHaveLength(0)
  })

  it('rejects forged path segments (../, encoded slash, query/fragment injection) on id-taking channels', async () => {
    const badIds = ['../admin', 'item_1/../../x', 'item%2f1', 'item_1?x=1', 'item_1#frag', 'item 1', 'a'.repeat(201)]
    const idChannels: Array<[CatsItemsChannel, Record<string, unknown>]> = [
      [CATS_ITEMS_CHANNELS.show, {}],
      [CATS_ITEMS_CHANNELS.set, { input: { expected_version: 1, title: 'x' } }],
      [CATS_ITEMS_CHANNELS.comment, { input: { text: 'x', expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.done, { input: { expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.cancel, { input: { reason: 'x', expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.link, { input: { kind: 'url', ref: 'x', expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.unlink, { input: { kind: 'url', ref: 'x', expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.reassign, { input: { assignee_kind: 'owner', assignee_id: null, expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.snooze, { input: { expected_version: 1, days: 1 } }],
      [CATS_ITEMS_CHANNELS.unsnooze, { input: { expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.decide, { input: { decision: 'approve', expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.reopen, { input: { expected_version: 1 } }],
      [CATS_ITEMS_CHANNELS.opened, {}],
      [CATS_ITEMS_CHANNELS.events, {}],
    ]
    for (const id of badIds) {
      for (const [channel, rest] of idChannels) {
        const result = await ipc.invoke(channel, { id, ...rest })
        expectErrorEnvelope(result, { code: 'invalid_request', status: 400 })
      }
    }
    for (const eventId of ['../sent', '1/2', 'e0', 'abc', '']) {
      expectErrorEnvelope(await ipc.invoke(CATS_ITEMS_CHANNELS.mailSent, { eventId }), {
        code: 'invalid_request',
        status: 400,
      })
    }
    expect(sidecar.calls).toHaveLength(0)
  })
})

describe('catsItems IPC — header forgery, identity context, and mail-sent restriction', () => {
  let ipc: FakeIpc
  let sidecar: FakeSidecar

  beforeEach(() => {
    ipc = createFakeIpc()
    sidecar = new FakeSidecar()
  })

  it('strips renderer-forged X-Cats-* / internal headers; owner service sends none', async () => {
    registerCatsItemsIpc(ipc, makeOptions(sidecar))
    sidecar.responder = () => ok(LIST_BODY)
    const forged = {
      'X-Cats-Call-Cat-Id': 'cat_evil',
      'X-Cats-Call-Run-Id': 'run_evil',
      'X-Cats-Internal-Items': '1',
      'X-Cats-Internal-Feishu-Ws': '1',
      'X-Cats-CSRF': 'csrf-evil',
      'x-cats-csrf': 'csrf-evil',
      Authorization: 'Bearer evil',
      Cookie: 'session=evil',
    }
    const payload = {
      query: { status: 'working', ...forged },
      headers: forged,
      header: forged,
      catId: 'cat_evil',
      runId: 'run_evil',
      internal: true,
      actor: { kind: 'owner' },
    }
    const result = await ipc.invoke(CATS_ITEMS_CHANNELS.list, payload)
    expect(result).toEqual({ ok: true, data: LIST_BODY })
    const req = sidecar.calls[0]
    expect(req.headers).toBeUndefined()
    expect(req.path).toBe('/api/cats/items?status=working')
    expect(JSON.stringify(req)).not.toContain('evil')
    expect(JSON.stringify(req)).not.toContain('Internal-Items')
    expect(JSON.stringify(req)).not.toContain('Bearer')
  })

  it('cat-scoped service only sends headers from main context, never renderer-forged ones', async () => {
    registerCatsItemsIpc(ipc, {
      getService: () => new CatsItemsService(sidecar, { catId: 'cat_main', runId: 'run_main' }),
    })
    sidecar.responder = () => ok(MUTATION)
    const forgedHeaders = {
      'X-Cats-Call-Cat-Id': 'cat_evil',
      'X-Cats-Call-Run-Id': 'run_evil',
      'X-Cats-Internal-Items': '1',
      'X-Cats-CSRF': 'csrf-evil',
    }
    const result = await ipc.invoke(CATS_ITEMS_CHANNELS.set, {
      id: 'item_1',
      input: { expected_version: 2, title: 'Renamed', headers: forgedHeaders, cat_id: 'cat_main' },
      headers: forgedHeaders,
      catId: 'cat_evil',
      internal: true,
    })
    expect(result).toEqual({ ok: true, data: MUTATION })
    const req = sidecar.calls[0]
    expect(req.headers).toEqual({ 'X-Cats-Call-Cat-Id': 'cat_main', 'X-Cats-Call-Run-Id': 'run_main' })
    expect(req.body).toEqual({ expected_version: 2, title: 'Renamed' })
    expect(JSON.stringify(req)).not.toContain('evil')
    expect(JSON.stringify(req)).not.toContain('Internal-Items')
    expect(JSON.stringify(req)).not.toContain('csrf')
  })

  it('cats-items:mail-sent rejects cat-scoped services (not_owner) and never calls the sidecar', async () => {
    registerCatsItemsIpc(ipc, {
      getService: () => new CatsItemsService(sidecar, { catId: 'cat_1', runId: 'run_1' }),
    })
    const result = await ipc.invoke(CATS_ITEMS_CHANNELS.mailSent, { eventId: 'e12' })
    expectErrorEnvelope(result, { code: 'not_owner', status: 403 })
    expect(sidecar.calls).toHaveLength(0)

    // Even when an owner service exists, a cat-scoped mail-sent service is rejected.
    const ipc2 = createFakeIpc()
    registerCatsItemsIpc(ipc2, {
      getService: () => new CatsItemsService(sidecar),
      getMailSentService: () => new CatsItemsService(sidecar, { catId: 'cat_1' }),
    })
    const result2 = await ipc2.invoke(CATS_ITEMS_CHANNELS.mailSent, { eventId: 'e12' })
    expectErrorEnvelope(result2, { code: 'not_owner', status: 403 })
    expect(sidecar.calls).toHaveLength(0)
  })

  it('cats-items:mail-sent succeeds for owner (no identity headers) and internal (main-context header)', async () => {
    sidecar.responder = () => ok(SENT_BODY)
    registerCatsItemsIpc(ipc, makeOptions(sidecar))
    const ownerResult = await ipc.invoke(CATS_ITEMS_CHANNELS.mailSent, {
      eventId: 'e12',
      headers: { 'X-Cats-Internal-Items': '1', 'X-Cats-CSRF': 'evil' },
      internal: true,
    })
    expect(ownerResult).toEqual({ ok: true, data: SENT_BODY })
    expect(sidecar.calls[0].headers).toBeUndefined()
    expect(sidecar.calls[0].path).toBe('/api/cats/items/mail/e12/sent')

    const internalIpc = createFakeIpc()
    registerCatsItemsIpc(internalIpc, {
      getService: () => new CatsItemsService(sidecar, { internal: true }),
      getMailSentService: () => new CatsItemsService(sidecar, { internal: true }),
    })
    sidecar.calls.length = 0
    const internalResult = await internalIpc.invoke(CATS_ITEMS_CHANNELS.mailSent, { eventId: 'e12' })
    expect(internalResult).toEqual({ ok: true, data: SENT_BODY })
    expect(sidecar.calls[0].headers).toEqual({ 'X-Cats-Internal-Items': '1' })
  })

  it('returns items_unavailable when the service is not constructed yet or getter throws', async () => {
    registerCatsItemsIpc(ipc, { getService: () => null })
    expectErrorEnvelope(await ipc.invoke(CATS_ITEMS_CHANNELS.list, {}), { code: 'items_unavailable', status: 503 })
    expectErrorEnvelope(await ipc.invoke(CATS_ITEMS_CHANNELS.mailSent, { eventId: 'e12' }), {
      code: 'items_unavailable',
      status: 503,
    })

    const thrown = await handleCatsItemsIpcRequest(
      CATS_ITEMS_CHANNELS.list,
      {},
      {
        getService: () => {
          throw new Error('secret internal failure detail')
        },
      }
    )
    expectErrorEnvelope(thrown, { code: 'items_unavailable', status: 503 })
    expect(JSON.stringify(thrown)).not.toContain('secret internal failure detail')

    expectErrorEnvelope(await handleCatsItemsIpcRequest('cats-items:not-a-channel', {}, makeOptions(sidecar)), {
      code: 'invalid_request',
      status: 400,
    })
    expect(toIpcFailure(new Error('boom'))).toEqual({
      code: 'items_unavailable',
      message: 'Items request failed',
      status: 503,
    })
  })
})

describe('catsItems host wiring — static contract for main / preload / shared', () => {
  const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf-8')
  const preloadSrc = readRepo('src/preload/index.ts')
  const mainSrc = readRepo('src/main/index.ts')
  const sharedSrc = readRepo('src/shared/catsItems.ts')
  const serviceSrc = readRepo('src/main/cats/CatsItemsService.ts')

  it('preload exposes the typed catsItems bridge on electronAPI and window.catsItems', () => {
    expect(preloadSrc).toContain("import { CATS_ITEMS_CHANNELS, type CatsItemsBridge } from '../shared/catsItems'")
    expect(preloadSrc).toContain('const catsItemsBridge: CatsItemsBridge = {')
    expect(preloadSrc).toContain('catsItems: catsItemsBridge,')
    expect(preloadSrc).toContain("contextBridge.exposeInMainWorld('catsItems', catsItemsBridge)")
    expect(preloadSrc).toContain('window.catsItems = catsItemsBridge')

    for (const fixture of FIXTURES) {
      expect(preloadSrc, fixture.bridgeMethod).toContain(`CATS_ITEMS_CHANNELS.${fixture.channelKey}`)
    }

    const bridgeBlock = preloadSrc.slice(
      preloadSrc.indexOf('const catsItemsBridge: CatsItemsBridge = {'),
      preloadSrc.indexOf('const api: IElectronAPI = {')
    )
    expect(bridgeBlock.length).toBeGreaterThan(200)
    // No arbitrary path/method/header entry and no raw channel strings in preload.
    expect(bridgeBlock).not.toMatch(/\bheaders\b/)
    expect(bridgeBlock).not.toMatch(/\bpath\s*:/)
    expect(bridgeBlock).not.toMatch(/\bmethod\s*:/)
    expect(bridgeBlock).not.toContain('cats-items:')
    expect(preloadSrc).not.toMatch(/ipcRenderer\.invoke\(\s*['"`]cats-items:/)
    // No augmentation in preload (it lives in shared/catsItems.ts).
    expect(preloadSrc).not.toContain("declare module './types'")
    for (const method of [
      'list:',
      'show:',
      'add:',
      'set:',
      'comment:',
      'done:',
      'cancel:',
      'link:',
      'unlink:',
      'reassign:',
      'snooze:',
      'unsnooze:',
      'decide:',
      'reopen:',
      'opened:',
      'events:',
      'listOwedMail:',
      'markMailSent:',
    ]) {
      expect(bridgeBlock, method).toContain(method)
    }
  })

  it('main/index.ts wires registerCatsItemsIpc with a shared owner-scoped service and no direct channel handlers', () => {
    expect(mainSrc).toContain("import { CatsItemsService, registerCatsItemsIpc } from './cats/CatsItemsService'")
    expect(mainSrc).toContain('registerCatsItemsIpc(ipcMain, {')
    expect(mainSrc).toContain('new CatsItemsService(catsSidecar)')
    expect(mainSrc).toContain('getMailSentService: getCatsItemsOwnerService')
    expect(mainSrc).not.toMatch(/ipcMain\.handle\(\s*['"`]cats-items:/)
    // mail-sent is never bound to a cat-scoped service in main/index.ts.
    expect(mainSrc).not.toMatch(/getMailSentService:\s*\(\)\s*=>[^\n]*forCat/)
    expect(mainSrc).toContain('let catsItemsOwnerService: CatsItemsService | undefined')
  })

  it('shared/catsItems.ts is runtime-free of electron / node imports and owns the bridge augmentation', () => {
    expect(sharedSrc).not.toMatch(/from\s+['"]electron['"]/)
    expect(sharedSrc).not.toMatch(/from\s+['"]node:/)
    expect(sharedSrc).not.toMatch(/require\(/)
    expect(sharedSrc).toContain("declare module './types'")
    expect(sharedSrc).toContain('catsItems?: CatsItemsBridge')
    expect(sharedSrc).toContain("export const CATS_ITEMS_BRIDGE_KEY = 'catsItems' as const")
  })

  it('CatsItemsService injects identity headers only from its own context', () => {
    expect(serviceSrc).toContain("headers['X-Cats-Call-Cat-Id'] = this.context.catId")
    expect(serviceSrc).toContain("headers['X-Cats-Call-Run-Id'] = this.context.runId")
    expect(serviceSrc).toContain("headers['X-Cats-Internal-Items'] = '1'")
    // Service never forwards caller-supplied header bags: the only request
    // headers assignment comes from its own context-derived `headers` value.
    expect(serviceSrc).not.toMatch(/\.\.\.[a-zA-Z_]*headers/)
    expect(serviceSrc).not.toMatch(/payload\.headers|input\.headers|\bq\.headers\b/)
    const headerAssignments = serviceSrc.match(/req\.headers\s*=\s*[^\n]+/g) ?? []
    expect(headerAssignments).toEqual(['req.headers = headers'])
  })
})