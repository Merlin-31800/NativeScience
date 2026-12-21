// Run from the repository root: node tests/dw001-qa/swarm/writer.cjs
// Browser-level renderer test: model deltas and the panel's keep/discard choice
// are controlled. No IPC, approval flow, physical storage or provider is used.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const sha = data => crypto.createHash('sha256').update(data).digest('hex')

const cases = [
  { id: 'complete', chunks: ['<p>Alpha</p>', '<p><strong>Beta</strong></p>'] },
  { id: 'long', chunks: Array.from({ length: 100 }, (_, i) => '<p>测量结果 ' + i + '，重复三次。</p>') },
  { id: 'insert', existing: true, after: 0, chunks: ['<p>New</p>'] },
  { id: 'overwrite', existing: true, replace: true, chunks: ['<p>Updated</p>'] },
  { id: 'protected', existing: true, chunks: ['<p>Must not land</p>'], refused: true },
  { id: 'out-of-range', existing: true, after: 2, chunks: ['<p>Bad slot</p>'], refused: true },
  { id: 'empty-plan', plan: ' ', chunks: [], refused: true },
  { id: 'failed', existing: true, replace: true, chunks: [], end: 'error' },
  { id: 'discard', existing: true, replace: true, chunks: ['<p>Unfinished</p>'], end: 'error' },
  { id: 'keep', existing: true, after: 0, chunks: ['<p>Adopted</p>'], end: 'max_tokens', keep: true },
  { id: 'stop', existing: true, after: 0, chunks: ['<p>Stopped</p>'], end: 'stop' },
  { id: 'stop-keep', existing: true, after: 0, chunks: ['<p>Kept</p>'], end: 'stop', keep: true },
  { id: 'grid', chunks: ['<p style="display:grid">A</p><p>B</p>'], warn: 'ONE column' },
  { id: 'merged', chunks: ['<table><tr><td colspan="2">A</td></tr><tr><td>B</td><td>C</td></tr></table>'], warn: 'colspan/rowspan' },
  { id: 'narrow', existing: true, after: 1, chunks: ['<table><tr><td>ABCDEFGHIJK</td><td>B</td></tr></table>'], warn: 'leaves about' },
  { id: 'wide', existing: true, after: 0, chunks: ['<table><tr><td>ABCDEFGHIJK</td><td>B</td></tr></table>'] },
  { id: 'cancel-after-reply', existing: true, replace: true, chunks: ['<p>Late reply</p>'], late: true },
  { id: 'discard-shown', existing: true, after: 0, chunks: ['<p>Preview</p>'], end: 'error', live: true },
]

function entry(root) {
  return "export {streamText} from '@genoffice/agent-core/stream-text';" +
    "export {buildDocWriterRequest,extractFragment,DOC_MAX_CHARS} from './" + root + "/ai/doc-writer';" +
    "export {undo,undoDepth} from '@tiptap/pm/history';"
}

async function exercise(fixture) {
  const api = window.app
  const mount = document.body.appendChild(document.createElement('div'))
  const editor = new api.Editor({
    element: mount, extensions: api.editorExtensions,
    content: fixture.existing ? '<p>Left</p><p>Right</p>' : '<p></p>',
  })
  const controller = new AbortController()
  const input = { plan: fixture.plan ?? 'Write a chapter' }
  if (fixture.after !== undefined) input.afterBlockIndex = fixture.after
  if (fixture.replace) input.replaceDocument = true
  const before = editor.state.doc
  const drafts = []
  let calls = 0
  let cancelled = 0
  let externalChanges = 0
  editor.on('transaction', ({ transaction }) => {
    if (!transaction.docChanged) return
    if (transaction.getMeta('aiDraft')) drafts.push(api.undoDepth(editor.state))
    else externalChanges++
  })
  let seen = null
  const transport = {
    stream(request, handlers) {
      calls++
      queueMicrotask(async () => {
        for (const delta of fixture.chunks) handlers.onDelta(delta)
        if (fixture.live) {
          await new Promise(resolve => setTimeout(resolve, 360))
          seen = mount.innerText
        }
        if (fixture.end === 'stop') {
          controller.abort()
          handlers.onDelta('<p>Late</p>')
          handlers.onDone()
        } else if (fixture.end === 'error') {
          handlers.onError('test: interrupted')
        } else {
          handlers.onStopReason(fixture.end ?? 'end_turn')
          handlers.onDone()
          if (fixture.late) controller.abort()
        }
      })
      return { cancel() { cancelled++ } }
    },
  }
  const writer = {
    async write(spec, onProgress, signal) {
      const attempt = () => api.streamText({
        ...api.buildDocWriterRequest(spec, ''), transport, signal,
        maxChars: api.DOC_MAX_CHARS,
        extract: raw => ({ text: api.extractFragment(raw) }), onProgress,
      })
      let outcome = await attempt()
      if (outcome.status === 'empty' && !signal.aborted) outcome = await attempt()
      if (outcome.status === 'complete') return { ok: true, html: outcome.text }
      if (outcome.status === 'empty') return { ok: false, error: outcome.error }
      return fixture.keep
        ? { ok: true, html: outcome.text, truncated: true }
        : { ok: false, error: outcome.reason + '; the user discarded the partial content' }
    },
  }
  const pageSetup = {
    list: () => [0, 1].map(i => ({
      firstBlock: i, lastBlock: i, width: i === 0 ? 11906 : 3000,
      margins: { left: 1000, right: 1000, gutter: 0 },
      columns: { count: 1, spacing: 0 },
    })),
  }
  try {
    const start = performance.now()
    const result = await api.executeTool(
      editor, { name: 'write_document', input }, {}, undefined,
      controller.signal, null, undefined, undefined, writer, pageSetup,
    )
    const elapsed = performance.now() - start
    const snapshot = {
      result, blocks: editor.state.doc.content.content.map(node => node.textContent),
      changed: !editor.state.doc.eq(before), undoDepth: api.undoDepth(editor.state),
      drafts, calls, cancelled, externalChanges, seen,
    }
    if (snapshot.undoDepth > 0) api.undo(editor.state, editor.view.dispatch)
    snapshot.restored = editor.state.doc.eq(before)
    return { snapshot, elapsed }
  } finally {
    editor.destroy()
    mount.remove()
  }
}

function validate(fixture, snapshot) {
  const { id, end, keep, refused } = fixture
  const expected = !refused && (!end || !!keep)
  assert.equal(snapshot.calls, refused ? 0 : id === 'failed' ? 2 : 1, id)
  assert.equal(snapshot.cancelled, end === 'stop' ? 1 : 0, id)
  assert.equal(snapshot.result.mutated, expected, id)
  assert.equal(!!snapshot.result.isError, !expected, id)
  assert.equal(snapshot.changed, expected, id)
  assert.equal(snapshot.undoDepth, Number(expected), id)
  assert.equal(snapshot.restored, true, id)
  assert(snapshot.drafts.every(d => d === 0), id)
  if (!expected) assert.equal(snapshot.externalChanges, 0, id)
  if (fixture.live) assert.match(snapshot.seen, /Preview/)
  if (fixture.warn) assert(snapshot.result.output.includes(fixture.warn), id)
  else assert(!snapshot.result.output.includes('Layout check:'), id)
  if (keep) assert.match(snapshot.result.output, /INCOMPLETE/)
  if (id === 'insert') assert.deepEqual(snapshot.blocks, ['Left', 'New', 'Right'])
  if (id === 'complete') assert.deepEqual(snapshot.blocks, ['Alpha', 'Beta'])
  if (id === 'overwrite') assert.deepEqual(snapshot.blocks, ['Updated'])
  if (id === 'long') assert.equal(snapshot.blocks.length, 100)
  if (id === 'stop-keep') assert.deepEqual(snapshot.blocks, ['Left', 'Kept', 'Right'])
}

async function main() {
  const browser = await chromium.launch({ headless: true, channel: process.env.DW_BROWSER || 'chrome' })
  const report = {
    browser: browser.version(),
    upstream: '0688a85052a5e9143e2f25c38c61b73fb4a9a026',
    inputSha256: sha(JSON.stringify(cases)),
    timing: 'executeTool request to reply in ms, synthetic model deltas, fresh editors. First pass then four alternating passes. Live draft includes a 360 ms wait.',
    hashes: {}, requests: [], errors: [], rows: [],
  }
  fs.mkdirSync('.tmp/writer', { recursive: true })
  try {
    const pages = {}
    for (const name of ['up', 'local']) {
      const page = pages[name] = await browser.newPage({ locale: 'zh-CN', offline: true })
      await page.route('**/*', route => {
        report.requests.push(route.request().url())
        return route.abort()
      })
      await page.route('https://fixture.invalid/', route => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><body></body>',
        headers: { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' },
      }), { times: 1 })
      page.on('pageerror', error => report.errors.push(String(error)))
      await page.goto('https://fixture.invalid/')
      const js = await bundle(name === 'local', entry)
      report.hashes[name] = sha(js)
      await page.addScriptTag({ content: js })
    }
    const checks = []
    for (const fixture of cases) {
      const row = { id: fixture.id, samples: { up: [], local: [] } }
      report.rows.push(row)
      for (let i = 0; i < (fixture.live ? 1 : 5); i++) {
        for (const name of i % 2 ? ['local', 'up'] : ['up', 'local']) {
          await pages[name].bringToFront()
          const { snapshot, elapsed } = await pages[name].evaluate(exercise, fixture)
          row.samples[name].push(elapsed)
          if (i === 0) row[name] = snapshot
          else assert.deepEqual(snapshot, row[name], name + ' non-repeatable ' + fixture.id)
        }
      }
      try {
        validate(fixture, row.up)
        if (fixture.late) {
          // Local cancellation protection deliberately rejects a late full result,
          // even when the transport finished immediately before the stop signal.
          validate({ ...fixture, end: 'cancel-after-reply' }, row.local)
          assert.equal(row.local.result.output, 'CANCELED')
          row.localProtection = 'Canceled after full result, before landing'
        } else {
          validate(fixture, row.local)
          assert.deepEqual(row.local, row.up, fixture.id)
        }
      } catch (error) {
        row.failure = error.message
        checks.push([fixture.id, error.message])
      }
    }
    assert.deepEqual(report.requests, [])
    assert.deepEqual(report.errors, [])
    assert.deepEqual(checks, [])
    const guards = report.rows.filter(r => r.localProtection).length
    console.log(report.rows.length - guards, 'matches;', guards, 'local protection check(s) in', report.browser)
  } finally {
    fs.writeFileSync('.tmp/writer/report.json', JSON.stringify(report, null, 2))
    await browser.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
