// Run from root: node tests/dw001-qa/swarm/searchflow/run.cjs
// Offline only. Real query/executor, registry and provider parsers, fixed model calls,
// scripted approval decisions and synthetic HTTP bodies. No live provider or UI.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const base = path.resolve('.tmp/searchflow')
fs.mkdirSync(base, { recursive: true })
const dir = fs.mkdtempSync(path.join(base, 'run-'))
const sha = (b) => createHash('sha256').update(b).digest('hex')
const name = 'docx_image_search'
const report = {
  level: 'offline scripted model and approval, real local registry, simulated HTTP, no network',
  upstream: rev,
  calls: [],
  backendPairs: [],
}
const fixture = { query: '蓝鲸 & snow+ice', maxResults: 3 }
const proposal = { query: 'UNAPPROVED', maxResults: 3 }
const duck = [
  null,
  { image: 'https://cdn.shutterstock.co.uk/stock.jpg' },
  { image: 'https://corbis.com/a.png' },
  { image: 'https://example.org/tiny.png', width: 199 },
  {
    image: 'https://myshutterstock.example/whale.jpg',
    width: 300,
    height: 200,
    title: 'Whale',
    url: 'https://www.example.org/whale',
  },
  { image: 'https://example.org/shutterstock-review.jpg' },
  ...Array.from({ length: 25 }, (_, i) => ({ image: 'https://example.org/' + i + '.jpg' })),
]
const keyed = [
  { imageUrl: 'https://example.org/tiny.jpg', imageHeight: 199 },
  { original: 'https://example.org/snow.png', title: 'Snow', imageWidth: 480, imageHeight: 320 },
]
report.inputHash = sha(JSON.stringify({ fixture, proposal, duck, keyed }))

async function load() {
  // Read the actual pinned ai-search sources directly from the local object store.
  // Only inactive GSK, web search and re-exported modules are excluded.
  const upstream = path.join(dir, 'upstream.cjs')
  const local = path.join(dir, 'local.cjs')
  const common = { platform: 'node', format: 'cjs', bundle: true }
  await esbuild.build({
    ...common,
    outfile: upstream,
    stdin: { contents: "export {imageSearch} from './index'" },
    plugins: [
      {
        name: 'pinned-ai-search',
        setup(build) {
          build.onResolve({ filter: /^\.\// }, (a) => ({ path: a.path.slice(2), namespace: 'git' }))
          build.onLoad({ filter: /.*/, namespace: 'git' }, (a) => {
            if (['index', 'shared'].includes(a.path))
              return {
                loader: 'ts',
                contents: execFileSync(
                  'git',
                  [
                    '-C',
                    '.tmp/dw001-upstream-0688a850/objects.git',
                    'show',
                    rev + ':packages/ai-search/src/' + a.path + '.ts',
                  ],
                  { encoding: 'utf8' },
                ),
              }
            return {
              contents:
                'function disabled(){throw Error("disabled provider")}\n' +
                'export {disabled as hasGskAuth, disabled as gskImageSearch, disabled as gskWebSearch, disabled as parallelMcpSearch}',
            }
          })
        },
      },
    ],
  })
  await esbuild.build({
    ...common,
    outfile: local,
    packages: 'external',
    tsconfig: 'tsconfig.node.json',
    loader: { '.png': 'dataurl', '.css': 'empty' },
    stdin: {
      resolveDir: process.cwd(),
      contents: `
      export {query} from './src/agent/core/query'
      export {PermissionEngine} from './src/main/agent/permissions/PermissionEngine'
      export {ToolRegistry} from './src/main/agent/tools/ToolRegistry'
      export {docxImageSearchTool, imageSearch} from './src/main/agent/tools/wordCloudTools'
    `,
    },
  })
  report.hashes = [upstream, local, 'src/main/agent/tools/wordCloudTools.ts'].map((f) =>
    sha(fs.readFileSync(f)),
  )
  return [require(upstream), require(local)]
}

let requests, scenario, controller
function reset(mode) {
  requests = []
  scenario = mode
  controller = new AbortController()
  process.env.SERPER_API_KEY = ['keyed', 'fallback', 'abort-keyed'].includes(mode) ? 'offline' : ''
}
async function offlineFetch(url, init) {
  const u = new URL(url)
  requests.push({ url, body: init.body, redirect: init.redirect })
  if (u.host === 'google.serper.dev' && u.pathname === '/images') {
    if (scenario === 'abort-keyed') controller.abort()
    if (scenario === 'fallback' || scenario === 'abort-keyed') return new Response('', { status: 503 })
    return Response.json({ images: keyed })
  }
  if (u.host === 'duckduckgo.com' && u.pathname === '/') {
    if (scenario === 'abort-token') controller.abort()
    if (scenario === 'error') return new Response('', { status: 503 })
    return new Response('vqd="123-456"')
  }
  if (u.host === 'duckduckgo.com' && u.pathname === '/i.js') {
    if (scenario === 'malformed') return Response.json({ results: null })
    return Response.json({ results: scenario === 'empty' ? [] : duck })
  }
  throw Error('Unexpected offline request')
}

async function runTurn(local, mode, args = proposal) {
  reset(mode)
  const registry = new local.ToolRegistry()
  registry.registerTool(local.docxImageSearchTool)
  const id = 'call-' + mode
  let modelTurns = 0,
    approvals = 0,
    receipt
  const provider = {
    async chatStream(messages, tools, chunk) {
      if (++modelTurns === 1) {
        assert.equal(
          tools.some((t) => t.name === name),
          mode !== 'selection',
        )
        const calls = [{ id, name, arguments: args }]
        chunk({ completedToolCalls: calls })
        return { fullThinking: '', fullContent: '', toolCalls: calls }
      }
      receipt = messages.find((m) => m.role === 'tool' && m.tool_call_id === id)
      return { fullThinking: '', fullContent: 'done', toolCalls: [] }
    },
  }
  const events = []
  const start = performance.now()
  for await (const event of local.query({
    provider,
    workspaceRoot: dir,
    sessionId: mode === 'no-session' ? '' : 'sample-session',
    permissionEngine: new local.PermissionEngine(),
    permissionMode: mode === 'duck' ? 'ask' : 'bypass',
    writingPath: mode === 'selection' ? path.join(dir, 'synthetic.docx') : undefined,
    messages: [{ role: 'user', content: 'Synthetic image lookup' }],
    signal: controller.signal,
    maxTurns: 2,
    toolRegistry: registry,
    onApprovalRequired:
      mode === 'no-handler'
        ? undefined
        : async (request) => {
            approvals++
            assert.equal(request.toolName, name)
            assert.equal(request.toolCallId, id)
            assert.deepEqual(request.arguments, args)
            assert.deepEqual(requests, [])
            if (mode === 'cancel') return false
            if (mode === 'unedited') return true
            if (mode === 'abort-at-approval') controller.abort()
            return {
              approved: true,
              updatedInput: mode === 'blank-edit' ? { query: '  ' } : { ...fixture },
            }
          },
  }))
    events.push(event)
  const elapsed = performance.now() - start
  const completed = events.filter((e) => e.type === 'tool_call_complete')
  assert.equal(completed.length, 1, JSON.stringify(events))
  const result = completed[0].result
  assert.equal(result.toolCallId, id)
  assert.equal(events.filter((e) => e.type === 'approval_required').length, approvals)
  const row = { mode, args, approvals, result, requests, elapsed, modelReceipt: receipt?.content }
  report.calls.push(row)
  if (!controller.signal.aborted) {
    assert.ok(receipt, JSON.stringify(events))
    if (!result.isError) assert.equal(result.output, receipt.content.split('\n\n[Guidance:')[0])
  }
  assert.ok(!JSON.stringify(requests).includes('UNAPPROVED'))
  assert.ok(requests.every((r) => r.redirect === 'error'))
  return row
}

async function verifyRegistry(local) {
  reset('direct')
  const registry = new local.ToolRegistry()
  registry.registerTool(local.docxImageSearchTool)
  for (const patch of [
    {},
    { userModified: 'true' },
    { userModified: true, sessionId: ' ' },
    { userModified: true, signal: AbortSignal.abort() },
  ]) {
    const result = await registry.executeTool(name, fixture, {
      workspaceRoot: dir,
      sessionId: 'sample',
      toolCallId: 'direct',
      ...patch,
    })
    assert.equal(result.isError, true)
    assert.match(result.error, /GRANT_DENIED|aborted before invocation/i)
    assert.deepEqual(requests, [])
  }
  for (const [mode, args, expected, approvals] of [
    ['cancel', proposal, /cancelled/, 1],
    ['unedited', proposal, /GRANT_DENIED/, 1],
    ['blank-edit', proposal, /must not be empty/, 1],
    ['no-handler', proposal, /no approval handler/, 0],
    ['no-session', proposal, /GRANT_DENIED/, 0],
    ['selection', proposal, /GRANT_DENIED/, 0],
    ['empty-query', { query: ' ' }, /must not be empty/, 0],
    ['cache', { ...proposal, command: 'ignored' }, /unexpected/, 0],
    ['abort-at-approval', proposal, /cancelled|GRANT_DENIED|aborted before invocation/i, 1],
  ]) {
    const row = await runTurn(local, mode, args)
    assert.equal(row.approvals, approvals)
    assert.equal(row.result.isError, true)
    assert.match(row.result.error, expected)
    assert.deepEqual(row.requests, [])
  }
  for (const mode of ['abort-token', 'abort-keyed', 'error', 'malformed']) {
    const row = await runTurn(local, mode)
    assert.equal(row.result.isError, true)
    assert.equal(row.requests.length, mode === 'malformed' ? 2 : 1)
    if (!mode.startsWith('abort')) assert.match(row.result.error, /service error/)
  }
  for (const mode of ['duck', 'keyed', 'fallback', 'empty']) {
    const row = await runTurn(local, mode)
    assert.equal(row.approvals, 1)
    assert.equal(row.result.isError, false, JSON.stringify(row))
    const expected =
      mode === 'empty'
        ? '(no images)'
        : mode === 'keyed'
          ? '1. Snow [480x320]\n   https://example.org/snow.png'
          : '1. Whale [300x200]\n   https://myshutterstock.example/whale.jpg\n2. (untitled) [?x?]\n   https://example.org/shutterstock-review.jpg'
    assert.equal(row.result.output, expected + '\n[Note: user modified the tool input during approval]')
    const q = encodeURIComponent(fixture.query)
    const urls =
      mode === 'keyed'
        ? []
        : [
            'https://duckduckgo.com/?q=' + q,
            'https://duckduckgo.com/i.js?l=us-en&o=json&q=' + q + '&vqd=123-456',
          ]
    if (['keyed', 'fallback'].includes(mode)) {
      urls.unshift('https://google.serper.dev/images')
      assert.deepEqual(JSON.parse(row.requests[0].body), { q: fixture.query, num: 3, gl: 'us', hl: 'en' })
    }
    assert.deepEqual(
      row.requests.map((r) => r.url),
      urls,
    )
  }
}
async function paired(up, local) {
  for (const [mode, max, query] of [
    ['duck', 3],
    ['duck', -3],
    ['duck', 100, 'x'.repeat(600)],
    ['duck', 2.5],
    ['keyed', 3],
    ['fallback', 3],
    ['empty', 3],
    ['error', 3],
  ]) {
    const input = [query ?? fixture.query, max]
    const row = { mode, input, upstreamMs: [], localMs: [] }
    for (let i = 0; i < 12; i++) {
      const outcomes = []
      for (const orig of i % 2 ? [true, false] : [false, true]) {
        reset(mode)
        const options = {
          useGsk: false,
          serperKey: process.env.SERPER_API_KEY,
          serplyKey: '',
          searchapiKey: '',
          tavilyKey: '',
          parallelKey: '',
          exaKey: '',
          firecrawlKey: '',
          keenableKey: '',
        }
        const start = performance.now()
        const result = orig
          ? await up.imageSearch(...input, options)
          : await local.imageSearch(...input, controller.signal)
        const ms = performance.now() - start
        row[orig ? 'upstreamMs' : 'localMs'].push(ms)
        outcomes.push({ result, requests: requests.map(({ url, body }) => ({ url, body })) })
      }
      assert.deepEqual(outcomes[0], outcomes[1])
      row.output = outcomes[0].result
      assert.equal(
        row.output.method,
        mode === 'keyed' ? 'serper' : mode === 'error' ? 'error' : 'duckduckgo',
      )
    }
    report.backendPairs.push(row)
  }
}
async function main() {
  globalThis.fetch = offlineFetch
  reset('init')
  const [up, local] = await load()
  await verifyRegistry(local)
  await paired(up, local)
  const med = (arr) =>
    arr
      .slice(1)
      .sort((a, b) => a - b)[5]
      .toFixed(3)
  console.table(
    report.backendPairs.map((row) => ({
      mode: row.mode,
      max: row.input[1],
      upstreamMedianMs: med(row.upstreamMs),
      localMedianMs: med(row.localMs),
    })),
  )
  console.log('Offline registry scenarios:', report.calls.length, dir)
  fs.writeFileSync(path.join(dir, 'offline.json'), JSON.stringify(report, null, 2))
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
