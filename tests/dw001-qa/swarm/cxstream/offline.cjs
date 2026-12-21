const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  waitForTurn,
  parseCodexAppServerTurn,
  codexThreadStartParams,
  codexAppServerLaunchArgs,
} = require('./load.cjs')

function run(start = async () => ({ turn: { id: 'T' } })) {
  const abort = new AbortController(),
    deltas = [],
    calls = [],
    interrupts = []
  let listener
  const client = {
    onNotification(cb) {
      listener = cb
      return () => {
        listener = null
      }
    },
    async request(method, params) {
      interrupts.push({ method, params })
    },
  }
  const cb = {
    signal: abort.signal,
    onDelta: (d) => deltas.push(d),
    onToolCall: (c) => calls.push(c),
  }
  const result = waitForTurn(client, 'thread', start, abort.signal, cb)
  const emit = (method, params = {}) =>
    listener?.({ method, params: { threadId: 'thread', ...params } })
  const delta = (d, turnId = 'T') =>
    emit('item/agentMessage/delta', { delta: d, itemId: 'a', turnId })
  const finish = (text, status = 'completed') =>
    emit('turn/completed', { turn: { id: 'T', status, items: [{ type: 'agentMessage', text }] } })
  return { result, emit, delta, finish, abort, deltas, calls, interrupts, closed: () => !listener }
}

test('decodes escaped strings, split Unicode and no inputJson', async () => {
  const r = run()
  const text = '模拟"文\\稿\n\t🥼'
  const raw = JSON.stringify({
    text,
    toolCalls: [{ id: 'a', name: 'count', inputJson: '{"key":"privateArg"}' }],
  }).replace('🥼', '\\ud83e\\udd7c')
  for (const ch of raw) r.delta(ch)
  assert.equal(r.deltas.join(''), text)
  assert(r.deltas.length > 3)
  assert(!r.deltas.some((d) => /[\ud800-\udbff]$/.test(d)))
  assert.deepEqual(r.calls, [])
  r.finish(raw)
  assert.equal(await r.result, raw)
  assert(r.closed())
  assert.deepEqual(parseCodexAppServerTurn(raw, [{ name: 'count' }]).toolCalls, [
    { id: 'a', name: 'count', input: { key: 'privateArg' } },
  ])
})

test('ignores non-text fields, other threads and stale notifications', async () => {
  const r = run()
  r.emit('turn/started', { turn: { id: 'T' } })
  r.emit('item/agentMessage/delta', { threadId: 'other', delta: '{"text":"oops' })
  r.delta('{"text":"oops', 'stale')
  r.emit('turn/completed', { turn: { id: 'stale', status: 'failed' } })
  r.emit('error', { willRetry: true })
  const raw = '{"toolCalls":[],"text":"ok"}'
  r.delta(raw)
  r.finish(raw)
  assert.equal(await r.result, raw)
  assert.deepEqual(r.deltas, [])
})

test('abort before turn/start returns still interrupts once', async () => {
  let resolve
  const r = run(
    () =>
      new Promise((done) => {
        resolve = done
      }),
  )
  await Promise.resolve()
  r.abort.abort()
  resolve({ turn: { id: 'T' } })
  await assert.rejects(r.result, { name: 'AbortError' })
  assert.deepEqual(r.interrupts, [
    { method: 'turn/interrupt', params: { threadId: 'thread', turnId: 'T' } },
  ])
  assert(r.closed())
})

test('early cancellation, transport loss and interrupted response cannot dispatch', async () => {
  for (const name of ['transport/closed', 'interrupted', 'failed', 'abort']) {
    const r = run()
    r.delta('{"text":"partial","toolCalls":[')
    if (name === 'transport/closed') r.emit(name)
    else if (name === 'abort') r.abort.abort()
    else r.finish('', name)
    await assert.rejects(r.result)
    assert.deepEqual(r.calls, [])
    assert(r.closed())
  }
})

test('invalid calls fail before dispatch and without payload logging', () => {
  const catalog = [{ name: 'count' }]
  for (const inputJson of ['', '[]', 'null', 'false', '{invalid privateArg}']) {
    const raw = JSON.stringify({ text: '', toolCalls: [{ id: 'a', name: 'count', inputJson }] })
    assert.throws(
      () => parseCodexAppServerTurn(raw, catalog),
      (e) => !e.message.includes('privateArg'),
    )
  }
  const valid = { id: 'a', name: 'count', inputJson: '{}' }
  assert.throws(
    () => parseCodexAppServerTurn(JSON.stringify({ text: '', toolCalls: [valid, valid] }), catalog),
    /Duplicate/,
  )
  assert.throws(
    () => parseCodexAppServerTurn(JSON.stringify({ text: '', toolCalls: [valid] }), []),
    /unknown tool/,
  )
})

test('native tool event interrupts, mismatched completed text is rejected', async () => {
  for (const type of [
    'commandExecution',
    'fileChange',
    'mcpToolCall',
    'dynamicToolCall',
    'imageView',
    'webSearch',
    'collabAgentToolCall',
  ]) {
    const r = run()
    r.emit('item/started', { turnId: 'T', item: { type } })
    await assert.rejects(r.result, /native tool/)
    assert.equal(r.interrupts.length, 1)
  }
  const r = run()
  r.delta('{"text":"before')
  r.finish('{"text":"after","toolCalls":[]}')
  await assert.rejects(r.result, /Invalid Codex response/)
})

test('stdio server disables host tools and requires a confined thread', () => {
  const args = codexAppServerLaunchArgs()
  assert.deepEqual(args.slice(0, 3), ['app-server', '--listen', 'stdio://'])
  for (const key of [
    'shell_tool',
    'unified_exec',
    'apps',
    'plugins',
    'hooks',
    'memories',
    'view_image',
    'image_generation',
  ]) {
    assert.equal(args[args.indexOf(key) - 1], '--disable')
  }
  const params = codexThreadStartParams({ model: 'test' }, 'C:/synthetic', {
    sample: { enabled: false },
  })
  assert.equal(params.ephemeral, true)
  assert.deepEqual(params.environments, [])
  assert.equal(params.config.mcp_servers.sample.enabled, false)
  assert.equal(params.permissions, params.config.default_permissions)
  assert.equal(params.sandbox, undefined)
  assert.equal(params.approvalPolicy, 'never')
})
