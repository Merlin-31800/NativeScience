// node --test tests/dw001-model/selection.cjs
// Only in-memory TS, controlled Electron IPC, virtual clock and synthetic responses.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const ts = require('typescript')

const compiled = new Map()
function modules(host) {
  const loaded = new Map()
  function load(file) {
    if (loaded.has(file)) return loaded.get(file)
    if (!compiled.has(file)) {
      // This synchronous mock runs CommonJS. The separate ESM test below runs
      // the unmodified source with a real module location and no __dirname shim.
      const source = fs.readFileSync(file, 'utf8').replaceAll('import.meta.dirname', '__dirname')
      const code = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
      }).outputText
      compiled.set(file, Function('exports', 'require', '__dirname', 'process', 'fetch', 'navigator',
        'performance', 'setTimeout', 'clearTimeout', 'console', 'window', code))
    }
    const result = {}
    loaded.set(file, result)
    compiled.get(file)(result, name => {
      if (name === 'electron') return host.electron
      if (['node:crypto', 'node:path', 'node:url', 'zod'].includes(name)) return require(name)
      assert.ok(name.startsWith('.'), 'unexpected dependency ' + name)
      return load(path.resolve(path.dirname(file), name + '.ts'))
    }, path.dirname(file), { contextIsolated: true, env: {} }, host.send, host.navigator, host.clock,
    host.start, host.stop, new Proxy({}, { get: () => () => host.logs++ }), host.window)
    return result
  }
  return file => load(path.resolve(file))
}
const base = (requestId = 'request-1') => ({
  requestId, grantId: 'file-grant',
  ref: { workspaceId: 'workspace', sessionId: 'session', docId: 'doc', generation: 1,
    revision: 3, sideRevision: 1, diskHash: 'a'.repeat(64) }
})
const okChat = text => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }] })
const response = data => Response.json(data)
const pause = () => new Promise(resolve => setImmediate(resolve))
function setup(observeClaim) {
  const handlers = new Map(), exposed = {}, frames = new EventEmitter(), timers = new Map()
  const wc = Object.assign(frames, {
    id: 41, mainFrame: { url: pathToFileURL(path.resolve('src/renderer/index.html')).href },
    isDestroyed: () => false
  })
  const win = { webContents: wc, isDestroyed: () => false }
  const event = { sender: wc, senderFrame: wc.mainFrame, processId: 5, frameId: 3 }
  const host = {
    event, wc, win, logs: 0, sent: [], calls: [], verified: [], now: 0,
    scope: { workspaceId: 'workspace', root: 'synthetic-root' },
    navigator: { userActivation: { isActive: true }, onLine: true },
    window: { addEventListener(name, listener) { assert.equal(name, 'click'); host.click = listener } },
    clock: { now: () => host.now },
    start: (fn, duration) => { timers.set(fn, duration); return fn },
    stop: fn => timers.delete(fn),
    timeout: () => { for (const [fn, ms] of timers) { assert.equal(ms, 60000); fn() } },
    config: { activeProviderId: 'fixture', activeModelId: 'toy', providers: [{
      id: 'fixture', enabled: true, apiFormat: 'chat_completions', baseURL: 'https://fixture.invalid/private/v1',
      apiKey: 'mock-credential', models: [{ enabled: true, id: 'toy', name: 'toy' }]
    }] },
    session: async sid => sid === 'session',
    validate: async (id, q) => {
      host.verified.push(structuredClone(q))
      return { ok: id === wc.id && q.grantId === 'file-grant' && q.ref.docId === 'doc' }
    },
    reply: () => response(okChat('answer')),
    send: async (url, init) => {
      host.sent.push({ url, ...init })
      return host.reply()
    },
    electron: {
      app: { isPackaged: true },
      ipcMain: { handle: (key, fn) => { assert.ok(!handlers.has(key)); handlers.set(key, fn) } },
      ipcRenderer: { invoke: (key, q) => {
        host.calls.push(key)
        return handlers.get(key)(event, structuredClone(q))
      } },
      contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value } }
    }
  }
  host.electron.ipcRenderer = Object.assign(new EventEmitter(), host.electron.ipcRenderer)
  const load = modules(host)
  const main = load('src/main/docxWritingModel.ts')
  host.revoke = main.registerDocxWritingModel(() => host.win, () => host.scope, async () => host.config,
    id => host.session(id), (id, q) => host.validate(id, q),
    observeClaim && ((wc, input) => { observeClaim(wc, input); return false }))
  load('src/preload/index.ts')
  host.desktop = exposed.desktop
  host.api = exposed.desktop.docxWriting
  host.provider = host.config.providers[0]
  host.input = async (q = base(), mode = 'ask') => {
    const route = await host.api.model(q)
    assert.equal(route.ok, true, JSON.stringify(route))
    assert.equal(route.requestId, q.requestId)
    assert.equal(route.model, 'toy')
    assert.doesNotMatch(JSON.stringify(route), /private|mock-credential/)
    host.click({ isTrusted: true })
    return { ...q, model: route.model, recipient: route.recipient, mode,
      command: mode === 'ask' ? 'ask' : 'replace_selection', instruction: 'selected task', text: 'only second sentence' }
  }
  host.grant = async (q, mode) => {
    const input = await host.input(q, mode)
    const reply = await host.api.authorize(input)
    assert.ok(reply.ok && reply.sendGrantId, JSON.stringify(reply))
    return { ...input, sendGrantId: reply.sendGrantId }
  }
  return host
}

async function denied(promise, code) {
  const result = await promise
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.deepEqual(Object.keys(result).sort(), ['code', 'ok', 'requestId'])
  if (code) assert.equal(result.code, code)
}

test('AI-02/03/20 preload -> main, one selection, one user message and no history or tools', async () => {
  const h = setup()
  const grant = await h.grant()
  assert.equal(h.sent.length, 0)
  assert.deepEqual(await h.api.generate(grant), { requestId: grant.requestId, ok: true, text: 'answer' })
  assert.deepEqual(h.calls, ['docs:writing:model', 'docs:writing:authorize', 'docs:writing:generate'])
  assert.deepEqual(h.verified, Array(4).fill(base()))
  assert.equal(h.sent.length, 1)
  const sent = h.sent[0]
  assert.equal(sent.url, 'https://fixture.invalid/private/v1/chat/completions')
  assert.equal(sent.redirect, 'error')
  assert.equal(sent.credentials, 'omit')
  const body = JSON.parse(sent.body)
  assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'stream'])
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'user'])
  assert.deepEqual(JSON.parse(body.messages[1].content), { instruction: grant.instruction, selection: grant.text })
  assert.doesNotMatch(sent.body, /session|workspace|file-grant|request-1|mock-credential|private/)
  assert.equal(h.logs, 0)
})

test('AI-02/03/22/23 offline, passive, null session, no anchor, whole document, cross-block, extra keys, dryRun', async () => {
  const h = setup()
  const input = await h.input()
  h.navigator.userActivation.isActive = false
  await denied(h.api.authorize(input), 'GRANT_DENIED')
  h.navigator.userActivation.isActive = true
  h.navigator.onLine = false
  h.click({ isTrusted: true })
  await denied(h.api.authorize(input), 'GRANT_DENIED')
  assert.equal(h.calls.length, 1)
  h.navigator.onLine = true
  await denied(h.api.model({ ...base(), ref: { ...base().ref, sessionId: null } }), 'NO_SESSION')
  for (const change of [{ text: '' }, { text: 'A\nB' }, { text: 'x'.repeat(64001) }, { instruction: '' },
    { command: 'write_document' }, { command: 'replace_blocks' }, { mode: 'dryRun' }, { mode: 'edit' },
    { history: [] }, { tools: [] }, { url: 'https://other.invalid' }, { instruction: 'x'.repeat(8193) },
    { ref: { ...base().ref, generation: -1 } }, { ref: { ...base().ref, foo: 1 } }]) {
    h.click({ isTrusted: true })
    await denied(h.api.authorize({ ...input, ...change }))
  }
  await denied(h.api.generate({ ...input, sendGrantId: 'fake' }), 'GRANT_DENIED')
  assert.equal(h.sent.length, 0)
})

test('AI-20/24/25 wrong identity, recipient or payload cannot substitute or race an existing ticket', async () => {
  const h = setup()
  const input = await h.input()
  await denied(h.api.authorize({ ...input, requestId: 'r2', recipient: 'other' }), 'GRANT_DENIED')
  h.click({ isTrusted: true })
  const pending = h.api.authorize(input)
  h.click({ isTrusted: true })
  const [first, second] = await Promise.all([pending, h.api.authorize(input)])
  assert.equal(first.ok, true)
  assert.equal(second.ok, false)
  const grant = { ...input, sendGrantId: first.sendGrantId }
  for (const change of [{ text: input.text + '!' }, { instruction: 'different' }, { requestId: 'other' },
    { grantId: 'other' }, { sendGrantId: 'other' }, { recipient: 'other' }, { model: 'other' },
    { mode: 'execute', command: 'replace_selection' },
    ...Object.entries({ docId: 'other', generation: 2, sessionId: 'other', revision: 4, sideRevision: 2,
      diskHash: null, workspaceId: 'other' }).map(([key, value]) => ({ ref: { ...input.ref, [key]: value } }))]) {
    await denied(h.api.generate({ ...grant, ...change }))
  }
  await denied(h.api.cancel({ ...base(), grantId: 'other' }))
  assert.equal(h.sent.length, 0)
  const result = await Promise.all([h.api.generate(grant), h.api.generate(grant)])
  assert.deepEqual(result.map(r => r.ok), [true, false])
  await denied(h.api.generate(grant))
  h.click({ isTrusted: true })
  await denied(h.api.authorize(input))
  assert.equal(h.sent.length, 1)
})

test('AI-20 source, main frame, scope, root, session and live FS versions required', async () => {
  for (const [mutate, code] of [
    [h => h.win = null, 'GRANT_DENIED'],
    [h => h.event.senderFrame = { ...h.event.senderFrame }, 'GRANT_DENIED'],
    [h => h.wc.mainFrame.url = 'https://other.invalid', 'GRANT_DENIED'],
    [h => h.event.processId++, 'GRANT_DENIED'],
    [h => h.scope.workspaceId = 'other', 'WRONG_DOCUMENT'],
    [h => h.scope.root = 'changed', 'GRANT_DENIED'],
    [h => h.session = async () => false, 'NO_SESSION'],
    [h => h.now += 120001, 'GRANT_DENIED'],
    [h => h.revoke(), 'GRANT_DENIED'],
    [h => h.wc.emit('did-start-navigation', {}, '', false, true), 'GRANT_DENIED'],
    ...['WRONG_DOCUMENT', 'STALE_REVISION', 'PROTECTED', 'EXTERNAL_MODIFIED'].map(code =>
      [h => h.validate = async () => ({ ok: false, code }), code])
  ]) {
    const h = setup()
    const grant = await h.grant()
    mutate(h)
    await denied(h.api.generate(grant), code)
    assert.equal(h.sent.length, 0)
  }
})

test('AI-20 exact provider only, no redirects, no URL supplied by the caller', async () => {
  for (const change of [
    h => h.config.activeModelId = 'missing',
    h => h.config.activeProviderId = 'missing',
    h => h.config.providers.push(h.provider),
    h => h.provider.models[0].enabled = false,
    h => h.provider.enabled = false,
    h => h.provider.apiKey = '',
    h => h.provider.apiFormat = 'google_interactions',
    ...['http://remote.invalid', 'file:///tmp/file', 'https://user@host.invalid', 'https://host.invalid/?key=mock',
      'https://host.invalid/#fragment'].map(url => h => h.provider.baseURL = url)
  ]) {
    const h = setup()
    change(h)
    await denied(h.api.model(base()), 'MODEL_UNAVAILABLE')
    assert.equal(h.sent.length, 0)
  }
  for (const change of [ { baseURL: 'https://elsewhere.invalid' }, { baseURL: 'https://fixture.invalid/changed' },
    { apiKey: 'different' }, { apiFormat: 'responses' } ]) {
    const h = setup()
    const grant = await h.grant()
    Object.assign(h.provider, change)
    await denied(h.api.generate(grant), 'GRANT_DENIED')
    assert.equal(h.sent.length, 0)
  }
})

test('AI-11/24 stop or revoke during pending authorization, before dispatch and during send', async () => {
  for (const phase of ['authorize', 'generate', 'send']) for (const stop of ['cancel', 'revoke', 'timeout']) {
    const h = setup()
    const q = base()
    const input = phase === 'authorize' ? await h.input() : await h.grant()
    const delayed = Promise.withResolvers()
    if (phase === 'send') h.reply = () => delayed.promise
    else h.validate = () => delayed.promise
    const pending = phase === 'authorize' ? h.api.authorize(input) : h.api.generate(input)
    await pause()
    if (stop === 'cancel') {
      assert.equal((await h.api.cancel(q)).ok, true)
      assert.equal(h.calls.at(-1), 'docs:writing:cancel')
    } else h[stop]()
    await denied(pending, { cancel: 'CANCELED', revoke: 'GRANT_DENIED', timeout: 'TIMEOUT' }[stop])
    if (phase === 'send') assert.equal(h.sent[0].signal.aborted, true)
    delayed.resolve(phase === 'send' ? response(okChat('late')) : { ok: true })
    await pause()
    if (phase !== 'authorize') await denied(h.api.generate(input))
    assert.equal(h.sent.length, phase === 'send' ? 1 : 0)
    h.reply = () => response(okChat('next'))
    const next = await h.api.generate(await h.grant(base('next')))
    assert.equal(next.text, 'next')
  }
})

test('AI-24 late result discarded after scope, file, side state, provider, session or sender changes', async () => {
  for (const mutation of [
    h => h.scope.root = 'other',
    h => h.validate = async () => ({ ok: false, code: 'STALE_REVISION' }),
    h => h.provider.apiKey = 'rotated',
    h => h.session = async () => false,
    h => h.wc.emit('destroyed')
  ]) {
    const h = setup()
    const grant = await h.grant()
    h.reply = () => { mutation(h); return response(okChat('late content')) }
    await denied(h.api.generate(grant))
    assert.equal(h.sent.length, 1)
  }
})

test('AI-16/20 suggest and execute return constrained candidates for each enabled protocol', async () => {
  const text = '<b>only</b> second sentence'
  for (const [format, suffix, fixture] of [
    ['chat_completions', '/chat/completions', okChat(text)],
    ['anthropic_messages', '/messages', { stop_reason: 'end_turn', content: [{ type: 'text', text }] }],
    ['responses', '/responses', { status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text }] }] }],
    ['google_generative_ai', '/models/toy:generateContent', { candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] }]
  ]) {
    const h = setup()
    h.provider.apiFormat = format
    h.reply = () => response(fixture)
    for (const mode of ['suggest', 'execute']) {
      const out = await h.api.generate(await h.grant(base(mode), mode))
      assert.deepEqual(out, { requestId: mode, ok: true, text })
      assert.equal(h.sent.at(-1).url, 'https://fixture.invalid/private/v1' + suffix)
      assert.doesNotMatch(h.sent.at(-1).body, /mock-credential|workspace|grantId|requestId|sessionId|history|tools/)
    }
  }
})

test('AI-20 no invalid HTML, tool, partial, oversized, failed or redirected response leaks or retries', async () => {
  for (const reply of [
    ...['', '<img>', '<b onclick="x">x</b>', '<i>unclosed', '<b></b>', 'x\nnext', '<p>x</p>', 'x'.repeat(100001)]
      .map(text => () => response(okChat(text))),
    () => response({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'partial' } }] }),
    () => response({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'x', tool_calls: [{}] } }] }),
    () => response({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'x', function_call: {} } }] }),
    () => response({ ...okChat('text'), padding: 'x'.repeat(1024 * 1024) }),
    () => new Response('synthetic secret', { status: 429 }),
    () => new Response('bad json'),
    () => Response.redirect('https://other.invalid'),
    () => { throw new Error('synthetic secret') }
  ]) {
    const h = setup()
    h.reply = reply
    const grant = await h.grant(base(), 'suggest')
    const result = await h.api.generate(grant)
    assert.ok(['MODEL_UNAVAILABLE', 'INVALID_RESPONSE'].includes(result.code))
    await denied(result)
    await denied(h.api.generate(grant))
    assert.equal(h.sent.length, 1)
    assert.equal(h.logs, 0)
  }
})

async function writer(h, mode = 'suggest') {
  const input = { ...await h.input(base(), mode), command: 'write_document', text: '' }
  const grant = await h.api.authorize(input)
  assert.ok(grant.ok && grant.sendGrantId, JSON.stringify(grant))
  return { ...input, sendGrantId: grant.sendGrantId }
}

test('R8-33 explicit instruction-only writer, no hidden selection or document payload', async () => {
  const h = setup()
  const ask = { ...await h.input(), command: 'write_document', text: '' }
  await denied(h.api.authorize(ask))
  h.click({ isTrusted: true })
  await denied(h.api.authorize({ ...ask, requestId: 'x2', mode: 'suggest', text: ' ' }))
  h.click({ isTrusted: true })
  await denied(h.api.authorize({ ...ask, requestId: 'x3', mode: 'execute', text: 'body' }))
  h.click({ isTrusted: true })
  await denied(h.api.authorize({ ...ask, requestId: 'x4', mode: 'suggest', replaceDocument: true }))
  assert.equal(h.sent.length, 0)
  const g = setup()
  const input = await writer(g, 'execute')
  await denied(g.api.generate({ ...input, text: 'leaked document' }))
  await denied(g.api.generate({ ...input, mode: 'suggest' }))
  const text = '<p><b>one</b></p><p>two</p>'
  g.reply = () => response(okChat(text))
  assert.deepEqual(await g.api.generate(input), { requestId: input.requestId, ok: true, text })
  assert.equal(g.sent.length, 1)
  const body = JSON.parse(g.sent[0].body)
  assert.deepEqual(JSON.parse(body.messages[1].content), { instruction: input.instruction })
  assert.doesNotMatch(g.sent[0].body, /selection|session|workspace|grantId|requestId|tools|history/i)
})

test('AI-12/13 only complete paragraph prefix on explicit provider length stop', async () => {
  const text = '<p>one</p><p>two</p>'
  const partial = '<p>one</p>\n<p>two</p><p><b>interrupted'
  for (const [format, fixture] of [
    ['chat_completions', { choices: [{ finish_reason: 'length', message: { role: 'assistant', content: partial } }] }],
    ['anthropic_messages', { stop_reason: 'max_tokens', content: [{ type: 'text', text: partial }] }],
    ['responses', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [
      { type: 'message', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: partial }] }] }],
    ['google_generative_ai', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: partial }] } }] }]
  ]) {
    const h = setup()
    h.provider.apiFormat = format
    h.reply = () => response(fixture)
    const grant = await writer(h)
    assert.deepEqual(await h.api.generate(grant), { requestId: grant.requestId, ok: true, text, truncated: true })
  }
})

test('R8-33/AI-12 unsafe fragments, filter stops, malformed endings or cancellation cannot produce a candidate', async () => {
  for (const [finish_reason, content] of [
    ['length', '<p>partial'], ['stop', '<p>one</p><p>partial'], ['content_filter', '<p>one</p>'],
    ['stop', '<p onload="x">one</p>'], ['length', '<p><b>bad</p>'], ['length', '<p>one</p><img>'],
    ['stop', '<p><p>two</p></p>'], ['stop', '<p>one</p>garbage'], ['stop', '<script>bad</script>']
  ]) {
    const h = setup()
    h.reply = () => response({ choices: [{ finish_reason, message: { role: 'assistant', content } }] })
    await denied(h.api.generate(await writer(h)), 'INVALID_RESPONSE')
  }
  const h = setup()
  const delayed = Promise.withResolvers()
  h.reply = () => delayed.promise
  const pending = h.api.generate(await writer(h))
  await pause()
  assert.equal((await h.api.cancel(base())).ok, true)
  delayed.resolve(response(okChat('<p>late</p>')))
  await denied(pending, 'CANCELED')
})

test('CMD-338/340/341 REC-08 controlled FS stubs, direct payload and result forwarding only', async () => {
  const h = setup()
  const calls = []
  const stub = (action, result) => h.electron.ipcMain.handle('docs:writing:' + action, (_, q) => {
    calls.push([action, q])
    return Promise.resolve(result)
  })
  const save = { status: 'incomplete', ok: false, dirtyRemaining: true }
  const recovery = { ok: true, available: true, updatedAt: 123456789 }
  const open = { ok: false, code: 'CANCELED' }
  stub('relocate', save)
  stub('open', open)
  stub('recovery', recovery)
  const move = { ...base(), action: 'move' }
  const rename = { ...base('rename'), action: 'rename', name: 'synthetic.docx' }
  const template = { requestId: 'template', mode: 'template', workspaceId: 'workspace', sessionId: 'session' }
  const check = { ...base('check'), action: 'check' }
  assert.deepEqual(await h.api.relocate(move), save)
  assert.deepEqual(await h.api.relocate(rename), save)
  assert.deepEqual(await h.api.open(template), open)
  assert.deepEqual(await h.api.recovery(check), recovery)
  assert.deepEqual(calls, [['relocate', move], ['relocate', rename], ['open', template], ['recovery', check]])
})

test('AI-20/25 one trusted recent click cannot authorize a second request', async () => {
  const h = setup()
  const input = await h.input()
  h.now += 5001
  await denied(h.api.authorize(input), 'GRANT_DENIED')
  h.click({ isTrusted: false })
  await denied(h.api.authorize(input), 'GRANT_DENIED')
  h.click({ isTrusted: true })
  assert.equal((await h.api.authorize(input)).ok, true)
  await denied(h.api.authorize({ ...input, requestId: 'second' }), 'GRANT_DENIED')
  assert.deepEqual(h.calls, ['docs:writing:model', 'docs:writing:authorize'])
  assert.equal(h.sent.length, 0)
})

test('PRO-02/08 unlock preserves dialog identity, kind and password for FS only, with no exception echo', async () => {
  const h = setup()
  const dialog = base('dialog')
  const synthetic = '  synthetic-only  '
  const kinds = []
  h.electron.ipcMain.handle('docs:writing:unlock', async (_, { kind, password, ...q }) => {
    kinds.push(kind)
    if (q.ref.revision !== dialog.ref.revision) return { ok: false, code: 'STALE_REVISION' }
    assert.deepEqual(q, dialog)
    if (password === '') throw new Error(synthetic)
    return password === synthetic ? { ok: true } : { ok: false, code: 'INVALID_PASSWORD' }
  })
  const unlock = (kind, password, q = dialog) => h.api.unlock({ ...q, kind, password })
  assert.deepEqual(await unlock('modify', synthetic), { ok: true })
  assert.deepEqual(await unlock('restriction', synthetic), { ok: true })
  assert.deepEqual(await unlock('modify', 'wrong'), { ok: false, code: 'INVALID_PASSWORD' })
  const stale = { ...dialog, ref: { ...dialog.ref, revision: dialog.ref.revision - 1 } }
  assert.deepEqual(await unlock('restriction', synthetic, stale), { ok: false, code: 'STALE_REVISION' })
  assert.deepEqual(await unlock('restriction', ''), { ok: false, code: 'IPC_FAILED' })
  assert.deepEqual(kinds, ['modify', 'restriction', 'modify', 'restriction', 'restriction'])
  assert.deepEqual(h.calls, Array(5).fill('docs:writing:unlock'))
  assert.equal(h.logs, 0)
  assert.equal(h.sent.length, 0)
})

test('CMD-336/338/340/341/342/343/344 menu bridge enforces zero arguments for non-path commands and detaches exactly', async () => {
  const h = setup()
  const { ipcMain, ipcRenderer } = h.electron
  const calls = []
  ipcMain.handle('docs:writing:menu', (_, input) => {
    calls.push(input)
    return Promise.resolve({ ok: true })
  })
  const file = { section: 'file', doc: null, dirty: false, canSelectData: false }
  const edit = { section: 'edit', doc: base(), dirty: true, canSelectData: true }
  assert.deepEqual(await h.api.menu(file), { ok: true })
  assert.deepEqual(await h.api.menu(edit), { ok: true })
  const checked = { ...file, doc: base(), readOnlyRecommended: true }
  const unchecked = { ...checked, readOnlyRecommended: false }
  await h.api.menu(checked)
  await h.api.menu(unchecked)
  assert.deepEqual(calls, [file, edit, checked, unchecked])
  const events = []
  const receive = (...args) => events.push(args)
  const off = h.desktop.onMenuCommand(receive)
  const off2 = h.desktop.onMenuCommand(receive)
  const emit = (...args) => ipcRenderer.emit('menu:command', { privateEvent: true }, ...args)
  emit('file-properties')
  assert.deepEqual(events, [['file-properties'], ['file-properties']])
  off()
  off()
  events.length = 0
  const commands = [
    'new', 'open', 'file-close', 'save', 'save-as', 'file-new-from-template', 'file-move', 'file-rename',
    'file-always-read-only', 'file-reduce-size', 'file-properties', 'edit-select-data'
  ]
  for (const command of commands) {
    emit(command)
    emit(command, undefined)
    emit(command, 'C:\\docs\\wrong.docx')
  }
  emit('file-always-read-only', true)
  emit('file-move', '/forged')
  emit('file-move', undefined, true)
  emit('open-path')
  emit('unknown')
  emit({})
  assert.deepEqual(events, commands.map(name => [name]))
  off2()
  assert.equal(ipcRenderer.listenerCount('menu:command'), 0)
})

test('menu open-path requires exactly one absolute local DOCX path and preserves its spelling', () => {
  const h = setup()
  const received = []
  const off = h.desktop.onMenuCommand((...args) => received.push(args))
  const emit = (...args) => h.electron.ipcRenderer.emit('menu:command', {}, 'open-path', ...args)
  const valid = ['C:\\项目\\稿件 1.DOCX', 'd:/docs/文稿.docx', '/tmp/synthetic.docx']
  for (const path of valid) emit(path)
  emit()
  emit(valid[0], undefined)
  emit(valid[0], valid[1])
  for (const path of [
    undefined, null, false, {}, [valid[0]], '', ' ', 'a.docx', './a.docx', 'C:a.docx', '\\a.docx',
    '//server/doc.docx', '\\\\server\\share\\a.docx', 'file:///tmp/a.docx', 'https://example.invalid/a.docx',
    '/.docx', '/tmp/../a.docx', 'C:\\temp\\a.docx:other.docx', '/tmp/a.doc', '/tmp/a.docx.bak',
    '/tmp/a.docx\n', '/tmp/a\u0000.docx', 'D:\\a\tb.docx', '/tmp/\u007f.docx', '/tmp/\u0085.docx'
  ]) emit(path)
  off()
  emit(valid[0])
  assert.deepEqual(received, valid.map(path => ['open-path', path]))
  assert.deepEqual(h.calls, [])
})

test('docs:teardown passes no event or payload and unsubscribes only its own listener', () => {
  const h = setup()
  const { ipcRenderer } = h.electron
  const calls = []
  const receive = (...args) => calls.push(args)
  const off = h.desktop.onTeardown(receive)
  const off2 = h.desktop.onTeardown(receive)
  ipcRenderer.emit('menu:command', {}, 'file-rename')
  ipcRenderer.emit('docs:teardown', {}, 'unexpected')
  assert.deepEqual(calls, [])
  ipcRenderer.emit('docs:teardown', { privateEvent: true })
  off()
  off()
  ipcRenderer.emit('docs:teardown', {})
  off2()
  ipcRenderer.emit('docs:teardown', {})
  assert.deepEqual(calls, [[], [], []])
  assert.equal(ipcRenderer.listenerCount('docs:teardown'), 0)
})

// Synthetic IPC inputs only. The observer always denies the final claim. No
// trusted gesture, successful approval, editor mutation or provider is simulated.
async function imageFixture() {
  const seen = []
  const h = setup((wc, input) => seen.push([wc, input]))
  const route = await h.api.model(base())
  assert.equal(route.ok, true)
  const objectId = 'ab'.repeat(32)
  let serial = 0
  function request(mode = 'ask', index = 0) {
    const n = ++serial
    return {
      ...base('image-' + n), approvalId: 'pending-' + n, runId: 'turn-a',
      model: route.model, recipient: route.recipient, mode,
      target: { kind: 'anchor', anchor: {
        selectionId: 'pick', kind: 'node', storyId: 'body', direction: 'forward',
        from: 0, to: 1, blockIds: [index + '-image-' + objectId], sliceHash: 'c'.repeat(64),
        image: { objectId, widthEmu: 3600000, heightEmu: 1800000 }
      } },
      command: mode === 'ask' ? 'read_blocks' : 'apply_ops',
      args: mode === 'ask'
        ? { startBlockIndex: index, endBlockIndex: index, includeFormatting: true, fields: ['image'] }
        : { ...(mode === 'dryRun' ? { dryRun: true } : {}), ops: [{
          op: 'setImageProperties', target: { scope: 'selection' }, widthCm: 7,
          keepAspect: true, wrap: 'square', align: 'right'
        }] }
    }
  }
  const invoke = q => h.electron.ipcRenderer.invoke('docs:writing:approve-tool', q)
  async function check(q, reachesClaim, label) {
    const start = seen.length
    const result = await invoke(q)
    assert.equal(result.ok, false, label)
    assert.equal(result.requestId, q.requestId, label)
    assert.deepEqual(seen.slice(start), reachesClaim ? [[h.wc.id, q]] : [], label)
    assert.ok(['GRANT_DENIED', 'INVALID_INPUT', 'NO_ANCHOR'].includes(result.code), label)
    assert.equal(h.sent.length, 0)
    assert.equal(h.logs, 0)
  }
  return { h, request, invoke, seen, check }
}

test('WRAP-03 single-image read, preview, execute and fresh read reach only a denying claim', async () => {
  const { h, request, check } = await imageFixture()
  const q = request()
  const calls = h.calls.length
  await denied(h.api.approveTool(q), 'GRANT_DENIED')
  assert.equal(h.calls.length, calls)
  await check(q, true, 'PM zero')
  await check(q, false, 'spent approvalId')
  await check(request('dryRun'), true, 'preview')
  await check(request('execute'), true, 'execute')
  for (const [wrap, align] of [['inline','center'], ['tight','left'], ['through','right'],
    ['topAndBottom','center'], ['behind','left'], ['inFront','left']]) {
    const edit = request('execute')
    Object.assign(edit.args.ops[0], { widthCm: 7.1, wrap, align })
    await check(edit, true, 'allowed image change ' + wrap)
  }
  const read = request()
  read.ref.revision++
  Object.assign(read.target.anchor, { selectionId: 'pick-2', sliceHash: 'd'.repeat(64) })
  Object.assign(read.target.anchor.image, { widthEmu: 2520000, heightEmu: 1260000 })
  await check(read, true, 'new approval and revised geometry')
  const other = request('ask', 12)
  Object.assign(other.target.anchor, { from: 156, to: 157 })
  await check(other, true, 'decimal block index independent of PM offset')
})

test('WRAP-03 rejects malformed identity, other stories, extra fields and non-node image requests', async () => {
  const { request, check } = await imageFixture()
  for (const patch of [
    { kind: 'text' }, { kind: 'cell' }, { kind: 'caret', to: 0 }, { image: undefined },
    { direction: 'backward' }, { storyId: 'header' }, { from: -1, to: 0 }, { to: 2 },
    { sliceHash: 'bad' }, { blockIds: [] }, { media: 'forbidden' },
    ...['00', '-1', '1.1', '9007199254740992', 'different'].map(i => ({ blockIds: [i + '-image-' + 'ab'.repeat(32)] }))
  ]) {
    const q = request()
    Object.assign(q.target.anchor, patch)
    await check(q, false, JSON.stringify(patch))
  }
  for (const patch of [
    { objectId: 'ab' }, { objectId: 'd'.repeat(64) }, { objectId: 'A'.repeat(64) },
    { widthEmu: 0 }, { heightEmu: -1 }, { widthEmu: 0.5 }, { heightEmu: Number.MAX_SAFE_INTEGER + 1 },
    { src: 'forbidden' }
  ]) {
    const q = request()
    Object.assign(q.target.anchor.image, patch)
    await check(q, false, JSON.stringify(patch))
  }
  for (const mode of ['ask', 'execute']) {
    const q = request(mode)
    delete q.target.anchor.image
    await check(q, false, 'missing image')
    q.target.anchor.kind = 'text'
    q.target.anchor.blockIds = ['0-paragraph']
    await check(q, false, 'text must not open image commands')
  }
})

test('WRAP-03 exact read projection and one selection operation only', async () => {
  const { request, check } = await imageFixture()
  for (const patch of [
    { fields: ['image', 'table'] }, { fields: [] }, { fields: undefined }, { includeFormatting: false },
    { startBlockIndex: 1 }, { endBlockIndex: 1 }, { offset: 0 }, { limit: 1 }, { media: true }
  ]) {
    const q = request()
    Object.assign(q.args, patch)
    await check(q, false, JSON.stringify(patch))
  }
  for (const patch of [
    { op: 'insertImage' }, { widthCm: 0 }, { widthCm: 60 }, { keepAspect: false }, { align: 'center' }, { wrap: 'bogus' },
    { heightCm: 3.5 }, { target: { scope: 'selection', index: 0 } }, { target: { scope: 'document' } }
  ]) {
    const q = request('execute')
    Object.assign(q.args.ops[0], patch)
    await check(q, false, JSON.stringify(patch))
  }
  for (const mutate of [
    q => delete q.runId, q => { q.command = 'replace_selection' }, q => { q.mode = 'suggest' },
    q => { q.mode = 'dryRun' }, q => { q.args.dryRun = false }, q => { q.args.dryRun = true },
    q => q.args.ops.push(structuredClone(q.args.ops[0])), q => { q.args.ops = [] },
    q => { q.target.anchor.blockIds.push(q.target.anchor.blockIds[0]) },
    q => { q.target.anchor.image.widthEmu = Number.MAX_SAFE_INTEGER; q.target.anchor.image.heightEmu = 1 },
    q => { q.target.anchor.image.heightEmu = Number.MAX_SAFE_INTEGER; q.target.anchor.image.widthEmu = 1 }
  ]) {
    const q = request('execute')
    mutate(q)
    await check(q, false, String(mutate))
  }
})

test('WRAP-03 normal text and table reads stay separate from image metadata', async () => {
  const { request, check } = await imageFixture()
  for (const kind of ['text', 'cell']) {
    const q = request()
    const a = q.target.anchor
    const block = a.blockIds[0]
    Object.assign(a, { kind, from: kind === 'text' ? 1 : 0, to: 12, blockIds: ['0-' + 'd'.repeat(64)] })
    q.args.fields = kind === 'text' ? ['font'] : ['table', 'borders']
    await check(q, false, kind + ' cannot carry image metadata')
    delete a.image
    a.blockIds = [block]
    await check(q, false, kind + ' cannot reuse an image key')
    a.blockIds = ['0-' + 'd'.repeat(64)]
    await check(q, true, 'ordinary ' + kind)
  }
})

test('WRAP-03 missing claim, stale revision, wrong destination and protected file fail closed', async () => {
  const { h, request, invoke, seen } = await imageFixture()
  const missing = setup()
  await denied(missing.electron.ipcRenderer.invoke('docs:writing:approve-tool', request()), 'GRANT_DENIED')
  await denied(invoke({ ...request(), recipient: 'other' }), 'GRANT_DENIED')
  for (const code of ['STALE_REVISION', 'PROTECTED', 'WRONG_DOCUMENT']) {
    h.validate = async () => ({ ok: false, code })
    await denied(invoke(request('execute')), code)
  }
  assert.deepEqual(seen, [])
  assert.equal(h.sent.length, 0)
})

test('WRAP-03 cancellation, revoke and timeout suppress late file validation and replay', async () => {
  for (const stop of ['cancel', 'revoke', 'timeout']) {
    const { h, request, invoke, seen } = await imageFixture()
    const q = request('execute')
    const delayed = Promise.withResolvers()
    let waiting = false
    h.validate = () => { waiting = true; return delayed.promise }
    const pending = invoke(q)
    await pause()
    assert.equal(waiting, true)
    if (stop === 'cancel') assert.equal((await h.api.cancel(base(q.requestId))).ok, true)
    else h[stop]()
    await denied(pending, { cancel: 'CANCELED', revoke: 'GRANT_DENIED', timeout: 'TIMEOUT' }[stop])
    delayed.resolve({ ok: true })
    await pause()
    await denied(invoke(q), 'GRANT_DENIED')
    assert.deepEqual(seen, [])
    assert.equal(h.sent.length, 0)
  }
})

test('PAIR7 production ESM checks the exact file URL before resolving the loopback model', async () => {
  fs.mkdirSync('.tmp', { recursive: true })
  const dir = fs.mkdtempSync(path.resolve('.tmp/dw001-model-esm-'))
  const entry = path.join(dir, 'main', 'index.mjs')
  const stub = path.join(dir, 'electron.mjs')
  fs.writeFileSync(stub, 'export const app={isPackaged:true}, handlers=new Map(), ipcMain={handle:(k,f)=>handlers.set(k,f)}')
  await require('esbuild').build({
    stdin: { contents: 'export * from "./src/main/docxWritingModel.ts"; export { handlers } from "electron"', resolveDir: process.cwd() },
    outfile: entry, platform: 'node', format: 'esm', bundle: true, external: ['zod'], alias: { electron: stub }
  })
  const { registerDocxWritingModel, handlers } = await import(pathToFileURL(entry).href)
  const h = setup()
  h.provider.baseURL = 'http://127.0.0.1:52988/v1'
  h.provider.apiKey = ''
  const page = pathToFileURL(path.join(dir, 'renderer', 'index.html')).href
  let reads = 0
  registerDocxWritingModel(() => h.win, () => h.scope, async () => { reads++; return h.config },
    h.session, h.validate)
  const lookup = handlers.get('docs:writing:model')
  for (const url of [page + '?other=true', page + '.other', 'https://other.invalid/']) {
    h.wc.mainFrame.url = url
    await denied(lookup(h.event, base()), 'GRANT_DENIED')
  }
  assert.equal(reads, 0)
  h.wc.mainFrame.url = page
  const result = await lookup(h.event, base())
  assert.equal(result.ok, true)
  assert.equal(result.requestId, base().requestId)
  assert.equal(result.model, 'toy')
  assert.ok(result.recipient.startsWith('http://127.0.0.1:52988 '))
  assert.equal(reads, 1)
  assert.deepEqual(h.verified, [base()])
})
