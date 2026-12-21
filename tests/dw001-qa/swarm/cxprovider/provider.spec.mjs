// Offline only. Exercise real query/approval scheduling with a synthetic approved tool.
import { vi, expect, it, beforeEach } from 'vitest'
import { z } from 'zod'
import { createProvider } from '../../../../src/main/agent/providers/ProviderFactory'
import { CodexProvider } from '../../../../src/main/agent/providers/CodexProvider'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { query } from '../../../../src/agent/core/query'
import { streamCodexAppServer as transport } from '../../../../src/packages/ai-provider/codex-app-server'
vi.mock('../../../../src/packages/ai-provider/codex-app-server', () => ({ streamCodexAppServer: vi.fn() }))

const account = {
  id: 'codex',
  enabled: true,
  apiFormat: 'codex_app_server',
  models: [{ id: 'model-test', maxOutputTokens: 4096, enabled: true }],
}
const http = { ...account, id: 'http', apiFormat: 'responses' }
const config = { providers: [http, account], activeProviderId: 'codex', activeModelId: 'model-test' }
const request = { id: 'r1', name: 'docx_apply_ops', input: { ops: [{ op: 'setFont', bold: true }] } }
const tool = {
  name: request.name,
  description: () => 'synthetic Word operation',
  parameters: z.object({ ops: z.array(z.record(z.unknown())) }),
  requiresApproval: () => true,
  execute: vi.fn(async () => 'test receipt'),
}
const input = [
  { role: 'system', content: 'policy' },
  { role: 'user', content: '加粗' },
]
beforeEach(() => {
  transport.mockReset()
  tool.execute.mockClear()
})

it('selects the account by id even when HTTP offers the same model', () => {
  expect(createProvider(config)).toBeInstanceOf(CodexProvider)
  expect(createProvider({ ...config, activeProviderId: 'http' })).not.toBeInstanceOf(CodexProvider)
  expect(createProvider({ providerType: 'codex', model: 'model-test' })).toBeInstanceOf(CodexProvider)
  for (const providers of [
    [http],
    [account, account],
    [http, { ...account, enabled: false }],
    [http, { ...account, models: [] }],
    [{ ...account, apiFormat: 'responses' }],
  ]) {
    expect(() => createProvider({ ...config, providers })).toThrow(/Codex/)
  }
  expect(() => createProvider({ ...config, activeModelId: 'missing' })).toThrow(/Codex/)
})
it('forwards only typed inputs, streams once per delta and preserves call/result ids', async () => {
  const chunks = []
  transport.mockImplementationOnce(async (cfg, system, events, tools, cap, cb) => {
    expect(cfg).toEqual({ model: 'model-test', apiKey: '' })
    expect(system).toBe('policy')
    expect(cap).toBe(4096)
    expect(cb.sessionId).toBeUndefined()
    expect(events).toEqual([
      { role: 'user', text: '加粗' },
      { role: 'assistant', text: '', toolCalls: [request] },
      { role: 'tool', results: [{ id: 'r1', name: request.name, output: 'approved' }] },
    ])
    expect(tools[0].inputSchema.properties.ops.type).toBe('array')
    expect(tools[0].description).toBe('synthetic Word operation')
    cb.onDelta('正文')
    expect(chunks).toEqual([{ content: '正文' }])
    cb.onDelta('完成')
    cb.onToolCall(request)
  })
  const result = await createProvider({ ...config, apiKey: 'unused', cliPath: 'unused' }).chatStream(
    [
      ...input,
      { role: 'tool', tool_call_id: 'orphan', content: 'discard me' },
      {
        role: 'assistant',
        tool_calls: [
          {
            id: 'r1',
            function: {
              name: request.name,
              arguments: JSON.stringify(request.input),
            },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'r1', content: 'approved' },
    ],
    [tool],
    (c) => chunks.push(c),
    undefined,
    { promptCacheKey: 'shared' },
  )
  expect(result.fullContent).toBe('正文完成')
  expect(result.toolCalls[0].id).not.toBe('r1')
  expect(chunks).toEqual([{ content: '正文' }, { content: '完成' }])
  expect(tool.execute).not.toHaveBeenCalled()
})
it.each([
  { id: 'b', name: 'unlisted' },
  { id: 'b', inputError: 'invalid JSON' },
  { id: 'b', input: [] },
  { id: 'b', truncated: true },
  { id: 'r1' },
])('invalid batch cannot leak early executable calls %j', async (extra) => {
  transport.mockImplementationOnce(async (...args) => {
    args[5].onToolCall(request)
    args[5].onToolCall({ ...request, ...extra })
  })
  const chunk = vi.fn()
  await expect(createProvider(config).chatStream(input, [tool], chunk)).rejects.toThrow(/Codex/)
  expect(chunk).not.toHaveBeenCalled()
})
it('cancels before or during generation, including pending tool calls', async () => {
  const abort = new AbortController()
  transport.mockImplementationOnce(async (...args) => {
    expect(args[5].signal).toBe(abort.signal)
    args[5].onToolCall(request)
    abort.abort()
    args[5].onDelta('late')
  })
  const chunk = vi.fn()
  for (let i = 0; i < 2; i++)
    await expect(
      createProvider(config).chatStream(input, [tool], chunk, abort.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
  expect(transport).toHaveBeenCalledTimes(1)
  expect(chunk).not.toHaveBeenCalled()
})
it.each([true, false])('host approval %j gates dispatch and feeds the outcome back', async (approved) => {
  const toolRegistry = new ToolRegistry()
  toolRegistry.registerTool(tool)
  const onApprovalRequired = vi.fn(async () => approved)
  transport
    .mockImplementationOnce(async (...args) => args[5].onToolCall(request))
    .mockImplementationOnce(async (...args) => args[5].onDelta('结束'))
  const events = []
  for await (const e of query({
    messages: structuredClone(input),
    provider: createProvider(config),
    toolRegistry,
    workspaceRoot: process.cwd(),
    sessionId: 'fixture',
    onApprovalRequired,
    maxTurns: 3,
  }))
    events.push(e)
  expect(onApprovalRequired).toHaveBeenCalledTimes(1)
  expect(tool.execute).toHaveBeenCalledTimes(approved ? 1 : 0)
  expect(transport).toHaveBeenCalledTimes(2)
  const result = transport.mock.calls[1][2].at(-1).results[0]
  expect(result.name).toBe(request.name)
  expect(result.id).toBe(request.id)
  if (approved) expect(result.output.split('\n')[0]).toBe('test receipt')
  else expect(result.output).toMatch(/rejected|denied|declined|cancelled/i)
  expect(events.some((e) => e.type === 'message_delta' && e.delta === '结束')).toBe(true)
})

it('keeps only explicit inline user images, never tries to open an untrusted local path', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  const send = (dataUrl) =>
    createProvider(config).chatStream(
      [
        {
          role: 'user',
          content: '图',
          images: [{ dataUrl, name: 'hidden name' }],
        },
      ],
      [],
      vi.fn(),
    )
  await expect(send('file:///untrusted.png')).rejects.toThrow(/图片/)
  expect(transport).not.toHaveBeenCalled()
  transport.mockImplementationOnce(async (...args) => args[5].onDelta('图'))
  await send('data:image/png;base64,' + png)
  expect(transport.mock.calls[0][2]).toEqual([
    { role: 'user', text: '图', images: [{ base64: png, mime: 'image/png' }] },
  ])
})
it('propagates server failure without executing a partial instruction or falling back', async () => {
  transport.mockImplementationOnce(async (...args) => {
    args[5].onToolCall(request)
    throw new Error('turn failed')
  })
  const chunk = vi.fn()
  await expect(createProvider(config).chatStream(input, [tool], chunk)).rejects.toThrow('turn failed')
  expect(transport).toHaveBeenCalledTimes(1)
  expect(chunk).not.toHaveBeenCalled()
  expect(tool.execute).not.toHaveBeenCalled()
})

it('separates the Word action label without dropping any command or grant fields', async () => {
  const args = { ...request.input, filePath: '@selection.docx', grantId: 'must-be-rejected' }
  transport.mockImplementationOnce(async (...p) => p[5].onToolCall({
    ...request, input: { ...args, toolAction: '调整字号' },
  }))
  const r = await createProvider(config).chatStream(input, [tool], vi.fn())
  expect(r.toolCalls[0].arguments).toEqual(args)
})
