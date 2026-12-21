// Chromium React ApprovalCard -> query approval -> StreamingToolExecutor ->
// ToolRegistry -> real DDG parser, synthetic HTTP only. No Electron or network.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const p = require('node:path')
const es = require('esbuild')
const { chromium } = require('playwright')
const [sample] = require('./cases.cjs')
const dir = p.resolve('.tmp/imagedesk')
fs.mkdirSync(dir, { recursive: true })
const root = fs.mkdtempSync(p.join(dir, 'run-'))
const file = p.join(root, 'fixture.docx')
fs.copyFileSync('tests/dw001-qa/layout/inputs/format.docx', file)
const before = fs.readFileSync(file)
const report = {
  scope: 'Real ApprovalCard and query; simulated transport, model and fetch',
  rows: [],
}
const name = 'docx_image_search'
const save = () => fs.writeFileSync(p.join(root, 'report.json'), JSON.stringify(report, null, 2))
const payload = sample.proposal
const hits = []
process.env.SERPER_API_KEY = ''
globalThis.fetch = async (url, init) => {
  hits.push(url)
  const u = new URL(url)
  assert.equal(u.origin, 'https://duckduckgo.com')
  assert.equal(init.redirect, 'error')
  if (u.pathname === '/') return new Response('vqd="123-456"')
  assert.equal(u.pathname, '/i.js')
  return Response.json({ results: sample.images })
}

async function setup(page) {
  const outfile = p.join(root, 'local.cjs')
  await es.build({
    bundle: true,
    platform: 'node',
    packages: 'external',
    tsconfig: 'tsconfig.node.json',
    loader: { '.png': 'dataurl', '.css': 'empty' },
    outfile,
    stdin: {
      resolveDir: process.cwd(),
      contents: [
        "export {query} from './src/agent/core/query'",
        "export {PermissionEngine} from './src/main/agent/permissions/PermissionEngine'",
        "export {ToolRegistry} from './src/main/agent/tools/ToolRegistry'",
        "export {docxImageSearchTool} from './src/main/agent/tools/wordCloudTools'",
      ].join('\n'),
    },
  })
  const ui = await es.build({
    bundle: true,
    write: false,
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import {ApprovalCard} from './src/renderer/src/components/ApprovalCard'
      const root = createRoot(document.body.appendChild(document.createElement('main')))
      window.electronAPI = {setPermissionMode:()=>window.escalated=true}
      window.mount = request => {
        window.responded = []
        root.render(<div data-id={request.id}><ApprovalCard key={request.id} request={request} lang="zh"
          onRespond={(approved,reason,updatedInput)=>window.responded.push({approved,reason,updatedInput})} /></div>)
      }`,
    },
  })
  await page.addScriptTag({ content: ui.outputFiles[0].text })
  return require(outfile)
}

async function drive(page, request, mode) {
  await page.evaluate((x) => window.mount(x), request)
  const input = page.getByTestId('image-search-query')
  await page.waitForFunction(
    (id) => document.querySelector('[data-id]')?.dataset.id === id,
    request.id,
  )
  await input.waitFor()
  const primary = page.getByTestId('approval-confirm')
  const allow = page.getByTestId('approval-option-allow')
  assert.equal(await page.getByTestId('approval-option-full').count(), 0)
  assert.equal(await input.inputValue(), payload.query)
  assert(await primary.isDisabled())
  assert(await allow.isDisabled())
  await page.getByRole('spinbutton').fill('2')
  assert(await primary.isDisabled())
  await page.getByRole('spinbutton').fill('1')
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.responded), [])
  await input.fill('   ')
  assert(await primary.isDisabled())
  await input.fill(' ' + payload.query + ' ')
  assert(await primary.isDisabled())
  await input.fill(sample.args.query)
  await page.getByRole('spinbutton').fill('21')
  assert(await primary.isDisabled())
  await page.getByRole('spinbutton').fill('1')
  assert(await primary.isEnabled())
  assert.deepEqual(hits, [])
  if (mode === 'deny') await page.getByTestId('approval-option-deny').click()
  if (mode === 'escape') await page.keyboard.press('Escape')
  if (mode === 'allow') {
    await page.screenshot({ path: p.join(root, 'approval.png') })
    await primary.click()
  }
  if (mode === 'click') await allow.click()
  const actions = await page.evaluate(() => window.responded)
  assert.equal(actions.length, 1)
  if (actions[0].approved) assert.deepEqual(actions[0].updatedInput, sample.args)
  return actions[0]
}

async function runTurn(page, local, mode, edited) {
  hits.length = 0
  const registry = new local.ToolRegistry()
  registry.registerTool(local.docxImageSearchTool)
  let turns = 0,
    asked = 0,
    receipt,
    approvedAt,
    failure
  const events = []
  const id = 'image-' + mode
  const provider = {
    async chatStream(messages, tools, chunk) {
      if (++turns === 1) {
        const calls = [{ id, name, arguments: { ...payload } }]
        chunk({ completedToolCalls: calls })
        return { fullThinking: '', fullContent: '', toolCalls: calls }
      }
      receipt = messages.find((m) => m.role === 'tool' && m.tool_call_id === id)?.content
      return { fullThinking: '', fullContent: 'done', toolCalls: [] }
    },
  }
  for await (const event of local.query({
    provider,
    workspaceRoot: root,
    sessionId: 'isolated',
    permissionMode: 'ask',
    permissionEngine: new local.PermissionEngine(),
    toolRegistry: registry,
    maxTurns: 2,
    messages: [{ role: 'user', content: sample.prompt }],
    signal: new AbortController().signal,
    onApprovalRequired: async (request) => {
      asked++
      try {
        assert.equal(request.toolName, name)
        assert.equal(request.toolCallId, id)
        assert.deepEqual(request.arguments, payload)
        assert.deepEqual(hits, [])
        const verdict = edited
          ? { approved: true, updatedInput: edited }
          : await drive(page, request, mode)
        approvedAt = performance.now()
        return verdict
      } catch (err) {
        failure = err
        return false
      }
    },
  }))
    events.push(event)
  if (failure) throw failure
  assert.equal(asked, 1)
  const done = events.filter((e) => e.type === 'tool_call_complete')
  assert.equal(done.length, 1)
  const result = done[0].result
  assert.equal(result.toolCallId, id)
  report.rows.push({
    mode,
    result,
    receipt,
    afterApprovalMs: performance.now() - approvedAt,
    hits: [...hits],
  })
  save()
  assert.deepEqual(fs.readFileSync(file), before)
  if (mode === 'allow' || mode === 'click') {
    assert(!result.isError)
    assert.equal(receipt.split('\n\n[Guidance:')[0], result.output)
    const q = encodeURIComponent(sample.args.query)
    assert.deepEqual(hits, [
      'https://duckduckgo.com/?q=' + q,
      'https://duckduckgo.com/i.js?l=us-en&o=json&q=' + q + '&vqd=123-456',
    ])
    await sample.verify({
      before,
      after: fs.readFileSync(file),
      output: result.output,
      side: 'local',
    })
  } else {
    assert.deepEqual(hits, [])
    assert(result.isError)
    assert.match(result.error, edited ? /GRANT_DENIED|must not be empty/ : /cancelled/)
  }
}

async function runUpstream(page) {
  // Pinned GenOffice Docs renderer and ai-search fallback; bridge transport is in process.
  const { rev, imageSearch, requests } = require('./provider.cjs')
  await page.exposeFunction('pinnedSearch', imageSearch)
  await page.addScriptTag({ content: await require('../../paired-tools.cjs').bundle(false) })
  hits.length = 0
  const result = await page.evaluate(async (args) => {
    window.desktop = { imageSearch: window.pinnedSearch }
    const ed = new window.app.Editor({
      extensions: window.app.editorExtensions,
      content: '<p>left</p><p><b>middle</b></p><p>right</p>',
    })
    try {
      const before = ed.getHTML()
      const res = await window.app.executeTool(
        ed,
        { id: 'image-up', name: 'image_search', input: args },
        {},
      )
      return { output: res.output, mutated: res.mutated, sameHtml: before === ed.getHTML() }
    } finally {
      ed.destroy()
    }
  }, sample.args)
  report.upstream = { rev, ...result, hits: [...requests] }
  save()
  assert.equal(result.mutated, false)
  assert(result.sameHtml)
  assert.deepEqual(requests, report.rows.find((r) => r.mode === 'allow').hits)
  await sample.verify({ before, after: fs.readFileSync(file), output: result.output, side: 'up' })
}

async function main() {
  console.log(root)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
    const errors = [],
      requests = []
    page.setDefaultTimeout(4500)
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (r) => {
      requests.push(r.request().url())
      return r.abort()
    })
    await page.route(
      'https://fixture.invalid/',
      (r) => r.fulfill({ body: '<!doctype html><body></body>', contentType: 'text/html' }),
      { times: 1 },
    )
    await page.goto('https://fixture.invalid/')
    const local = await setup(page)
    for (const [mode, patch] of [
      ['max-only', { ...payload, maxResults: 3 }],
      ['reordered', { maxResults: 1, query: payload.query }],
      ['padded', { query: ' ' + payload.query + ' ' }],
      ['nonstring', { query: 123 }],
      ['invalid-limit', { ...sample.args, maxResults: 0 }],
      ['blank', { query: ' ' }],
      ['long', { query: 'X'.repeat(501) }],
      ['extra', { ...sample.args, other: 'x' }],
    ])
      await runTurn(page, local, mode, patch)
    for (const mode of ['allow', 'deny', 'escape', 'click']) await runTurn(page, local, mode)
    await runUpstream(page)
    assert.deepEqual(errors, [])
    assert.deepEqual(requests, [])
    assert(!(await page.evaluate(() => window.escalated)))
    report.browser = browser.version()
    report.passed = true
    save()
    console.log('PASS', report.rows.length, 'including 4 UI scenarios')
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
