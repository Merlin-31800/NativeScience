// Synthetic IPC and account transport only. No real credentials, filesystem drafts, or model calls.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const { compileFunction } = require('node:vm')
const esbuild = require('esbuild')

const entry = esbuild.buildSync({
  entryPoints: ['src/main/docxWritingModel.ts'],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  supported: { 'dynamic-import': false },
  define: { 'import.meta.dirname': '__dirname' },
  external: ['electron', 'zod', '../packages/ai-provider/codex-app-server'],
}).outputFiles[0].text
const register = compileFunction(entry, ['module', 'require', '__dirname', 'fetch'])
const base = {
  requestId: 'r1', grantId: 'file-owner',
  ref: { workspaceId: 'synthetic', sessionId: 's1', docId: 'd', generation: 1, revision: 2, sideRevision: 0, diskHash: null },
}
const fixture = () => {
  const h = {
    handlers: new Map(), sent: [], claims: [], http: [], account: 'account-binding-A',
    reply: async () => ({ ok: true, content: '<strong>TiO<sub>2</sub></strong>' }),
    validate: async () => ({ ok: true }),
    config: {
      activeProviderId: 'codex', activeModelId: 'toy',
      providers: [{
        id: 'codex', enabled: true, apiFormat: 'codex_app_server', baseURL: '', apiKey: '',
        models: [{ id: 'toy', name: 'toy', enabled: true }],
      }],
    },
  }
  const module = {}
  const electron = { app: { isPackaged: true }, ipcMain: { handle: (k, v) => h.handlers.set(k, v) } }
  const codex = {
    codexAccountBinding: async () => h.account,
    chatCodexAppServer: async (config, system, prompt, signal, options) => {
      assert.equal(options.expectedBinding, h.account)
      h.sent.push({ config, system, prompt, signal, options })
      return h.reply()
    },
  }
  register(module, name => {
    if (name === 'electron') return electron
    if (name === '../packages/ai-provider/codex-app-server') return codex
    assert(['node:crypto','node:path','node:url','zod'].includes(name), name)
    return require(name)
  }, path.resolve('src/main'), (...args) => { h.http.push(args); throw Error('Unexpected HTTP') })
  const wc = Object.assign(new EventEmitter(), {
    id: 1, mainFrame: { url: pathToFileURL(path.resolve('src/renderer/index.html')).href }, isDestroyed: () => false,
  })
  const win = { webContents: wc, isDestroyed: () => false }
  const event = { sender: wc, senderFrame: wc.mainFrame, processId: 1, frameId: 2 }
  h.revoke = module.exports.registerDocxWritingModel(
    () => win, () => ({ workspaceId: 'synthetic', root: 'fixture' }),
    async () => h.config, async id => id === 's1', () => h.validate(),
    (_, request) => { h.claims.push(request); return true },
  )
  h.call = (key, payload) => h.handlers.get('docs:writing:' + key)(event, structuredClone(payload))
  h.input = async (command = 'replace_selection') => {
    const route = await h.call('model', base)
    assert.equal(route.ok, true, JSON.stringify(route))
    assert.match(route.recipient, /^Codex（ChatGPT 登录） · [a-f0-9]{16}$/)
    assert(!JSON.stringify(route).includes(h.account))
    return {
      ...base, model: route.model, recipient: route.recipient,
      command, mode: command === 'ask' ? 'ask' : 'execute',
      instruction: '模拟写作', text: command === 'write_document' ? '' : 'TiO2',
    }
  }
  h.grant = async command => {
    const q = await h.input(command)
    const result = await h.call('authorize', q)
    assert(result.ok && result.sendGrantId)
    return { ...q, sendGrantId: result.sendGrantId }
  }
  return h
}

test('selection and plain question use only authorized text and never replay', async () => {
  for (const command of ['replace_selection','ask']) {
    const h = fixture()
    const q = await h.grant(command)
    assert.equal(h.sent.length, 0)
    const result = await h.call('generate', q)
    assert.deepEqual(result, { requestId: 'r1', ok: true, text: '<strong>TiO<sub>2</sub></strong>' })
    assert.equal((await h.call('generate', q)).code, 'GRANT_DENIED')
    assert.equal(h.sent.length, 1)
    const [send] = h.sent
    assert.deepEqual(send.config, { model: 'toy', apiKey: '' })
    assert.deepEqual(JSON.parse(send.prompt), { instruction: q.instruction, selection: q.text })
    assert.equal(send.options.maxTokens, 4096)
    assert.equal(h.http.length, 0)
  }
})

test('writer only sends the instruction and checks complete HTML', async () => {
  for (const content of ['<p>甲</p><p>乙</p>', '<p>甲</p><p>乙', '<p><img src=x></p>', '<p>abc</p>' + 'x'.repeat(100001)]) {
    const h = fixture()
    h.reply = async () => ({ ok: true, content })
    const q = await h.grant('write_document')
    const result = await h.call('generate', q)
    assert.equal(h.sent[0].options.maxTokens, 8192)
    assert.deepEqual(JSON.parse(h.sent[0].prompt), { instruction: q.instruction })
    if (content.endsWith('乙</p>')) assert.equal(result.text, content)
    else assert.equal(result.code, 'INVALID_RESPONSE')
    assert.equal(h.http.length, 0)
  }
})

test('stale account, model, provider switches and text edits invalidate the grant', async () => {
  for (const change of [
    h => { h.account = 'account-binding-B' },
    h => { h.config.activeModelId = 'new-model' },
    h => { h.config.providers[0].enabled = false },
    h => { h.validate = async () => {
      h.config.providers[0].models.push({ id: 'other', name: 'other', enabled: true })
      h.config.activeModelId = 'other'
      return {ok: true}
    } },
    h => { Object.assign(h.config.providers[0], { apiFormat: 'responses', apiKey: 'x', baseURL: 'https://fixture.invalid' }) },
    (_, q) => { q.text += '台' },
  ]) {
    const h = fixture(), q = await h.grant()
    change(h, q)
    const result = await h.call('generate', q)
    assert.equal(result.ok, false)
    assert.equal(h.sent.length + h.http.length, 0)
  }
})

test('late model response is withheld on account change, cancellation or revoke', async () => {
  for (const action of ['account', 'cancel', 'revoke', 'stale']) {
    const h = fixture(), q = await h.grant()
    const start = Promise.withResolvers(), finish = Promise.withResolvers()
    h.reply = async () => { start.resolve(); return finish.promise }
    const pending = h.call('generate', q)
    await start.promise
    if (action === 'account') h.account = 'someone-else'
    if (action === 'stale') h.validate = async () => ({ ok: false, code: 'STALE_REVISION' })
    if (action === 'cancel') assert.equal((await h.call('cancel', base)).ok, true)
    if (action === 'revoke') h.revoke()
    if (['cancel','revoke'].includes(action)) assert(h.sent[0].signal.aborted)
    finish.resolve({ ok: true, content: 'late data' })
    const result = await pending
    assert.equal(result.ok, false)
    assert(!('text' in result))
  }
})

test('tool claim remains single use and grants no generation', async () => {
  const h = fixture()
  const { model, recipient } = await h.input()
  const q = {
    ...base, model, recipient, command: 'replace_selection', mode: 'execute',
    target: { kind: 'anchor', anchor: {
      selectionId: 'sel', from: 1, to: 4, blockIds: ['0-body'], sliceHash: 'hash',
      storyId: 'body', kind: 'text', direction: 'backward',
    } },
    args: { html: 'changed' }, approvalId: 'a1',
  }
  assert.equal((await h.call('approve-tool', q)).ok, true)
  assert.equal((await h.call('approve-tool', q)).ok, false)
  assert.deepEqual(h.claims, [q])
  assert.equal(h.sent.length + h.http.length, 0)
})

test('login required or an ambiguous route cannot authorize', async () => {
  for (const change of [
    h => { h.account = '' },
    h => { h.config.providers.push(structuredClone(h.config.providers[0])) },
    h => { h.config.providers[0].models[0].enabled = false },
    h => { h.config.providers[0].id = h.config.activeProviderId = 'custom' },
  ]) {
    const h = fixture()
    change(h)
    assert.equal((await h.call('model', base)).code, 'MODEL_UNAVAILABLE')
    assert.equal(h.sent.length + h.http.length, 0)
  }
})

test('malformed output and private errors are not surfaced', async () => {
  const h = fixture()
  h.reply = async () => ({ ok: false, error: 'private details' })
  assert.deepEqual(await h.call('generate', await h.grant()), { requestId: 'r1', ok: false, code: 'MODEL_UNAVAILABLE' })
  const b = fixture()
  b.reply = async () => ({ ok: true, content: '<a>bad</a>' })
  assert.equal((await b.call('generate', await b.grant())).code, 'INVALID_RESPONSE')
})
