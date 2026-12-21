import { describe, expect, it } from 'vitest'
import {
  CATS_COLLAB_ALL_TOOL_NAMES,
  CATS_COLLAB_TOOL_NAMES,
  CATS_ITEMS_TOOL_NAMES,
  createCatsCollabTools,
  registerCatsCollabTools,
  resolveCatsCollabContext,
  type CatsCollabAction,
  type CatsCollabCaller,
  type CatsCollabToolsOptions,
} from '../../src/main/cats/CatsCollabTools'
import { CatsItemsService, type CatsItemsSidecarClient } from '../../src/main/cats/CatsItemsService'
import { deriveCatsToolAllowlist } from '../../src/main/cats/CatsAgentHostRunner'
import { ToolRegistry, type AgentTool } from '../../src/main/agent/tools/ToolRegistry'
import type { CatsBridgeRequest, CatsBridgeResponse } from '../../src/shared/catsBridgeTypes'
import {
  ITEM_ERROR_STATUS,
  type ItemErrorCode,
  type ItemListResponse,
  type ItemMutationResponse,
  type ItemRecord,
} from '../../src/shared/catsItems'

const CAT_CTX = {
  workspaceRoot: '/tmp/work',
  sessionId: 'cats:cat-alpha:g1',
  catId: 'cat-alpha',
  runId: 'run-123',
}

const ITEM: ItemRecord = {
  item_uid: 'item_1',
  cat_id: 'cat-alpha',
  title: 'Ship items host',
  state: 'working',
  status: 'working',
  version: 2,
  number: 1,
  description: '',
  done_means: null,
  chat_id: 'cat-alpha',
  source: 'explicit_handoff',
  snoozed: false,
  stale: false,
  links: [],
  links_fingerprint: 'fp',
  mail_summary: { owed: 0, sent: 0, last_owed_event: null },
}

const MUTATION: ItemMutationResponse = {
  item: ITEM,
  events: [{ event_id: 'ev-2', kind: 'done' } as never],
  event: { event_id: 'ev-2', kind: 'done' } as never,
  action: 'e10',
  version: 2,
  links: [],
  links_fingerprint: 'fp',
}

function ok(data: unknown, status = 200): CatsBridgeResponse {
  return { ok: true, status, data }
}

function fail(status: number, body?: unknown): CatsBridgeResponse {
  return { ok: false, status, data: body }
}

class FakeManager implements CatsItemsSidecarClient {
  calls: CatsBridgeRequest[] = []
  responder: (req: CatsBridgeRequest) => CatsBridgeResponse | Promise<CatsBridgeResponse> = () => ok(MUTATION)

  async request(req: CatsBridgeRequest): Promise<CatsBridgeResponse> {
    this.calls.push(JSON.parse(JSON.stringify(req)) as CatsBridgeRequest)
    return this.responder(req)
  }
}

function makeTools(manager: FakeManager) {
  const fallbackCalls: Array<{ action: CatsCollabAction; payload: Record<string, unknown> }> = []
  const fallbackCaller: CatsCollabCaller = async (action, payload) => {
    fallbackCalls.push({ action, payload })
    return { ok: true, action }
  }
  const options: CatsCollabToolsOptions = {
    items: new CatsItemsService(manager),
  }
  const tools = createCatsCollabTools(fallbackCaller, options)
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  return { tools, byName, fallbackCalls }
}

async function runTool(tool: AgentTool | undefined, args: unknown): Promise<Record<string, unknown>> {
  expect(tool).toBeTruthy()
  const raw = await tool!.execute(args, CAT_CTX)
  return JSON.parse(String(raw)) as Record<string, unknown>
}

describe('P2-D B-ITEMS-UI: Cats collaboration tools / canonical Items', () => {
  it('keeps the legacy four tools in the Cats allowlist and exposes 14 Orca Items tools', () => {
    expect([...CATS_COLLAB_TOOL_NAMES]).toEqual([
      'list_cat_mail',
      'list_my_handoff_items',
      'complete_handoff_item',
      'cat_todo_write',
    ])
    expect(CATS_ITEMS_TOOL_NAMES).toHaveLength(14)
    expect([...CATS_COLLAB_ALL_TOOL_NAMES]).toHaveLength(18)
    for (const mode of ['read_only', 'controlled', 'workspace_write'] as const) {
      for (const hasWorkspace of [false, true]) {
        const allow = deriveCatsToolAllowlist(mode, hasWorkspace)
        expect(allow).toEqual(expect.arrayContaining([...CATS_COLLAB_TOOL_NAMES]))
      }
    }
    expect(deriveCatsToolAllowlist('read_only', false)).not.toContain('Read')
    expect(deriveCatsToolAllowlist('read_only', false)).not.toContain('Bash')

    const tools = createCatsCollabTools(async () => ({ ok: true }))
    expect(tools.map(tool => tool.name)).toEqual([...CATS_COLLAB_ALL_TOOL_NAMES])
  })

  it('validates tool schemas: complete_handoff_item and all write tools require expected_version', () => {
    const tools = createCatsCollabTools(async () => ({ ok: true }))
    const byName = new Map(tools.map(tool => [tool.name, tool]))

    expect(byName.get('list_cat_mail')!.parameters.safeParse({}).success).toBe(true)
    expect(byName.get('list_my_handoff_items')!.parameters.safeParse({}).success).toBe(true)
    expect(byName.get('items_list')!.parameters.safeParse({}).success).toBe(true)
    expect(byName.get('items_list')!.parameters.safeParse({ status: 'bogus' }).success).toBe(false)
    expect(byName.get('items_show')!.parameters.safeParse({ item_uid: 'item-1' }).success).toBe(true)
    expect(byName.get('items_add')!.parameters.safeParse({ title: 'New task' }).success).toBe(true)
    expect(byName.get('items_add')!.parameters.safeParse({}).success).toBe(false)

    const complete = byName.get('complete_handoff_item')!.parameters
    expect(complete.safeParse({}).success).toBe(false)
    expect(complete.safeParse({ item_uid: '' }).success).toBe(false)
    expect(complete.safeParse({ item_uid: 'item-1' }).success).toBe(false)
    expect(
      complete.safeParse({ item_uid: 'item-1', expected_version: undefined }).success
    ).toBe(false)
    expect(complete.safeParse({ item_uid: 'item-1', expected_version: 0 }).success).toBe(false)
    expect(complete.safeParse({ item_uid: 'item-1', expected_version: 1.5 }).success).toBe(false)
    expect(
      complete.safeParse({ item_uid: 'item-1', expected_version: 2, reason: 'done' }).success
    ).toBe(true)

    const writeTools: Array<[string, Record<string, unknown>]> = [
      ['items_set', { title: 'x' }],
      ['items_comment', { text: 'hello' }],
      ['items_done', {}],
      ['items_cancel', { reason: 'not needed' }],
      ['items_link', { kind: 'url', ref: 'https://example.test' }],
      ['items_unlink', { kind: 'url', ref: 'https://example.test' }],
      ['items_reassign', { assignee_kind: 'owner', assignee_id: null }],
      ['items_snooze', { days: 1 }],
      ['items_unsnooze', {}],
      ['items_decide', { decision: 'approve' }],
      ['items_reopen', { status: 'working' }],
    ]
    for (const [name, extra] of writeTools) {
      const schema = byName.get(name)!.parameters
      expect(schema.safeParse({ item_uid: 'item-1', ...extra }).success).toBe(false)
      expect(
        schema.safeParse({ item_uid: 'item-1', expected_version: 3, ...extra }).success
      ).toBe(true)
      expect(
        schema.safeParse({
          item_uid: 'item-1',
          expected_version: 3,
          checked_links: [{ kind: 'url', ref: 'https://example.test' }],
          ...extra,
        }).success
      ).toBe(true)
    }

    const todoWrite = byName.get('cat_todo_write')!.parameters
    expect(todoWrite.safeParse({}).success).toBe(false)
    expect(todoWrite.safeParse({ todos: [{ content: '', status: 'pending' }] }).success).toBe(false)
    expect(todoWrite.safeParse({ todos: [{ content: 'x', status: 'bogus' }] }).success).toBe(false)
    const parsed = todoWrite.safeParse({ todos: [{ content: 'Do work' }] })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect((parsed.data as { todos: Array<{ status: string }> }).todos[0].status).toBe('pending')
    }
  })

  it('resolves cat/run context from explicit fields or cats: session id', () => {
    expect(resolveCatsCollabContext(CAT_CTX)).toEqual({ catId: 'cat-alpha', runId: 'run-123' })
    expect(resolveCatsCollabContext({ sessionId: 'cats:cat-beta:g2' } as never)).toEqual({
      catId: 'cat-beta',
      runId: undefined,
    })
    expect(() => resolveCatsCollabContext({ sessionId: 'native:1' } as never)).toThrowError(
      /Cat session/
    )
  })

  it('legacy handoff tools delegate to canonical CatsItemsService endpoints and filter source=handoff', async () => {
    const manager = new FakeManager()
    const chatItem: ItemRecord = { ...ITEM, item_uid: 'item_chat', source: 'cat_chat' }
    const closedItem: ItemRecord = { ...ITEM, item_uid: 'item_closed', state: 'done', status: 'done' }
    const listResponse: ItemListResponse = {
      items: [ITEM, chatItem, closedItem],
      count: 3,
      next_cursor: null,
      counts: { open: 2, needs_you: 0, stale: 0 },
      read_only: false,
      read_only_reason: null,
    }
    manager.responder = req => {
      if (req.method === 'GET' && req.path.startsWith('/api/cats/items?')) return ok(listResponse)
      return ok(MUTATION)
    }
    const { byName, fallbackCalls } = makeTools(manager)

    const listed = await runTool(byName.get('list_my_handoff_items'), {})
    expect(listed.count).toBe(2)
    expect((listed.items as ItemRecord[]).map(item => item.item_uid)).toEqual([
      'item_1',
      'item_closed',
    ])
    expect(fallbackCalls).toHaveLength(0)
    const listReq = manager.calls[0]
    expect(listReq.method).toBe('GET')
    expect(listReq.path).toContain('/api/cats/items?')
    expect(listReq.path).toContain('assignee=cat-alpha')
    expect(listReq.path).toContain('include_closed=true')
    expect(listReq.path).not.toContain('/handoff/items')
    expect(listReq.headers?.['X-Cats-Call-Cat-Id']).toBe('cat-alpha')
    expect(listReq.headers?.['X-Cats-Call-Run-Id']).toBe('run-123')

    const completed = await runTool(byName.get('complete_handoff_item'), {
      item_uid: 'item_1',
      expected_version: 2,
      reason: 'shipped',
    })
    expect(completed.action).toBe('e10')
    expect(completed.version).toBe(2)
    expect((completed.item as ItemRecord).item_uid).toBe('item_1')
    expect(completed.event).toBeTruthy()
    expect(completed.events).toBeTruthy()
    const doneReq = manager.calls[1]
    expect(doneReq.method).toBe('POST')
    expect(doneReq.path).toBe('/api/cats/items/item_1/done')
    expect(doneReq.body).toEqual({ expected_version: 2, reason: 'shipped' })
    expect(doneReq.path).not.toContain('/handoff/items')
    expect(doneReq.path).not.toContain('/cat-complete')
    expect(doneReq.headers?.['X-Cats-Call-Cat-Id']).toBe('cat-alpha')
    expect(doneReq.headers?.['X-Cats-Call-Run-Id']).toBe('run-123')
    expect(fallbackCalls).toHaveLength(0)
  })

  it('complete_handoff_item rejects missing expected_version without any LWW write', async () => {
    const manager = new FakeManager()
    const { byName, fallbackCalls } = makeTools(manager)
    const complete = byName.get('complete_handoff_item')!

    const missing = await runTool(complete, { item_uid: 'item_1' })
    expect(missing.ok).toBe(false)
    expect((missing.error as { code: string }).code).toBe('invalid_request')
    expect((missing.error as { message: string }).message).toContain('expected_version')
    const zero = await runTool(complete, { item_uid: 'item_1', expected_version: 0 })
    expect(zero.ok).toBe(false)
    expect((zero.error as { code: string }).code).toBe('invalid_request')
    const missingUid = await runTool(complete, { expected_version: 2 })
    expect(missingUid.ok).toBe(false)
    expect((missingUid.error as { code: string }).code).toBe('invalid_request')

    expect(manager.calls).toHaveLength(0)
    expect(fallbackCalls).toHaveLength(0)

    // Direct fallback caller path (no Items provider) must also refuse
    const legacyCalls: unknown[] = []
    const legacyTools = createCatsCollabTools(async (...args) => {
      legacyCalls.push(args)
      return { ok: true }
    })
    const legacyComplete = legacyTools.find(tool => tool.name === 'complete_handoff_item')!
    const legacyMissing = await runTool(legacyComplete, { item_uid: 'item_1' })
    expect((legacyMissing.error as { code: string }).code).toBe('invalid_request')
    expect(legacyCalls).toHaveLength(0)
  })

  it('routes all 14 items_* tools through canonical CatsItemsService with action/version/item/event(s)', async () => {
    const manager = new FakeManager()
    manager.responder = req => {
      if (req.method === 'GET' && req.path.startsWith('/api/cats/items?')) {
        return ok({
          items: [ITEM],
          count: 1,
          next_cursor: null,
          counts: { open: 1, needs_you: 0, stale: 0 },
          read_only: false,
        })
      }
      if (req.method === 'GET' && req.path.startsWith('/api/cats/items/item_1')) {
        return ok({
          item: ITEM,
          links: [],
          links_fingerprint: 'fp',
          mail_summary: { owed: 0, sent: 0, last_owed_event: null },
          events: [],
          wait: null,
          read_only: false,
        })
      }
      if (req.protocol === undefined && req.path.startsWith('/api/cats/items') && req.method === 'GET') {
        return ok({ ok: true, events: [], next_cursor: null })
      }
      if (req.path.includes('/decide')) {
        return ok({
          ...MUTATION,
          decision: 'approve',
          approval_event_id: 'q-approve',
        })
      }
      return ok(MUTATION)
    }
    const { byName, fallbackCalls } = makeTools(manager)

    const calls: Array<[string, Record<string, unknown>]> = [
      ['items_list', { status: 'working', limit: 5 }],
      ['items_show', { item_uid: 'item_1', events_limit: 5 }],
      ['items_add', { title: 'New task', description: 'd', assignee_kind: 'bot' }],
      ['items_set', { item_uid: 'item_1', expected_version: 2, title: 'Renamed' }],
      ['items_comment', { item_uid: 'item_1', expected_version: 2, text: 'hi' }],
      ['items_done', { item_uid: 'item_1', expected_version: 2 }],
      ['items_cancel', { item_uid: 'item_1', expected_version: 2, reason: 'nope' }],
      ['items_link', { item_uid: 'item_1', expected_version: 2, kind: 'url', ref: 'https://example.test' }],
      ['items_unlink', { item_uid: 'item_1', expected_version: 2, kind: 'url', ref: 'https://example.test' }],
      ['items_reassign', { item_uid: 'item_1', expected_version: 2, assignee_kind: 'owner', assignee_id: null }],
      ['items_snooze', { item_uid: 'item_1', expected_version: 2, days: 3 }],
      ['items_unsnooze', { item_uid: 'item_1', expected_version: 2 }],
      ['items_decide', { item_uid: 'item_1', expected_version: 2, decision: 'approve' }],
      ['items_reopen', { item_uid: 'item_1', expected_version: 2, status: 'working' }],
    ]
    expect(calls.map(([name]) => name)).toEqual([...CATS_ITEMS_TOOL_NAMES])

    const results: Record<string, Record<string, unknown>> = {}
    for (const [name, args] of calls) {
      results[name] = await runTool(byName.get(name), args)
    }

    expect(manager.calls).toHaveLength(14)
    expect(fallbackCalls).toHaveLength(0)
    const requestPaths = new Map<string, CatsBridgeRequest>()
    for (let index = 0; index < calls.length; index += 1) {
      requestPaths.set(calls[index][0], manager.calls[index])
    }
    expect(requestPaths.get('items_list')!.method).toBe('GET')
    expect(requestPaths.get('items_list')!.path).toBe('/api/cats/items?status=working&limit=5')
    expect(requestPaths.get('items_show')!.method).toBe('GET')
    expect(requestPaths.get('items_show')!.path).toBe('/api/cats/items/item_1?events_limit=5')
    expect(requestPaths.get('items_add')!.method).toBe('POST')
    expect(requestPaths.get('items_add')!.path).toBe('/api/cats/items')
    expect(requestPaths.get('items_add')!.body).toEqual({
      title: 'New task',
      description: 'd',
      assignee_kind: 'bot',
    })
    const expectedRoutes: Array<[string, string, string]> = [
      ['items_set', 'PATCH', '/api/cats/items/item_1'],
      ['items_comment', 'POST', '/api/cats/items/item_1/comment'],
      ['items_done', 'POST', '/api/cats/items/item_1/done'],
      ['items_cancel', 'POST', '/api/cats/items/item_1/cancel'],
      ['items_link', 'POST', '/api/cats/items/item_1/link'],
      ['items_unlink', 'POST', '/api/cats/items/item_1/unlink'],
      ['items_reassign', 'POST', '/api/cats/items/item_1/reassign'],
      ['items_snooze', 'POST', '/api/cats/items/item_1/snooze'],
      ['items_unsnooze', 'POST', '/api/cats/items/item_1/unsnooze'],
      ['items_decide', 'POST', '/api/cats/items/item_1/decide'],
      ['items_reopen', 'POST', '/api/cats/items/item_1/reopen'],
    ]
    for (const [name, method, path] of expectedRoutes) {
      const req = requestPaths.get(name)!
      expect(req.method).toBe(method)
      expect(req.path).toBe(path)
      expect(req.headers?.['X-Cats-Call-Cat-Id']).toBe('cat-alpha')
      expect(req.headers?.['X-Cats-Call-Run-Id']).toBe('run-123')
    }
    expect((requestPaths.get('items_done')!.body as Record<string, unknown>).expected_version).toBe(2)
    expect(requestPaths.get('items_done')!.body).not.toHaveProperty('item_uid')
    expect(requestPaths.get('items_comment')!.body).toEqual({
      text: 'hi',
      expected_version: 2,
    })

    for (const name of [
      'items_add',
      'items_set',
      'items_comment',
      'items_done',
      'items_cancel',
      'items_link',
      'items_unlink',
      'items_reassign',
      'items_snooze',
      'items_unsnooze',
      'items_decide',
      'items_reopen',
    ]) {
      const result = results[name]
      expect(result.action).toBe('e10')
      expect(result.version).toBe(2)
      expect((result.item as ItemRecord).item_uid).toBe('item_1')
      expect(result.event).toBeTruthy()
      expect(result.events).toBeTruthy()
    }
    expect(results.items_list.items).toHaveLength(1)
    expect((results.items_show.item as ItemRecord).item_uid).toBe('item_1')
    expect(results.items_decide.decision).toBe('approve')
  })

  it('maps the 8 canonical Items error codes unchanged through tool results', async () => {
    const codes: ItemErrorCode[] = [
      'item_changed',
      'item_closed',
      'not_found',
      'not_owner',
      'items_read_only',
      'items_unavailable',
      'item_has_open_work',
      'question_closed',
    ]
    const manager = new FakeManager()
    manager.responder = () => ok(MUTATION)
    const { byName } = makeTools(manager)
    const doneTool = byName.get('items_done')!

    for (const code of codes) {
      manager.calls = []
      manager.responder = () =>
        fail(ITEM_ERROR_STATUS[code], {
          error: {
            code,
            message: `canonical ${code}`,
            details: { origin: code },
          },
        })
      const result = await runTool(doneTool, {
        item_uid: 'item_1',
        expected_version: 2,
      })
      expect(result.ok).toBe(false)
      const error = result.error as {
        code: string
        status: number
        message: string
        details?: unknown
      }
      expect(error.code).toBe(code)
      expect(error.status).toBe(ITEM_ERROR_STATUS[code])
      expect(error.message).toBe(`canonical ${code}`)
      expect(error.details).toEqual({ origin: code })
      expect(manager.calls).toHaveLength(1)
    }

    // Legacy alias normalization happens in CatsItemsService: version_conflict -> item_changed
    manager.calls = []
    manager.responder = () =>
      fail(409, { error: { code: 'version_conflict', message: 'version mismatch' } })
    const mapped = await runTool(byName.get('items_comment'), {
      item_uid: 'item_1',
      expected_version: 2,
      text: 'hi',
    })
    expect((mapped.error as { code: string }).code).toBe('item_changed')
    expect(manager.calls[0].path).toBe('/api/cats/items/item_1/comment')
  })

  it('keeps mail/todo actions on the legacy caller and supports caller fallback without an Items provider', async () => {
    const calls: Array<{
      action: CatsCollabAction
      payload: Record<string, unknown>
      catId: string
      runId?: string
    }> = []
    const caller: CatsCollabCaller = async (action, payload, context) => {
      calls.push({ action, payload, catId: context.catId, runId: context.runId })
      return { ok: true, action }
    }
    const registry = new ToolRegistry()
    registerCatsCollabTools(registry, caller)
    const mail = registry.getTool('list_cat_mail')!
    const items = registry.getTool('list_my_handoff_items')!
    const complete = registry.getTool('complete_handoff_item')!
    const todo = registry.getTool('cat_todo_write')!
    const itemsList = registry.getTool('items_list')!

    await mail.execute({}, CAT_CTX)
    await items.execute({}, CAT_CTX)
    await complete.execute(
      { item_uid: 'item-1', expected_version: 2, reason: 'shipped' },
      CAT_CTX
    )
    await todo.execute(
      {
        todos: [
          { content: 'Investigate', status: 'in_progress', active_form: 'Investigating' },
          { content: 'Old task', status: 'deleted' },
        ],
      },
      CAT_CTX
    )
    await itemsList.execute({ status: 'working', limit: 5 }, CAT_CTX)

    expect(calls).toEqual([
      { action: 'list_cat_mail', payload: {}, catId: 'cat-alpha', runId: 'run-123' },
      { action: 'list_my_handoff_items', payload: {}, catId: 'cat-alpha', runId: 'run-123' },
      {
        action: 'complete_handoff_item',
        payload: { item_uid: 'item-1', expected_version: 2, reason: 'shipped' },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
      {
        action: 'cat_todo_write',
        payload: {
          todos: [{ content: 'Investigate', status: 'in_progress', activeForm: 'Investigating' }],
        },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
      {
        action: 'items_list',
        payload: { query: { status: 'working', limit: 5 } },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
    ])
  })
})