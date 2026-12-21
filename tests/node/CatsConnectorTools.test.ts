import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CATS_CONNECTOR_TOOL_NAMES,
  createCatsConnectorTools,
  registerCatsConnectorTools,
  resolveCatsConnectorContext,
  type CatsConnectorCaller,
} from '../../src/main/cats/CatsConnectorTools'
import { CatsSidecarManager } from '../../src/main/cats/CatsSidecarManager'
import { AgentHostClient } from '../../src/main/host/AgentHostClient'
import { deriveCatsToolAllowlist } from '../../src/main/cats/CatsAgentHostRunner'
import { PermissionEngine } from '../../src/main/agent/permissions/PermissionEngine'
import { AgentEngine } from '../../src/main/agent/core/AgentEngine'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'

describe('Batch O2-Backend: Cats connector + automation tools', () => {
  const ctx = {
    workspaceRoot: '/tmp/work',
    sessionId: 'cats:cat-alpha:g1',
    catId: 'cat-alpha',
    runId: 'run-123',
  }

  it('exposes exactly the five connector/automation tools', () => {
    const tools = createCatsConnectorTools(async () => ({ ok: true }))
    expect(tools.map((tool) => tool.name)).toEqual([...CATS_CONNECTOR_TOOL_NAMES])
    expect(CATS_CONNECTOR_TOOL_NAMES).toEqual([
      'send_feishu_message',
      'send_qq_email',
      'create_automation',
      'list_automations',
      'toggle_automation',
    ])
  })

  it('routes each tool to its sidecar action with cat/run context', async () => {
    const calls: Array<{
      action: string
      payload: Record<string, unknown>
      catId: string
      runId?: string
    }> = []
    const caller: CatsConnectorCaller = async (action, payload, context) => {
      calls.push({ action, payload, catId: context.catId, runId: context.runId })
      return { ok: true, action }
    }
    const registry = new ToolRegistry()
    registerCatsConnectorTools(registry, caller)

    const feishu = registry.getTool('send_feishu_message')!
    const email = registry.getTool('send_qq_email')!
    const create = registry.getTool('create_automation')!
    const list = registry.getTool('list_automations')!
    const toggle = registry.getTool('toggle_automation')!

    await feishu.execute({ title: 'Build done', content: 'All green' }, ctx)
    await email.execute({ to: 'a@qq.com', subject: 'Hi', body: 'Body' }, ctx)
    await create.execute({ name: '日报', schedule_expr: '0 9 * * *', prompt: '生成今日日报' }, ctx)
    await list.execute({}, ctx)
    await toggle.execute({ automation_id: 'item-o2-1', enabled: false }, ctx)

    expect(calls).toEqual([
      {
        action: 'feishu_send',
        payload: { title: 'Build done', content: 'All green' },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
      {
        action: 'qq_mail_send',
        payload: { to: 'a@qq.com', subject: 'Hi', body: 'Body' },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
      {
        action: 'automation_create',
        payload: { name: '日报', schedule_expr: '0 9 * * *', prompt: '生成今日日报' },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
      { action: 'automation_list', payload: {}, catId: 'cat-alpha', runId: 'run-123' },
      {
        action: 'automation_toggle',
        payload: { automation_id: 'item-o2-1', enabled: false },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
    ])
  })

  it('accepts a recipient list for send_qq_email and rejects malformed arguments', async () => {
    const calls: Array<{ action: string; payload: Record<string, unknown> }> = []
    const caller: CatsConnectorCaller = async (action, payload) => {
      calls.push({ action, payload })
      return { ok: true }
    }
    const registry = new ToolRegistry()
    registerCatsConnectorTools(registry, caller)
    const email = registry.getTool('send_qq_email')!
    const feishu = registry.getTool('send_feishu_message')!
    const create = registry.getTool('create_automation')!
    const toggle = registry.getTool('toggle_automation')!

    await email.execute({ to: ['a@qq.com', 'b@qq.com'], subject: 'Hi', body: 'Body' }, ctx)
    expect(calls[0].payload.to).toEqual(['a@qq.com', 'b@qq.com'])

    await expect(email.execute({ to: 'not-an-email', subject: 'Hi', body: 'Body' }, ctx)).rejects.toThrow()
    await expect(email.execute({ to: 'a@qq.com', subject: '', body: 'Body' }, ctx)).rejects.toThrow()
    await expect(feishu.execute({ title: '', content: 'Body' }, ctx)).rejects.toThrow()
    await expect(
      create.execute({ name: '日报', schedule_expr: '', prompt: 'p' }, ctx)
    ).rejects.toThrow()
    await expect(
      toggle.execute({ automation_id: 'item-o2-1', enabled: 'false' as unknown as boolean }, ctx)
    ).rejects.toThrow(/invalid_enabled|boolean/i)
    await expect(
      toggle.execute({ automation_id: 'item-o2-1', enabled: 1 as unknown as boolean }, ctx)
    ).rejects.toThrow(/invalid_enabled|boolean/i)
    await expect(
      toggle.execute({ automation_id: 'item-o2-1', enabled: null as unknown as boolean }, ctx)
    ).rejects.toThrow(/invalid_enabled|boolean/i)
    // Invalid arguments must never reach the sidecar caller.
    expect(calls).toHaveLength(1)
  })

  it('fails closed outside a Cat session and derives catId from the session id', async () => {
    const calls: Array<{ catId: string; runId?: string }> = []
    const caller: CatsConnectorCaller = async (_action, _payload, context) => {
      calls.push({ catId: context.catId, runId: context.runId })
      return { ok: true }
    }
    const registry = new ToolRegistry()
    registerCatsConnectorTools(registry, caller)
    const list = registry.getTool('list_automations')!

    await list.execute({}, { workspaceRoot: '/tmp/work', sessionId: 'cats:cat-beta:g2', runId: 'run-9' })
    expect(calls[0]).toEqual({ catId: 'cat-beta', runId: 'run-9' })

    await expect(
      list.execute({}, { workspaceRoot: '/tmp/work', sessionId: 'native-session' })
    ).rejects.toThrow(/only available in an active Cat session/i)
    expect(calls).toHaveLength(1)

    expect(() => resolveCatsConnectorContext({ workspaceRoot: '/tmp/work' })).toThrow(
      /only available in an active Cat session/i
    )
    expect(resolveCatsConnectorContext({ workspaceRoot: '/tmp/work', catId: ' cat-gamma ' })).toEqual({
      catId: 'cat-gamma',
      runId: undefined,
    })
  })

  it('formats caller results as tool output text', async () => {
    const registry = new ToolRegistry()
    registerCatsConnectorTools(registry, async () => ({ ok: true, connector_id: 'item-o2-1' }))
    const out = await registry
      .getTool('send_feishu_message')!
      .execute({ title: 't', content: 'c' }, ctx)
    expect(String(out)).toContain('"connector_id":"item-o2-1"')
  })

  it('keeps all five connector/automation tools in the Cats allowlist across modes and workspace states', () => {
    for (const mode of ['read_only', 'controlled', 'workspace_write'] as const) {
      for (const hasWorkspace of [true, false]) {
        const allow = deriveCatsToolAllowlist(mode, hasWorkspace)
        for (const name of CATS_CONNECTOR_TOOL_NAMES) expect(allow).toContain(name)
      }
    }
  })

  it('PermissionEngine fails closed in Native chats and applies Cats mode matrix for outbound vs automation tools', () => {
    const native = new PermissionEngine()
    for (const name of CATS_CONNECTOR_TOOL_NAMES) {
      expect(native.evaluate(name, {}, 'bypass')).toMatchObject({
        allowed: false,
        behavior: 'deny',
      })
    }

    const readOnly = new PermissionEngine({ catsPermissionMode: 'read_only' })
    expect(readOnly.evaluate('send_feishu_message', {}, 'bypass')).toMatchObject({
      allowed: false,
      behavior: 'deny',
    })
    expect(readOnly.evaluate('send_qq_email', {}, 'bypass')).toMatchObject({
      allowed: false,
      behavior: 'deny',
    })
    // SEC-1 / CATS-004: read_only allows list_automations without approval, but
    // automation mutation tools are denied (no ask/prompt bypass shortcut).
    expect(readOnly.evaluate('list_automations', {}, 'bypass')).toMatchObject({
      allowed: true,
      requiresApproval: false,
      behavior: 'allow',
    })
    for (const name of ['create_automation', 'toggle_automation']) {
      expect(readOnly.evaluate(name, {}, 'bypass')).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }

    const controlled = new PermissionEngine({ catsPermissionMode: 'controlled' })
    expect(controlled.evaluate('send_feishu_message', {}, 'bypass')).toMatchObject({
      allowed: true,
      requiresApproval: true,
      behavior: 'ask',
    })
    expect(controlled.evaluate('send_qq_email', {}, 'bypass')).toMatchObject({
      allowed: true,
      requiresApproval: true,
      behavior: 'ask',
    })
    for (const name of ['create_automation', 'list_automations', 'toggle_automation']) {
      expect(controlled.evaluate(name, {}, 'bypass')).toMatchObject({
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
      })
    }

    const wsWrite = new PermissionEngine({ catsPermissionMode: 'workspace_write' })
    for (const name of CATS_CONNECTOR_TOOL_NAMES) {
      expect(wsWrite.evaluate(name, {}, 'bypass')).toMatchObject({
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
      })
    }
  })

  it('CatsSidecarManager.callConnectorTool routes actions to sidecar paths/methods with auth and cat/run context', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} })
      return new Response(JSON.stringify({ ok: true, automation: { automation_id: 'item-o2-1' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch
    const manager = new CatsSidecarManager({
      dataDir: 'D:\\Temp\\cats-o2w-test-data',
      configPath: 'D:\\Temp\\cats-o2w-test-config.json',
      scriptPath: 'D:\\Temp\\cats_host.py',
      origin: 'http://localhost:5173',
      fetchFn,
    })
    ;(manager as any).status = { state: 'ready', baseUrl: 'http://127.0.0.1:18998' }
    ;(manager as any).session = { token: 'session-token', csrf: 'csrf-token' }

    const feishu = await manager.callConnectorTool(
      'feishu_send',
      { title: 'Build done', content: 'All green' },
      { catId: 'cat-alpha', runId: 'run-1' }
    )
    expect(feishu.ok).toBe(true)
    expect(requests[0].url).toBe('http://127.0.0.1:18998/api/cats/cat-alpha/connectors/feishu/send')
    expect(requests[0].init.method).toBe('POST')
    const h0 = requests[0].init.headers as Record<string, string>
    expect(h0.Authorization).toBe('Bearer session-token')
    expect(h0.Origin).toBe('http://localhost:5173')
    expect(h0['X-Cats-CSRF']).toBe('csrf-token')
    expect(h0['X-Cats-Call-Cat-Id']).toBe('cat-alpha')
    expect(h0['X-Cats-Call-Run-Id']).toBe('run-1')
    expect(JSON.parse(String(requests[0].init.body))).toEqual({ title: 'Build done', content: 'All green' })

    await manager.callConnectorTool(
      'qq_mail_send',
      { to: ['a@qq.com'], subject: 'Hi', body: 'Body' },
      { catId: 'cat-alpha', runId: 'run-2' }
    )
    expect(requests[1].url).toBe('http://127.0.0.1:18998/api/cats/cat-alpha/connectors/qq_mail/send')
    expect(requests[1].init.method).toBe('POST')
    expect(JSON.parse(String(requests[1].init.body))).toEqual({
      to: ['a@qq.com'],
      subject: 'Hi',
      body: 'Body',
    })

    await manager.callConnectorTool('automation_list', {}, { catId: 'cat-alpha' })
    expect(requests[2].url).toBe('http://127.0.0.1:18998/api/cats/cat-alpha/automations')
    expect(requests[2].init.method).toBe('GET')

    await manager.callConnectorTool(
      'automation_create',
      { name: '日报', schedule_expr: '0 9 * * *', prompt: '生成今日日报' },
      { catId: 'cat-alpha', runId: 'run-3' }
    )
    expect(requests[3].url).toBe('http://127.0.0.1:18998/api/cats/cat-alpha/automations')
    expect(requests[3].init.method).toBe('POST')
    expect(JSON.parse(String(requests[3].init.body))).toEqual({
      name: '日报',
      schedule_expr: '0 9 * * *',
      prompt: '生成今日日报',
    })

    await manager.callConnectorTool(
      'automation_toggle',
      { automation_id: 'item-o2-1', enabled: false },
      { catId: 'cat-alpha', runId: 'run-4' }
    )
    expect(requests[4].url).toBe('http://127.0.0.1:18998/api/cats/cat-alpha/automations/item-o2-1')
    expect(requests[4].init.method).toBe('PATCH')
    expect(JSON.parse(String(requests[4].init.body))).toEqual({ enabled: false })

    const missingContext = await manager.callConnectorTool('automation_list', {}, {})
    expect(missingContext.ok).toBe(false)
    expect(missingContext.status).toBe(400)

    // W-4: enabled must be a strict boolean; weak truthy/falsy coercion is rejected.
    const requestCountBeforeInvalid = requests.length
    for (const enabled of ['false', 'true', 1, 0, null, undefined]) {
      const invalid = await manager.callConnectorTool(
        'automation_toggle',
        { automation_id: 'item-o2-1', enabled },
        { catId: 'cat-alpha', runId: 'run-invalid' }
      )
      expect(invalid.ok).toBe(false)
      expect(invalid.status).toBe(400)
      expect(invalid.error?.code).toBe('invalid_enabled')
    }
    expect(requests).toHaveLength(requestCountBeforeInvalid)

    const invalidAction = await manager.callConnectorTool('unknown', {}, { catId: 'cat-alpha' })
    expect(invalidAction.ok).toBe(false)
    expect(invalidAction.error?.code).toBe('invalid_connector_action')
    expect(requests).toHaveLength(5)
  })

  it('AgentHostClient forwards cats.connector desktop requests through the connector bridge', async () => {
    const client = new AgentHostClient('ghost-agent-host.js', {} as any, () => {})
    const calls: Array<{ action: string; payload: Record<string, unknown> }> = []
    client.catsConnectorBridge = {
      call: async (action, payload) => {
        calls.push({ action, payload })
        return { automations: [], count: 0 }
      },
    }
    const result = await (client as any).executeDesktop(
      {
        type: 'request',
        method: 'cats.connector',
        params: { action: 'automation_list', cat_id: 'cat-alpha', run_id: 'run-9' },
      },
      {} as any
    )
    expect(result).toEqual({ result: { automations: [], count: 0 } })
    expect(calls).toEqual([
      { action: 'automation_list', payload: { action: 'automation_list', cat_id: 'cat-alpha', run_id: 'run-9' } },
    ])

    const missing = new AgentHostClient('ghost-agent-host.js', {} as any, () => {})
    const failure = await (missing as any).executeDesktop(
      { type: 'request', method: 'cats.connector', params: { action: 'automation_list' } },
      {} as any
    )
    expect(failure.error?.message).toContain('Cats connector bridge unavailable')
  })

  it('mentions connector and automation tools in the Cats prompt only', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'nexus-cats-connector-prompt-'))
    try {
      const catsPrompt = new AgentEngine({
        workspaceRoot: workspace,
        systemPromptProfile: { kind: 'cats', catName: 'Alpha' },
        catsPermissionMode: 'read_only',
      }).getBaseSystemPrompt()
      expect(catsPrompt).toContain('send_feishu_message')
      expect(catsPrompt).toContain('send_qq_email')
      expect(catsPrompt).toContain('create_automation')
      expect(catsPrompt).toContain('list_automations')
      expect(catsPrompt).toContain('toggle_automation')

      const nativePrompt = new AgentEngine({ workspaceRoot: workspace }).getBaseSystemPrompt()
      expect(nativePrompt).not.toContain('send_feishu_message')
      expect(nativePrompt).not.toContain('create_automation')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})
