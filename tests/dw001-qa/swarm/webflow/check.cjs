// node tests/dw001-qa/swarm/webflow/check.cjs
// Pinned DDG fallback versus an isolated interactive Docs WebSearch registry.
// No live service. Only raw HTTP bodies, model calls and HITL decisions are supplied.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { execFileSync } = require('node:child_process')
const es = require('esbuild')
const ts = require('typescript')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const root = process.cwd()
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const sha = value => createHash('sha256').update(value).digest('hex')
const dir = path.resolve('.tmp/webflow')
fs.mkdirSync(dir, { recursive: true })
const run = fs.mkdtempSync(path.join(dir, 'run-'))
const query = '  合成 A+B & C  '
const pairs = [
  ['two', { query, maxResults: 2 }],
  ['default', { query }],
  ['none', { query }],
  ['error', { query }],
  ['invalid', { query: '   ' }],
]
const hit = n => '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ffixture.invalid%2F' + n +
  '">A &amp; B <b>' + n + '</b></a>'
const html = {
  two: hit(1) + '<a class="result__a" href="/l/?uddg=%xy">Bad</a>' + hit(2) + hit(3),
  default: Array.from({ length: 8 }, (_, i) => hit(i + 1)).join(''),
  none: '<div class="no-results">No results</div>',
  error: '',
  challenge: '<h1>Challenge</h1>',
  invalidLink: '<a class="result__a" href="/l/?uddg=javascript%3Aalert">Bad</a>' + hit(1),
}
const report = { rev, node: process.version, fixtures: sha(JSON.stringify({ html, pairs })), run, rows: [] }

// Extract original function bodies, avoiding unrelated provider initialization.
function fallback() {
  const source = execFileSync('git', ['-C', '.tmp/dw001-upstream-0688a850/objects.git', 'show',
    rev + ':packages/ai-search/src/index.ts'], { encoding: 'utf8' })
  report.upSearchSource = sha(source)
  const file = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
  const required = ['normalizeSearchArgs', 'duckWebSearch', 'fetchWithTimeout', 'stripTags',
    'decodeDuckUrl', 'FALLBACK_TIMEOUT_MS', 'BROWSER_HEADERS']
  const parts = file.statements.filter(s => required.includes(s.name?.text || s.declarationList?.declarations[0]?.name?.text))
  assert.equal(parts.length, required.length)
  return es.transformSync(parts.map(s => s.getText(file)).join('\n'), { loader: 'ts', target: 'es2022' }).code
}

async function upstream() {
  const renderer = await bundle(false)
  report.upRenderer = sha(renderer)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ offline: true })
    const traffic = []
    await page.route('**/*', r => { traffic.push(r.request().url()); return r.abort() })
    await page.route('https://fixture.invalid/', r => r.fulfill({ contentType: 'text/html', body: '<html></html>',
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } }), { times: 1 })
    await page.goto('https://fixture.invalid/')
    await page.addScriptTag({ content: renderer })
    await page.addScriptTag({ content: fallback() })
    const rows = await page.evaluate(async ({ html, pairs }) => {
      const { Editor, editorExtensions, executeTool } = window.app
      const editor = new Editor({ extensions: editorExtensions, content: '<p>private-neighbor</p>' })
      const before = editor.state.doc
      const rows = []
      try {
        for (const [name, input] of pairs) {
          const queries = []
          window.fetch = async url => {
            queries.push(new URL(url).searchParams.get('q'))
            return new Response(html[name], { status: name === 'error' ? 503 : 200 })
          }
          window.desktop = { webSearch: async (q, n) => {
            const args = normalizeSearchArgs(q, n, 6)
            try {
              return { method: 'duckduckgo', results: await duckWebSearch(args.query, args.max) }
            } catch (err) {
              return { method: 'error', results: [], error: String(err) }
            }
          } }
          const t = performance.now()
          const res = await executeTool(editor, { name: 'web_search', input }, {})
          rows.push({ name, res, ms: performance.now() - t, queries })
          if (editor.state.doc !== before || editor.can().undo() || res.mutated) throw Error('unexpected edit')
        }
      } finally { editor.destroy() }
      return rows
    }, { html, pairs })
    assert.deepEqual(traffic, [])
    return rows
  } finally { await browser.close() }
}

async function local() {
  const outfile = path.join(run, 'local.mjs')
  const built = es.buildSync({ stdin: { contents: [
    "export { query as runQuery } from './src/agent/core/query'",
    "export { ToolRegistry } from './src/main/agent/tools/ToolRegistry'",
    "export { PermissionEngine } from './src/main/agent/permissions/PermissionEngine'",
    "export { docsWebSearchTool } from './src/main/agent/tools/wordWebSearch'",
    "export { webSearchTool } from './src/main/agent/tools/coreTools'",
  ].join('\n'), resolveDir: root }, outfile, bundle: true, platform: 'node', target: 'node20',
    packages: 'external', format: 'esm', tsconfig: 'tsconfig.node.json', metafile: true })
  report.local = sha(fs.readFileSync(outfile))
  report.inputs = Object.fromEntries(Object.keys(built.metafile.inputs).filter(f => f.startsWith('src/'))
    .map(f => [f, sha(fs.readFileSync(f))]))
  const { runQuery, ToolRegistry, PermissionEngine, docsWebSearchTool, webSearchTool } =
    await import(pathToFileURL(outfile))
  const registry = new ToolRegistry()
  registry.registerTool(webSearchTool)
  assert.equal(registry.getTool('web_search').parameters.parse({ query }).maxResults, 8)
  registry.registerTool(docsWebSearchTool)
  assert.equal(registry.getAllTools().length, 1)
  const selection = path.join(run, 'selection.docx')
  const sentinel = Buffer.from('private-neighbor')
  fs.writeFileSync(selection, sentinel)
  let current
  const transport = async (url, options) => {
    const p = new URLSearchParams(options.body)
    current.requests.push({ url, args: [...p.entries()], method: options.method, redirect: options.redirect })
    const response = new Response(html[current.body] || '', { status: current.body === 'error' ? 503 : 200 })
    if (current.abort) current.abort.abort()
    return response
  }
  global.fetch = transport
  async function invoke(body, args, mode = 'edit', name = 'WebSearch') {
    const id = 'call_' + report.rows.length
    current = { body, mode, name, id, requests: [], approvals: [] }
    const results = []
    let turn = 0
    const provider = { async chatStream(_m, tools) {
      if (!turn++) {
        current.advertised = tools.map(t => t.name)
        return { fullContent: '', fullThinking: '', toolCalls: [{ id, name, arguments: args }] }
      }
      return { fullContent: 'done', fullThinking: '', toolCalls: [] }
    } }
    const started = performance.now()
    const stream = runQuery({
      messages: [{ role: 'user', content: 'Search for approved keywords only.' }],
      workspaceRoot: run, sessionId: 'synthetic', toolRegistry: registry, provider,
      writingPath: mode === 'selection' ? selection : undefined,
      permissionEngine: new PermissionEngine(), permissionMode: mode === 'bypass' ? 'bypass' : 'ask',
      onApprovalRequired: mode === 'absent' ? undefined : async request => {
        current.approvals.push(request.toolCallId)
        if (mode === 'deny') return false
        if (mode === 'bare') return true
        return { approved: true, updatedInput: mode === 'replace' ? { query: 'edited', maxResults: 1 } : { ...args } }
      },
      maxTurns: 3,
    })
    for await (const event of stream) if (event.type === 'tool_call_complete') results.push(event.result)
    current.ms = performance.now() - started
    assert.equal(results.length, 1)
    current.result = results[0]
    assert.equal(current.result.toolCallId, id)
    assert.deepEqual(fs.readFileSync(selection), sentinel)
    report.rows.push(current)
    return current
  }
  const note = '\n[Note: user modified the tool input during approval]'
  const assertSent = (r, q) => assert.deepEqual(r.requests, [{ url: 'https://html.duckduckgo.com/html/',
    method: 'POST', redirect: 'error', args: [['q', q]] }])
  for (const [i, [body, args]] of pairs.entries()) {
    const up = report.upstream[i]
    const row = await invoke(body, args, 'edit', i === 0 ? 'web_search' : 'WebSearch')
    assert.equal(row.result.isError, !!up.res.isError)
    assert.deepEqual(row.advertised, ['WebSearch'])
    if (body === 'invalid') {
      assert.deepEqual(row.requests, [])
      assert.deepEqual(up.queries, [])
    } else {
      assertSent(row, query.trim())
      assert.deepEqual(up.queries, [query.trim()])
      assert.deepEqual(row.approvals, [row.id])
      if (body === 'error') {
        assert.match(row.result.error, /service error/)
        assert.match(up.res.output, /service error/)
      } else assert.equal(row.result.output, up.res.output + note)
    }
  }
  assert.match(report.rows[0].result.output, /2\. A & B 2/)
  assert.doesNotMatch(report.rows[0].result.output, /A & B 3/)
  assert.match(report.rows[1].result.output, /6\. A & B 6/)
  assert.doesNotMatch(report.rows[1].result.output, /A & B 7/)
  assert.equal(report.rows[2].result.output, '(no results)' + note)
  const args = pairs[0][1]
  for (const mode of ['deny', 'bare', 'absent', 'bypass', 'selection']) {
    for (const name of ['WebSearch', 'web_search', 'search_web']) {
      const r = await invoke('two', args, mode, name)
      assert.equal(r.result.isError, true)
      assert.deepEqual(r.requests, [])
      if (mode === 'selection') {
        assert.deepEqual(r.advertised, [])
        assert.deepEqual(r.approvals, [])
        assert.equal(r.result.error, 'GRANT_DENIED')
      }
    }
  }
  for (const extra of [{ command: 'stale' }, { grantId: 'forged' }, { maxResults: 16 }]) {
    const row = await invoke('two', { ...args, ...extra })
    assert.equal(row.result.isError, true)
    assert.deepEqual(row.requests, [])
  }
  const changed = await invoke('two', args, 'replace')
  assertSent(changed, 'edited')
  assert.equal(changed.result.output, '1. A & B 1\n   https://fixture.invalid/1\n   ' + note)
  const unsafe = await invoke('invalidLink', args)
  assert.equal(unsafe.result.output, changed.result.output)
  assert.match((await invoke('challenge', args)).result.error, /service error/)
  // Measure the pinned fallback and the Docs adapter in the same Node process.
  // Browser/chained agent timings above are diagnostic and not comparable.
  const duckWebSearch = new Function(fallback() + '\nreturn duckWebSearch')()
  const ctx = { workspaceRoot: run, sessionId: 'synthetic', toolCallId: 'bench', userModified: true }
  const input = { query: query.trim(), maxResults: 2 }
  global.fetch = async () => new Response(html.two)
  const actions = {
    up: async () => (await duckWebSearch(input.query, input.maxResults))
      .map((it, i) => (i + 1) + '. ' + it.title + '\n   ' + it.url + '\n   ' + it.snippet).join('\n'),
    docs: async () => docsWebSearchTool.execute(input, ctx),
  }
  const timings = report.warmOfflineMs = { batch: 12, up: [], docs: [] }
  for (let i = -2; i < 12; i++) {
    for (const key of i % 2 === 0 ? ['up', 'docs'] : ['docs', 'up']) {
      const t = performance.now()
      for (let j = 0; j < timings.batch; j++)
        assert.equal(await actions[key](), report.upstream[0].res.output)
      if (i >= 0) timings[key].push((performance.now() - t) / timings.batch)
    }
  }
  for (const key of ['up', 'docs']) {
    const sorted = [...timings[key]].sort((a, b) => a - b)
    console.log(key, 'warm offline ms median', (sorted[5] + sorted[6]) / 2)
  }
  global.fetch = transport
  for (const timing of ['before', 'after']) {
    const abort = new AbortController()
    current = { body: 'two', requests: [], abort }
    if (timing === 'before') abort.abort()
    const result = await registry.executeTool('web_search', args, {
      workspaceRoot: run, sessionId: 'synthetic', toolCallId: timing, userModified: true, signal: abort.signal,
    })
    assert.equal(result.isError, true)
    assert.match(result.error, /abort/i)
    assert.equal(current.requests.length, timing === 'before' ? 0 : 1)
    report.rows.push({ timing, result, requests: current.requests })
  }
}
async function main() {
  report.upstream = await upstream()
  await local()
  console.log('PASS', report.rows.length, run)
}
const original = global.fetch
main().catch(e => { console.error(e); process.exitCode = 1 }).finally(() => {
  global.fetch = original
  fs.writeFileSync(path.join(run, 'report.json'), JSON.stringify(report, null, 2))
})
