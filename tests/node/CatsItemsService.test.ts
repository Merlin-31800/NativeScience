import { describe, it, expect, beforeEach } from 'vitest'
import {
  CatsItemsError,
  CatsItemsService,
  normalizeSidecarFailure,
  type CatsItemsActorContext,
  type CatsItemsSidecarClient,
} from '../../src/main/cats/CatsItemsService'
import type { CatsBridgeRequest, CatsBridgeResponse } from '../../src/shared/catsBridgeTypes'
import type { ItemMutationResponse, ItemRecord, ItemShowResponse } from '../../src/shared/catsItems'

function ok(data: unknown, status = 200): CatsBridgeResponse {
  return { ok: true, status, data }
}

function fail(status: number, body?: unknown, error?: { code: string; message: string }): CatsBridgeResponse {
  const res: CatsBridgeResponse = { ok: false, status }
  if (body !== undefined) res.data = body
  if (error !== undefined) res.error = error
  return res
}

class FakeManager implements CatsItemsSidecarClient {
  calls: CatsBridgeRequest[] = []
  responder: (req: CatsBridgeRequest) => CatsBridgeResponse | Promise<CatsBridgeResponse> = () => ok({})

  async request(req: CatsBridgeRequest): Promise<CatsBridgeResponse> {
    this.calls.push(JSON.parse(JSON.stringify(req)) as CatsBridgeRequest)
    return this.responder(req)
  }
}

const ITEM: ItemRecord = {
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

const MUTATION: ItemMutationResponse = {
  item: ITEM,
  events: [],
  event: null,
  action: 'e10',
  version: 2,
  links: [],
  links_fingerprint: 'fp',
}

const SHOW: ItemShowResponse = {
  item: ITEM,
  links: [],
  links_fingerprint: 'fp',
  mail_summary: { owed: 0, sent: 0, last_owed_event: null },
  events: [],
  wait: null,
  read_only: false,
}

describe('CatsItemsService — request mapping for all 18 Items operations', () => {
  let manager: FakeManager
  let service: CatsItemsService

  beforeEach(() => {
    manager = new FakeManager()
    service = new CatsItemsService(manager)
  })

  it('maps every read/write method to the canonical /api/cats/items* route', async () => {
    const cases: Array<{
      name: string
      call: (svc: CatsItemsService) => Promise<unknown>
      method: string
      path: string
      body?: unknown
      response: unknown
      expected?: unknown
      idempotencyKey?: string
    }> = [
      {
        name: 'list',
        call: svc => svc.list({ status: 'working', limit: 5 }),
        method: 'GET',
        path: '/api/cats/items?status=working&limit=5',
        response: { items: [ITEM], count: 1, next_cursor: null, counts: { open: 1, needs_you: 0, stale: 0 }, read_only: false },
      },
      {
        name: 'show',
        call: svc => svc.show('item_1', { limit: 5, cursor: 'e3' }),
        method: 'GET',
        path: '/api/cats/items/item_1?events_limit=5&events_cursor=e3',
        response: SHOW,
      },
      {
        name: 'add',
        call: svc => svc.add({ title: 'New item', description: 'd', links: [{ kind: 'url', ref: 'https://example.com' }] }, 'idem-1'),
        method: 'POST',
        path: '/api/cats/items',
        body: { title: 'New item', description: 'd', links: [{ kind: 'url', ref: 'https://example.com' }] },
        idempotencyKey: 'idem-1',
        response: MUTATION,
      },
      {
        name: 'set',
        call: svc => svc.set('item_1', { expected_version: 2, title: 'Renamed' }),
        method: 'PATCH',
        path: '/api/cats/items/item_1',
        body: { expected_version: 2, title: 'Renamed' },
        response: MUTATION,
      },
      {
        name: 'comment',
        call: svc => svc.comment('item_1', { text: 'hello', expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/comment',
        body: { text: 'hello', expected_version: 2 },
        response: MUTATION,
      },
      {
        name: 'done',
        call: svc => svc.done('item_1', { expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/done',
        body: { expected_version: 2 },
        response: MUTATION,
      },
      {
        name: 'cancel',
        call: svc => svc.cancel('item_1', { reason: 'duplicate', expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/cancel',
        body: { reason: 'duplicate', expected_version: 2 },
        response: MUTATION,
      },
      {
        name: 'link',
        call: svc => svc.link('item_1', { kind: 'pr', ref: 'https://example.com/pr/1', expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/link',
        body: { kind: 'pr', ref: 'https://example.com/pr/1', expected_version: 2 },
        response: { ...MUTATION, link: { kind: 'pr', ref: 'https://example.com/pr/1' } },
      },
      {
        name: 'unlink',
        call: svc => svc.unlink('item_1', { kind: 'pr', ref: 'https://example.com/pr/1', expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/unlink',
        body: { kind: 'pr', ref: 'https://example.com/pr/1', expected_version: 2 },
        response: MUTATION,
      },
      {
        name: 'reassign',
        call: svc => svc.reassign('item_1', { assignee_kind: 'owner', assignee_id: null, expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/reassign',
        body: { assignee_kind: 'owner', assignee_id: null, expected_version: 2 },
        response: MUTATION,
      },
      {
        name: 'snooze',
        call: svc => svc.snooze('item_1', { expected_version: 2, days: 3 }),
        method: 'POST',
        path: '/api/cats/items/item_1/snooze',
        body: { expected_version: 2, days: 3 },
        response: MUTATION,
      },
      {
        name: 'unsnooze',
        call: svc => svc.unsnooze('item_1', { expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/unsnooze',
        body: { expected_version: 2 },
        response: MUTATION,
      },
      {
        name: 'decide',
        call: svc => svc.decide('item_1', { decision: 'approve', reason: 'ok', expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/decide',
        body: { decision: 'approve', reason: 'ok', expected_version: 2 },
        response: { ...MUTATION, decision: 'approve', approval_event_id: 'e10' },
      },
      {
        name: 'reopen',
        call: svc => svc.reopen('item_1', { status: 'working', reason: 'retry', expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/reopen',
        body: { status: 'working', reason: 'retry', expected_version: 2 },
        response: MUTATION,
      },
      {
        name: 'opened',
        call: svc => svc.opened('item_1', { expected_version: 2 }),
        method: 'POST',
        path: '/api/cats/items/item_1/opened',
        body: { expected_version: 2 },
        response: { item: ITEM },
        expected: ITEM,
      },
      {
        name: 'events',
        call: svc => svc.events('item_1', { limit: 10, cursor: 'e5' }),
        method: 'GET',
        path: '/api/cats/items/item_1/events?limit=10&cursor=e5',
        response: { events: [], next_cursor: null, read_only: false },
      },
      {
        name: 'listOwedMail',
        call: svc => svc.listOwedMail({ owner_bot_id: 'cat_1', chat_id: 'cat_1', limit: 20 }),
        method: 'GET',
        path: '/api/cats/items/mail/owed?owner_bot_id=cat_1&chat_id=cat_1&limit=20',
        response: { mail: [], count: 0 },
      },
      {
        name: 'markMailSent',
        call: svc => svc.markMailSent('e12'),
        method: 'POST',
        path: '/api/cats/items/mail/e12/sent',
        body: {},
        response: { event_id: 'e12', mail: 'sent', action: 'e10', chat_id: 'cat_1', sent_at: '2026-12-21T00:00:00Z' },
      },
    ]

    expect(cases).toHaveLength(18)
    for (const c of cases) {
      manager.calls.length = 0
      manager.responder = () => ok(c.response, c.name === 'add' ? 201 : 200)
      const result = await c.call(service)
      expect(manager.calls, c.name).toHaveLength(1)
      const req = manager.calls[0]
      expect(req.method, `${c.name} method`).toBe(c.method)
      expect(req.path, `${c.name} path`).toBe(c.path)
      if (c.body !== undefined) expect(req.body, `${c.name} body`).toEqual(c.body)
      else expect(req.body, `${c.name} body`).toBeUndefined()
      if (c.idempotencyKey) {
        expect(req.headers?.['Idempotency-Key'], `${c.name} idempotency`).toBe(c.idempotencyKey)
      }
      expect(result, c.name).toEqual(c.expected !== undefined ? c.expected : c.response)
    }
  })

  it('owner service sends no X-Cats identity headers by default', async () => {
    manager.responder = () => ok({ items: [], count: 0, next_cursor: null, counts: { open: 0, needs_you: 0, stale: 0 } })
    await service.list()
    expect(manager.calls[0].path).toBe('/api/cats/items')
    expect(manager.calls[0].headers).toBeUndefined()
  })

  it('add without idempotencyKey omits the header', async () => {
    manager.responder = () => ok(MUTATION, 201)
    await service.add({ title: 'x' })
    expect(manager.calls[0].headers).toBeUndefined()
    expect(manager.calls[0].body).toEqual({ title: 'x' })
  })
})

describe('CatsItemsService — identity context + forged header stripping', () => {
  let manager: FakeManager

  beforeEach(() => {
    manager = new FakeManager()
    manager.responder = () => ok(SHOW)
  })

  it('forCat injects only main-context cat/run headers and ignores renderer-forged headers', async () => {
    const service = new CatsItemsService(manager, { catId: 'cat_main', runId: 'run_main' })
    const forgedQuery = {
      status: 'working',
      headers: { 'X-Cats-Call-Cat-Id': 'cat_evil', 'X-Cats-Call-Run-Id': 'run_evil', 'X-Cats-Internal-Items': '1' },
      catId: 'cat_evil',
      runId: 'run_evil',
      internal: true,
    }
    const result = await service.list(forgedQuery as never)
    expect(result).toEqual(SHOW)
    const req = manager.calls[0]
    expect(req.headers).toEqual({ 'X-Cats-Call-Cat-Id': 'cat_main', 'X-Cats-Call-Run-Id': 'run_main' })
    expect(JSON.stringify(req.headers)).not.toContain('evil')
    expect(JSON.stringify(req.headers)).not.toContain('Internal')
    expect(req.path).toBe('/api/cats/items?status=working')
  })

  it('forCat copies context and overrides only cat/run ids from main', async () => {
    const owner = new CatsItemsService(manager)
    const catService = owner.forCat('cat_abc', 'run_abc')
    await catService.show('item_1')
    expect(manager.calls[0].headers).toEqual({ 'X-Cats-Call-Cat-Id': 'cat_abc', 'X-Cats-Call-Run-Id': 'run_abc' })
    expect(manager.calls[0].path).toBe('/api/cats/items/item_1')
  })

  it('drops forged headers nested inside write inputs and never forwards them in the body', async () => {
    manager.responder = () => ok(MUTATION)
    const owner = new CatsItemsService(manager)
    const forgedInput = {
      expected_version: 2,
      title: 'Renamed',
      headers: { 'X-Cats-Call-Cat-Id': 'cat_evil', 'X-Cats-Internal-Items': '1' },
      'X-Cats-Call-Cat-Id': 'cat_evil',
      catId: 'cat_evil',
      internal: true,
    }
    await owner.set('item_1', forgedInput as never)
    const req = manager.calls[0]
    expect(req.headers).toBeUndefined()
    expect(req.body).toEqual({ expected_version: 2, title: 'Renamed' })
    expect(JSON.stringify(req)).not.toContain('evil')
    expect(JSON.stringify(req)).not.toContain('Internal-Items')

    const catService = new CatsItemsService(manager, { catId: 'cat_main' })
    await catService.comment('item_1', { text: 'hi', expected_version: 2, headers: { 'X-Cats-Call-Cat-Id': 'cat_evil' } } as never)
    const req2 = manager.calls[1]
    expect(req2.headers).toEqual({ 'X-Cats-Call-Cat-Id': 'cat_main' })
    expect(req2.body).toEqual({ text: 'hi', expected_version: 2 })
  })

  it('drops forged headers on add idempotency and other write paths', async () => {
    manager.responder = () => ok(MUTATION, 201)
    const catService = new CatsItemsService(manager, { catId: 'cat_main' })
    await catService.add({ title: 'T', headers: { 'X-Cats-Internal-Items': '1' } } as never, 'idem-abc')
    expect(manager.calls[0].headers).toEqual({ 'X-Cats-Call-Cat-Id': 'cat_main', 'Idempotency-Key': 'idem-abc' })
    expect(manager.calls[0].body).toEqual({ title: 'T' })
  })

  it('internal main-process context injects X-Cats-Internal-Items only when constructed in main', async () => {
    manager.responder = () => ok({ event_id: 'e12', mail: 'sent', action: 'e10', chat_id: 'cat_1', sent_at: '2026-12-21T00:00:00Z' })
    const ctx: CatsItemsActorContext = { internal: true }
    const internalService = new CatsItemsService(manager, ctx)
    await internalService.markMailSent('e12')
    expect(manager.calls[0].headers).toEqual({ 'X-Cats-Internal-Items': '1' })
    expect(manager.calls[0].path).toBe('/api/cats/items/mail/e12/sent')
    expect(manager.calls[0].body).toEqual({})
  })

  it('owner markMailSent sends no identity/internal headers', async () => {
    manager.responder = () => ok({ event_id: 'e12', mail: 'sent' })
    await new CatsItemsService(manager).markMailSent('e12')
    expect(manager.calls[0].headers).toBeUndefined()
  })

  it('rejects cat-scoped markMailSent with not_owner before touching the sidecar', async () => {
    const catService = new CatsItemsService(manager).forCat('cat_1', 'run_1')
    await expect(catService.markMailSent('e12')).rejects.toMatchObject({ code: 'not_owner', status: 403 })
    expect(manager.calls).toHaveLength(0)
  })

  it('rejects invalid context ids when constructing/forCat', () => {
    expect(() => new CatsItemsService(manager, { catId: 'bad\r\nX: y' })).toThrowError(CatsItemsError)
    expect(() => new CatsItemsService(manager).forCat('cat/evil')).toThrowError(CatsItemsError)
    let caught: unknown
    try {
      new CatsItemsService(manager).forCat('')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CatsItemsError)
    expect((caught as CatsItemsError).code).toBe('invalid_request')
  })
})

describe('CatsItemsService — error normalization (8 canonical codes + invalid_request)', () => {
  let manager: FakeManager
  let service: CatsItemsService

  beforeEach(() => {
    manager = new FakeManager()
    service = new CatsItemsService(manager)
  })

  const canonical: Array<[string, number, unknown?]> = [
    ['not_found', 404],
    ['item_closed', 409],
    ['not_owner', 403],
    ['items_read_only', 409, { reason: 'upstream_schema_newer' }],
    ['items_unavailable', 503],
    ['item_changed', 409, { expected_version: 1, current_version: 2 }],
    ['item_has_open_work', 409, { reason: 'active_dispatch' }],
    ['question_closed', 409],
  ]

  it('passes through each canonical sidecar error code with status, message and details', async () => {
    for (const [code, status, details] of canonical) {
      manager.responder = () =>
        fail(status, { error: { code, message: `msg:${code}`, ...(details ? { details } : {}) } })
      let caught: unknown
      try {
        await service.set('item_1', { expected_version: 1, title: 'x' })
      } catch (error) {
        caught = error
      }
      expect(caught, code).toBeInstanceOf(CatsItemsError)
      const err = caught as CatsItemsError
      expect(err.code, code).toBe(code)
      expect(err.status, code).toBe(status)
      expect(err.message, code).toBe(`msg:${code}`)
      if (details) expect(err.details, code).toEqual(details)
      else expect(err.details, code).toBeUndefined()
    }
  })

  it('normalizes legacy / bridge-level codes to the canonical taxonomy', async () => {
    const cases: Array<{
      label: string
      response: CatsBridgeResponse
      code: string
      status: number
      message?: string
    }> = [
      {
        label: 'legacy item_not_found',
        response: fail(404, { error: { code: 'item_not_found', message: 'item not found' } }),
        code: 'not_found',
        status: 404,
      },
      {
        label: 'legacy not_handoff_item',
        response: fail(404, { error: { code: 'not_handoff_item', message: 'not a handoff item' } }),
        code: 'not_found',
        status: 404,
      },
      {
        label: 'legacy version_conflict',
        response: fail(409, { error: { code: 'version_conflict', message: 'version mismatch' } }),
        code: 'item_changed',
        status: 409,
      },
      {
        label: 'legacy stale_fencing_token',
        response: fail(409, { error: { code: 'stale_fencing_token', message: 'stale' } }),
        code: 'item_changed',
        status: 409,
      },
      {
        label: 'legacy owner_required',
        response: fail(403, { error: { code: 'owner_required', message: 'owner required' } }),
        code: 'not_owner',
        status: 403,
      },
      {
        label: 'legacy forbidden_not_assignee',
        response: fail(403, { error: { code: 'forbidden_not_assignee', message: 'not assignee' } }),
        code: 'not_owner',
        status: 403,
      },
      {
        label: 'legacy approval_required',
        response: fail(409, { error: { code: 'approval_required', message: 'approval required' } }),
        code: 'question_closed',
        status: 409,
      },
      {
        label: 'legacy read_only',
        response: fail(503, { error: { code: 'read_only', message: 'db is read only' } }),
        code: 'items_read_only',
        status: 409,
      },
      {
        label: 'legacy unavailable',
        response: fail(503, { error: { code: 'unavailable', message: 'unavailable' } }),
        code: 'items_unavailable',
        status: 503,
      },
      {
        label: 'legacy internal_db_error',
        response: fail(500, { error: { code: 'internal_db_error', message: 'storage error' } }),
        code: 'items_unavailable',
        status: 503,
      },
      {
        label: 'legacy handoff_unavailable',
        response: fail(503, { error: { code: 'handoff_unavailable', message: 'handoff down' } }),
        code: 'items_unavailable',
        status: 503,
      },
      {
        label: 'bridge cats_sidecar_unavailable',
        response: fail(503, undefined, { code: 'cats_sidecar_unavailable', message: 'Cats sidecar is not ready' }),
        code: 'items_unavailable',
        status: 503,
      },
      {
        label: 'bridge cats_sidecar_starting',
        response: fail(503, undefined, { code: 'cats_sidecar_starting', message: 'starting' }),
        code: 'items_unavailable',
        status: 503,
      },
      {
        label: 'illegal_transition with closed message',
        response: fail(409, { error: { code: 'illegal_transition', message: 'item is closed' } }),
        code: 'item_closed',
        status: 409,
      },
      {
        label: 'fastapi detail string 404',
        response: fail(404, { detail: 'item not found' }, { code: 'http_404', message: 'Not Found' }),
        code: 'not_found',
        status: 404,
        message: 'item not found',
      },
      {
        label: 'fastapi detail string 400',
        response: fail(400, { detail: 'expected_version is required' }, { code: 'http_400', message: 'Bad Request' }),
        code: 'invalid_request',
        status: 400,
        message: 'expected_version is required',
      },
      {
        label: 'fastapi detail string 409 closed',
        response: fail(409, { detail: 'item is closed' }, { code: 'http_409', message: 'Conflict' }),
        code: 'item_closed',
        status: 409,
        message: 'item is closed',
      },
      {
        label: 'fastapi detail string 409 version',
        response: fail(409, { detail: 'item changed; re-read and retry' }, { code: 'http_409', message: 'Conflict' }),
        code: 'item_changed',
        status: 409,
        message: 'item changed; re-read and retry',
      },
      {
        label: 'fastapi detail string 409 read only',
        response: fail(409, { detail: 'items are read-only' }, { code: 'http_409', message: 'Conflict' }),
        code: 'items_read_only',
        status: 409,
      },
      {
        label: 'fastapi detail object message 403',
        response: fail(403, { detail: { message: 'not allowed to view this item' } }, { code: 'http_403', message: 'Forbidden' }),
        code: 'not_owner',
        status: 403,
        message: 'not allowed to view this item',
      },
      {
        label: 'missing body 500',
        response: fail(500),
        code: 'items_unavailable',
        status: 503,
      },
      {
        label: 'missing body 404',
        response: fail(404),
        code: 'not_found',
        status: 404,
      },
      {
        label: 'unknown non-http code falls back to status',
        response: fail(409, undefined, { code: 'some_new_error', message: 'something odd' }),
        code: 'item_changed',
        status: 409,
      },
    ]

    for (const c of cases) {
      manager.calls.length = 0
      manager.responder = () => c.response
      let caught: unknown
      try {
        await service.list()
      } catch (error) {
        caught = error
      }
      expect(caught, c.label).toBeInstanceOf(CatsItemsError)
      const err = caught as CatsItemsError
      expect(err.code, c.label).toBe(c.code)
      expect(err.status, c.label).toBe(c.status)
      if (c.message) expect(err.message, c.label).toBe(c.message)
    }
  })

  it('normalizes direct normalizeSidecarFailure inputs', () => {
    const err = normalizeSidecarFailure({
      status: 409,
      data: { error: { code: 'item_changed', message: 'item changed', details: { current_version: 3 } } },
    })
    expect(err.code).toBe('item_changed')
    expect(err.status).toBe(409)
    expect(err.details).toEqual({ current_version: 3 })
  })

  it('maps manager throw / malformed success to items_unavailable 503 without leaking internals', async () => {
    manager.responder = () => {
      throw new Error('ECONNREFUSED 127.0.0.1:9999 secret-token')
    }
    let caught: unknown
    try {
      await service.list()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CatsItemsError)
    expect((caught as CatsItemsError).code).toBe('items_unavailable')
    expect((caught as CatsItemsError).status).toBe(503)
    expect((caught as CatsItemsError).message).not.toContain('secret-token')

    manager.responder = () => ({ ok: true, status: 200 })
    await expect(service.list()).rejects.toMatchObject({ code: 'items_unavailable', status: 503 })
  })

  it('opened rejects a response without item as items_unavailable', async () => {
    manager.responder = () => ok({})
    await expect(service.opened('item_1')).rejects.toMatchObject({ code: 'items_unavailable', status: 503 })
  })
})

describe('CatsItemsService — read_only passthrough', () => {
  let manager: FakeManager
  let service: CatsItemsService

  beforeEach(() => {
    manager = new FakeManager()
    service = new CatsItemsService(manager)
  })

  it('preserves read_only + read_only_reason on list/show/events/owed-mail success payloads', async () => {
    const listBody = {
      items: [],
      count: 0,
      next_cursor: null,
      counts: { open: 0, needs_you: 0, stale: 0 },
      read_only: true,
      read_only_reason: 'upstream_schema_newer',
    }
    manager.responder = () => ok(listBody)
    const listed = await service.list()
    expect(listed.read_only).toBe(true)
    expect(listed.read_only_reason).toBe('upstream_schema_newer')
    expect(listed).toEqual(listBody)

    const eventsBody = { events: [], next_cursor: null, read_only: true, read_only_reason: 'adapter_schema_newer' }
    manager.responder = () => ok(eventsBody)
    expect(await service.events('item_1')).toEqual(eventsBody)

    const owedBody = {
      mail: [
        {
          mail_id: 'e5',
          action: 'e4',
          item_uid: 'item_1',
          owner_bot_id: 'cat_1',
          chat_id: 'cat_1',
          event_id: 'e5',
          kind: 'status',
          created_at: '2026-12-20T00:00:00Z',
        },
      ],
      count: 1,
      read_only: true,
      read_only_reason: 'snapshot_unavailable',
    }
    manager.responder = () => ok(owedBody)
    expect(await service.listOwedMail()).toEqual(owedBody)
  })

  it('surfaces items_read_only on writes with status 409 and details reason', async () => {
    manager.responder = () =>
      fail(409, { error: { code: 'items_read_only', message: 'items are read-only', details: { reason: 'upstream_schema_newer' } } })
    await expect(service.cancel('item_1', { reason: 'x', expected_version: 1 })).rejects.toMatchObject({
      code: 'items_read_only',
      status: 409,
      details: { reason: 'upstream_schema_newer' },
    })
    expect(manager.calls[0].method).toBe('POST')
    expect(manager.calls[0].path).toBe('/api/cats/items/item_1/cancel')
  })

  it('returns 404 not_found for a read-only show of an unavailable snapshot', async () => {
    manager.responder = () =>
      fail(404, { error: { code: 'not_found', message: 'item not found' } })
    await expect(service.show('item_1')).rejects.toMatchObject({ code: 'not_found', status: 404 })
  })
})

describe('CatsItemsService — invalid path/id and missing field rejection', () => {
  let manager: FakeManager
  let service: CatsItemsService

  beforeEach(() => {
    manager = new FakeManager()
    service = new CatsItemsService(manager)
  })

  const badIds: Array<[string, (svc: CatsItemsService) => Promise<unknown>]> = [
    ['parent traversal', svc => svc.show('../admin')],
    ['nested traversal', svc => svc.show('item_1/../../x')],
    ['query injection', svc => svc.show('item_1?x=1')],
    ['fragment injection', svc => svc.show('item_1#frag')],
    ['encoded slash', svc => svc.set('item%2f1', { expected_version: 1, title: 'x' })],
    ['empty id', svc => svc.show('')],
    ['overlong id', svc => svc.show('a'.repeat(201))],
    ['whitespace id', svc => svc.show('item 1')],
    ['backslash id', svc => svc.events('item_1\\events')],
    ['events traversal', svc => svc.events('item_1/events')],
    ['opened traversal', svc => svc.opened('..')],
    ['mail-sent non-event id', svc => svc.markMailSent('not-an-id')],
    ['mail-sent zero event', svc => svc.markMailSent('e0')],
    ['mail-sent path injection', svc => svc.markMailSent('1/2')],
    ['mail-sent traversal', svc => svc.markMailSent('../sent')],
  ]

  it('rejects invalid item ids / path segments as invalid_request without calling the sidecar', async () => {
    for (const [label, call] of badIds) {
      let caught: unknown
      try {
        await call(service)
      } catch (error) {
        caught = error
      }
      expect(caught, label).toBeInstanceOf(CatsItemsError)
      expect((caught as CatsItemsError).code, label).toBe('invalid_request')
      expect((caught as CatsItemsError).status, label).toBe(400)
    }
    expect(manager.calls).toHaveLength(0)
  })

  it('rejects missing or invalid required fields as invalid_request without calling the sidecar', async () => {
    const cases: Array<[string, () => Promise<unknown>]> = [
      ['list unknown status', () => service.list({ status: 'bogus' as never })],
      ['list limit 101', () => service.list({ limit: 101 })],
      ['list limit 0', () => service.list({ limit: 0 })],
      ['list non-boolean flag', () => service.list({ include_closed: 'yes' as never })],
      ['list bad cursor', () => service.list({ cursor: 'bad cursor' })],
      ['list non-object query', () => service.list('nope' as never)],
      ['add missing input', () => service.add(undefined as never)],
      ['add missing title', () => service.add({} as never)],
      ['add blank title', () => service.add({ title: '   ' })],
      ['add title too long', () => service.add({ title: 'x'.repeat(201) })],
      ['add bad link kind', () => service.add({ title: 'ok', links: [{ kind: 'work' as never, ref: 'x' }] })],
      ['add bad idempotency key', () => service.add({ title: 'ok' }, 'bad key')],
      ['add overlong idempotency key', () => service.add({ title: 'ok' }, 'k'.repeat(301))],
      ['set missing expected_version', () => service.set('item_1', { title: 'x' } as never)],
      ['set empty body', () => service.set('item_1', { expected_version: 1 } as never)],
      ['set comment without status', () => service.set('item_1', { expected_version: 1, comment: 'hi' } as never)],
      ['set needs_you without question', () => service.set('item_1', { expected_version: 1, status: 'needs_you' } as never)],
      ['set waiting without wait_until', () => service.set('item_1', { expected_version: 1, status: 'waiting', wait_note: 'note' } as never)],
      [
        'set waiting with newline note',
        () =>
          service.set('item_1', {
            expected_version: 1,
            status: 'waiting',
            wait_note: 'line1\nline2',
            wait_until: '2026-12-22T00:00:00Z',
          } as never),
      ],
      ['set wait fields without waiting status', () => service.set('item_1', { expected_version: 1, title: 'x', wait_note: 'n' } as never)],
      ['set done force without reason', () => service.set('item_1', { expected_version: 1, status: 'done', force: true } as never)],
      ['set invalid status', () => service.set('item_1', { expected_version: 1, status: 'paused' } as never)],
      ['comment missing text', () => service.comment('item_1', { expected_version: 1 } as never)],
      ['comment text too long', () => service.comment('item_1', { text: 'x'.repeat(8001), expected_version: 1 })],
      ['done missing expected_version', () => service.done('item_1', {} as never)],
      ['done force without reason', () => service.done('item_1', { expected_version: 1, force: true })],
      ['cancel missing reason', () => service.cancel('item_1', { expected_version: 1 } as never)],
      ['cancel blank reason', () => service.cancel('item_1', { reason: '   ', expected_version: 1 })],
      ['link legacy kind', () => service.link('item_1', { kind: 'work' as never, ref: 'x', expected_version: 1 })],
      ['link missing ref', () => service.link('item_1', { kind: 'url', expected_version: 1 } as never)],
      ['unlink missing kind', () => service.unlink('item_1', { ref: 'x', expected_version: 1 } as never)],
      ['reassign bot null id', () => service.reassign('item_1', { assignee_kind: 'bot', assignee_id: null, expected_version: 1 })],
      ['reassign invalid kind', () => service.reassign('item_1', { assignee_kind: 'team' as never, assignee_id: 'x', expected_version: 1 })],
      ['snooze neither until nor days', () => service.snooze('item_1', { expected_version: 1 })],
      [
        'snooze both until and days',
        () => service.snooze('item_1', { expected_version: 1, days: 2, until: '2026-12-22T00:00:00Z' }),
      ],
      ['snooze days out of range', () => service.snooze('item_1', { expected_version: 1, days: 366 })],
      ['snooze bad until', () => service.snooze('item_1', { expected_version: 1, until: 'tomorrow' })],
      ['unsnooze missing version', () => service.unsnooze('item_1', {} as never)],
      ['decide invalid decision', () => service.decide('item_1', { decision: 'maybe' as never, expected_version: 1 })],
      ['reopen invalid status', () => service.reopen('item_1', { expected_version: 1, status: 'done' as never })],
      ['opened invalid version', () => service.opened('item_1', { expected_version: 0 })],
      ['show page limit 51', () => service.show('item_1', { limit: 51 })],
      ['events page limit 0', () => service.events('item_1', { limit: 0 })],
      ['owed mail limit 101', () => service.listOwedMail({ limit: 101 })],
      ['decimal version', () => service.set('item_1', { expected_version: 1.5, title: 'x' })],
      ['string version', () => service.set('item_1', { expected_version: '1' as never, title: 'x' })],
    ]
    for (const [label, call] of cases) {
      let caught: unknown
      try {
        await call()
      } catch (error) {
        caught = error
      }
      expect(caught, label).toBeInstanceOf(CatsItemsError)
      expect((caught as CatsItemsError).code, label).toBe('invalid_request')
      expect((caught as CatsItemsError).status, label).toBe(400)
    }
    expect(manager.calls).toHaveLength(0)
  })

  it('accepts valid boundaries (title 200, wait_note 200 without newline, snooze until ISO, checked_links)', async () => {
    manager.responder = () => ok(MUTATION)
    await service.set('item_1', {
      expected_version: 1,
      title: 'x'.repeat(200),
      checked_links: [{ kind: 'work', ref: 'legacy-ref' }, { kind: 'dispatch', ref: 'run-1' }],
      status: 'waiting',
      wait_note: 'w'.repeat(200),
      wait_until: '2026-12-22T00:00:00Z',
    })
    expect(manager.calls[0].body).toEqual({
      expected_version: 1,
      checked_links: [{ kind: 'work', ref: 'legacy-ref' }, { kind: 'dispatch', ref: 'run-1' }],
      title: 'x'.repeat(200),
      status: 'waiting',
      wait_note: 'w'.repeat(200),
      wait_until: '2026-12-22T00:00:00Z',
    })
  })
})