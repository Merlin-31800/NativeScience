import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CATS_MAIL_TOOL_NAMES,
  createCatsMailTools,
  registerCatsMailTools,
  type CatsMailCaller,
} from '../../src/main/cats/CatsMailTools'
import { deriveCatsToolAllowlist } from '../../src/main/cats/CatsAgentHostRunner'
import { CatsSidecarManager } from '../../src/main/cats/CatsSidecarManager'
import { PermissionEngine } from '../../src/main/agent/permissions/PermissionEngine'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { AgentEngine } from '../../src/main/agent/core/AgentEngine'

describe('Batch M1: Cat Mail tools, allowlist, permission and sidecar routing', () => {
  it('keeps all three Cat Mail tools in the Cats allowlist even without a workspace', () => {
    for (const mode of ['read_only', 'controlled', 'workspace_write'] as const) {
      for (const hasWorkspace of [false, true]) {
        const allow = deriveCatsToolAllowlist(mode, hasWorkspace)
        expect(allow).toEqual(expect.arrayContaining([...CATS_MAIL_TOOL_NAMES]))
      }
    }
    const noWs = deriveCatsToolAllowlist('read_only', false)
    expect(noWs).toContain('AskUserQuestion')
    expect(noWs).not.toContain('Read')
    expect(noWs).not.toContain('Bash')
  })

  it('allows Cat Mail tools without approval only in writable Cats policy, denies them in read_only, and fails closed in Native chats', () => {
    const readOnlyPerm = new PermissionEngine({
      catsPermissionMode: 'read_only',
      toolAllowlist: deriveCatsToolAllowlist('read_only', false),
    })
    for (const tool of CATS_MAIL_TOOL_NAMES) {
      expect(readOnlyPerm.evaluate(tool, {}, 'ask')).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }
    for (const mode of ['controlled', 'workspace_write'] as const) {
      const catsPerm = new PermissionEngine({
        catsPermissionMode: mode,
        toolAllowlist: deriveCatsToolAllowlist(mode, false),
      })
      for (const tool of CATS_MAIL_TOOL_NAMES) {
        expect(catsPerm.evaluate(tool, {}, 'ask')).toMatchObject({
          allowed: true,
          requiresApproval: false,
          behavior: 'allow',
        })
      }
    }

    // Native chats have no catsPermissionMode: always deny, even with bypass or an injected allowlist.
    const native = new PermissionEngine()
    const nativeBypass = new PermissionEngine({ toolAllowlist: ['Read', 'ask_cat'] })
    for (const tool of CATS_MAIL_TOOL_NAMES) {
      expect(native.evaluate(tool, {}, 'bypass')).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
      expect(nativeBypass.evaluate(tool, {}, 'ask')).toMatchObject({
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
      })
    }
  })

  it('routes ask_cat / handoff_cat / reply_cat to sidecar actions and forwards cat_id/run_id context', async () => {
    const calls: Array<{ action: string; payload: Record<string, unknown>; catId: string; runId?: string }> = []
    const caller: CatsMailCaller = async (action, payload, context) => {
      calls.push({ action, payload, catId: context.catId, runId: context.runId })
      return { ok: true, action }
    }
    const registry = new ToolRegistry()
    registerCatsMailTools(registry, caller)
    const ask = registry.getTool('ask_cat')!
    const handoff = registry.getTool('handoff_cat')!
    const reply = registry.getTool('reply_cat')!
    const ctx = { workspaceRoot: '/tmp/work', sessionId: 'cats:cat-alpha:g1', catId: 'cat-alpha', runId: 'run-123' }

    const askOut = await ask.execute({ to_cat_id: 'cat-beta', subject: 'Question', body: 'What? ' }, ctx)
    const handoffOut = await handoff.execute({ to_cat_id: 'cat-gamma', subject: 'Handoff', body: 'Take it.' }, ctx)
    const replyOut = await reply.execute({ mail_id: 'item-mail-1', body: 'Answer.' }, ctx)

    expect(String(askOut)).toContain('"action":"send"')
    expect(String(handoffOut)).toContain('"action":"send"')
    expect(String(replyOut)).toContain('"action":"reply"')
    expect(calls).toEqual([
      {
        action: 'send',
        payload: { to_cat_id: 'cat-beta', kind: 'question', subject: 'Question', body: 'What? ' },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
      {
        action: 'send',
        payload: { to_cat_id: 'cat-gamma', kind: 'handoff', subject: 'Handoff', body: 'Take it.' },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
      {
        action: 'reply',
        payload: { mail_id: 'item-mail-1', body: 'Answer.' },
        catId: 'cat-alpha',
        runId: 'run-123',
      },
    ])

    // Without an explicit catId, derive it from the Cats session id (cats:<catId>:<gen>).
    calls.length = 0
    await reply.execute(
      { mail_id: 'item-mail-2', body: 'From session id.' },
      { workspaceRoot: '/tmp/work', sessionId: 'cats:cat-beta:g2', runId: 'run-456' }
    )
    expect(calls[0]).toMatchObject({ action: 'reply', catId: 'cat-beta', runId: 'run-456' })

    // Outside a Cat session the tool fails closed.
    await expect(
      reply.execute({ mail_id: 'x', body: 'y' }, { workspaceRoot: '/tmp/work', sessionId: 'native-session' })
    ).rejects.toThrow(/only available in an active Cat session/i)

    const tools = createCatsMailTools(caller)
    expect(tools.map((tool) => tool.name)).toEqual(['ask_cat', 'handoff_cat', 'reply_cat'])
  })

  it('advertises cat_id or unique display_name in ask_cat/handoff_cat to_cat_id schemas', () => {
    const tools = createCatsMailTools(async () => ({ ok: true }))
    for (const name of ['ask_cat', 'handoff_cat'] as const) {
      const tool = tools.find((item) => item.name === name)!
      const desc = ((tool.parameters as any).shape.to_cat_id.description ?? '') as string
      expect(desc).toMatch(/cat_id/i)
      expect(desc).toMatch(/unique display_name/i)
    }
  })

  it('CatsSidecarManager.callMail targets the mail endpoints with session auth/CSRF and cat/run context', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} })
      return new Response(JSON.stringify({ ok: true, mail_id: 'item-mail-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const manager = new CatsSidecarManager({
      dataDir: 'D:\\Temp\\cats-m1-test-data',
      configPath: 'D:\\Temp\\cats-m1-test-config.json',
      scriptPath: 'D:\\Temp\\cats_host.py',
      origin: 'http://localhost:5173',
      fetchFn,
    })
    ;(manager as any).status = { state: 'ready', baseUrl: 'http://127.0.0.1:18999' }
    ;(manager as any).session = { token: 'session-token', csrf: 'csrf-token' }

    const sent = await manager.callMail(
      'send',
      { to_cat_id: 'cat-beta', kind: 'question', subject: 'Contract', body: 'Reply shape?' },
      { catId: 'cat-alpha', runId: 'run-77' }
    )
    expect(sent.ok).toBe(true)
    expect(requests[0].url).toBe('http://127.0.0.1:18999/api/cats/mail/send')
    expect(requests[0].init.method).toBe('POST')
    const sendHeaders = requests[0].init.headers as Record<string, string>
    expect(sendHeaders.Authorization).toBe('Bearer session-token')
    expect(sendHeaders.Origin).toBe('http://localhost:5173')
    expect(sendHeaders['X-Cats-CSRF']).toBe('csrf-token')
    expect(sendHeaders['X-Cats-Call-Cat-Id']).toBe('cat-alpha')
    expect(sendHeaders['X-Cats-Call-Run-Id']).toBe('run-77')
    expect(JSON.parse(String(requests[0].init.body))).toEqual({
      from_cat_id: 'cat-alpha',
      to_cat_id: 'cat-beta',
      kind: 'question',
      subject: 'Contract',
      body: 'Reply shape?',
      from_run_id: 'run-77',
    })

    const replied = await manager.callMail(
      'reply',
      { mail_id: 'item-mail-1', body: 'Shape is {mail_id, status}.' },
      { catId: 'cat-beta', runId: 'run-88' }
    )
    expect(replied.ok).toBe(true)
    expect(requests[1].url).toBe('http://127.0.0.1:18999/api/cats/mail/reply')
    expect(requests[1].init.method).toBe('POST')
    const replyHeaders = requests[1].init.headers as Record<string, string>
    expect(replyHeaders.Authorization).toBe('Bearer session-token')
    expect(replyHeaders['X-Cats-CSRF']).toBe('csrf-token')
    expect(replyHeaders['X-Cats-Call-Cat-Id']).toBe('cat-beta')
    expect(replyHeaders['X-Cats-Call-Run-Id']).toBe('run-88')
    expect(JSON.parse(String(requests[1].init.body))).toEqual({
      mail_id: 'item-mail-1',
      from_cat_id: 'cat-beta',
      body: 'Shape is {mail_id, status}.',
    })

    const inbox = await manager.callMail('inbox', {}, { catId: 'cat-alpha' })
    expect(inbox.ok).toBe(true)
    expect(requests[2].url).toBe('http://127.0.0.1:18999/api/cats/mail/inbox?cat_id=cat-alpha')
    expect(requests[2].init.method).toBe('GET')

    const missingContext = await manager.callMail('send', { to_cat_id: 'cat-beta' }, {})
    expect(missingContext.ok).toBe(false)
    expect(missingContext.status).toBe(400)
    expect(requests).toHaveLength(3)
  })

  it('mentions Cat Mail usage in the Cats prompt only, leaving Native prompt unchanged', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'nexus-cats-mail-prompt-'))
    try {
      const catsPrompt = new AgentEngine({
        workspaceRoot: workspace,
        systemPromptProfile: { kind: 'cats', catName: 'Alpha' },
        catsPermissionMode: 'read_only',
      }).getBaseSystemPrompt()
      expect(catsPrompt).toContain('ask_cat')
      expect(catsPrompt).toContain('handoff_cat')
      expect(catsPrompt).toContain('reply_cat')
      expect(catsPrompt).toContain('[Cat Mail')

      const nativePrompt = new AgentEngine({ workspaceRoot: workspace }).getBaseSystemPrompt()
      expect(nativePrompt).not.toContain('ask_cat')
      expect(nativePrompt).not.toContain('reply_cat')
      expect(nativePrompt).not.toContain('[Cat Mail')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})