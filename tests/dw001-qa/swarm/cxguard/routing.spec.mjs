// Route and authorization regressions only. No external service or account is used.
import { it, expect, vi, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SubagentManager } from '@main/agent/subagents/SubagentManager'
import { loadBuiltInRolesOnly } from '@main/agent/subagents/roles'
import { MockLLMProvider } from '@main/agent/providers/LLMProvider'
import { PermissionEngine } from '@main/agent/permissions/PermissionEngine'
import { ToolRegistry } from '@main/agent/tools/ToolRegistry'
import { once, clearWordRequests, beginWord } from '@main/agent/tools/wordStorage'
import { setDesktopCapabilities } from '@main/agent/runtime/desktopCapabilities'

const key = 'not-a-real-secret'
const model = 'same-name'
const profile = (id, apiFormat, apiKey = '') => ({
  id,
  name: id,
  apiFormat,
  apiKey,
  enabled: true,
  baseURL: apiKey ? 'https://test.invalid' : '',
  models: [{ id: model, name: model, enabled: true }],
})
function setup() {
  const codex = profile('codex', 'codex_app_server')
  const http = profile('http', 'responses', key)
  const config = {
    providers: [http, codex],
    activeProviderId: 'codex',
    activeModelId: model,
    apiKey: key,
    anthropicApiKey: key,
    geminiApiKey: key,
  }
  const factory = vi.fn(() => new MockLLMProvider())
  const make = (persistencePath) =>
    new SubagentManager({
      workspaceRoot: resolve('.tmp/cxguard'),
      toolRegistry: new ToolRegistry(),
      getProvider: () => new MockLLMProvider(),
      providerConfig: config,
      roles: loadBuiltInRolesOnly(),
      providerFactory: factory,
      persistencePath,
    })
  return { config, codex, http, factory, make }
}
mkdirSync('.tmp/cxguard', { recursive: true })

it('uses an enabled account for an effort override and excludes unrelated credentials', async () => {
  const { make, factory, codex } = setup()
  Object.assign(codex, { apiKey: key, baseURL: 'https://test.invalid' })
  const manager = make()
  const { agent_id } = manager.spawn({ message: 'synthetic', reasoningEffort: 'high' })
  await manager.wait([agent_id], 2000)
  expect(factory).toHaveBeenCalledTimes(1)
  const request = factory.mock.calls[0][0]
  expect(request).toMatchObject({
    activeProviderId: 'codex',
    activeModelId: model,
    reasoningEffort: 'high',
    providers: [{ apiFormat: 'codex_app_server', apiKey: '', baseURL: '' }],
  })
  expect(JSON.stringify(request)).not.toContain(key)
  expect(codex.apiKey).toBe(key)
})
for (const [description, edit] of [
  [
    'disabled provider',
    ({ codex }) => {
      codex.enabled = false
    },
  ],
  [
    'disabled model',
    ({ codex }) => {
      codex.models[0].enabled = false
    },
  ],
  [
    'deleted model',
    ({ codex }) => {
      codex.models = []
    },
  ],
  [
    'wrong protocol',
    ({ codex }) => {
      codex.apiFormat = 'chat_completions'
    },
  ],
  [
    'duplicate id',
    ({ config, codex }) => {
      config.providers.push({ ...codex })
    },
  ],
  [
    'spoofed protocol',
    ({ http, config }) => {
      http.apiFormat = 'codex_app_server'
      config.activeProviderId = 'http'
    },
  ],
  [
    'HTTP without a key',
    ({ http, config }) => {
      http.apiKey = ''
      config.activeProviderId = 'http'
    },
  ],
  [
    'unrequested account fallback',
    ({ http, config }) => {
      http.enabled = false
      config.activeProviderId = 'http'
    },
  ],
]) {
  it('rejects ' + description + ' before contacting a provider', () => {
    const suite = setup()
    edit(suite)
    expect(() => suite.make().spawn({ message: 'synthetic', model })).toThrow()
    expect(suite.factory).not.toHaveBeenCalled()
  })
}
it('retains an explicit choice of HTTP provider and its own key', async () => {
  const { make, factory } = setup()
  const manager = make()
  const { agent_id } = manager.spawn({ message: 'synthetic', providerId: 'http', model })
  await manager.wait([agent_id], 2000)
  expect(factory.mock.calls[0][0]).toMatchObject({ activeProviderId: 'http', apiKey: key })
})
it('restores inherited Codex children by saved route even after a desktop model switch', async () => {
  const { config, make, factory } = setup()
  const file = resolve(mkdtempSync(resolve('.tmp/cxguard/restore-')), 'children.json')
  const first = make(file)
  const { agent_id } = first.spawn({ message: 'synthetic' })
  await first.wait([agent_id], 2000)
  expect(readFileSync(file, 'utf8')).not.toContain(key)
  config.activeProviderId = 'http'
  const next = make(file)
  await next.send(agent_id, 'synthetic follow-up')
  await next.wait([agent_id], 2000)
  expect(factory.mock.calls.at(-1)[0].activeProviderId).toBe('codex')
})

it('does not deliver a legacy unpinned child transcript to a newly selected account', async () => {
  const { config, make, factory } = setup()
  const file = resolve(mkdtempSync(resolve('.tmp/cxguard/legacy-')), 'children.json')
  const first = make(file)
  config.activeProviderId = undefined
  const { agent_id } = first.spawn({ message: 'synthetic' })
  await first.wait([agent_id], 2000)
  config.activeProviderId = 'codex'
  const next = make(file)
  await next.send(agent_id, 'queued only')
  expect(next.inspect(agent_id)?.read_only).toBe(true)
  expect(factory).not.toHaveBeenCalled()
})

afterEach(() => {
  clearWordRequests()
  setDesktopCapabilities()
})
const file = resolve('.tmp/cxguard/sample.docx')
const ctx = { sessionId: 'fixture', toolCallId: 'call', workspaceRoot: resolve('.tmp/cxguard') }
it('denies Word writes without a lease and rechecks cancellation before committing', async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ token: 'stub', data: new Uint8Array() })
  setDesktopCapabilities({ runDocsCommandForPath: call })
  await expect(beginWord(ctx, file, 'write')).rejects.toThrow('GRANT_DENIED')
  const ctl = new AbortController()
  const lease = await beginWord({ ...ctx, signal: ctl.signal }, file, 'write')
  ctl.abort()
  await expect(lease.commit(new Uint8Array())).rejects.toThrow('CANCELED')
  expect(call.mock.calls.map(([name]) => name)).toEqual(['storage.begin', 'storage.begin'])
})
it('cannot replay authorized text by reusing a scoped read ID or changing the target', async () => {
  const work = vi.fn(async () => 'synthetic selection')
  const read = ['read_blocks', { startBlockIndex: 0, endBlockIndex: 0 }]
  await expect(once(ctx, file, read, work)).resolves.toBe('synthetic selection')
  expect(() => once(ctx, file, read, work)).toThrow('GRANT_DENIED')
  expect(() => once(ctx, file + '.docx', read, work)).toThrow('IDEMPOTENCY_MISMATCH')
  expect(work).toHaveBeenCalledOnce()
})

it('retains native workspace edit policy, explicit approval and deny rules', () => {
  const engine = new PermissionEngine()
  engine.setWorkspaceRoot(ctx.workspaceRoot)
  const tool = 'docx_insert_content'
  const args = { filePath: file, html: '<p>Synthetic</p>', afterBlockIndex: 0 }
  expect(engine.evaluate(tool, args, 'ask')).toMatchObject({ allowed: true, requiresApproval: false })
  expect(engine.evaluate(tool, args, 'plan').allowed).toBe(false)
  engine.addRule({ ruleStr: tool, behavior: 'ask', source: 'session' })
  expect(engine.evaluate(tool, args, 'ask')).toMatchObject({ allowed: true, requiresApproval: true })
  engine.addRule({ ruleStr: tool, behavior: 'deny', source: 'policySettings' })
  expect(engine.evaluate(tool, args, 'ask').allowed).toBe(false)
})
