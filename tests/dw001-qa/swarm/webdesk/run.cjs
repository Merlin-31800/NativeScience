// Node + offline Chromium. Real query loop, permission checks, registry, React
// ChatPane composer, ApprovalCard and ActionStepRow. Model tool call, host transport and DDG HTTP
// are synthetic. No production Docs registration or full Electron claim.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { chromium } = require('playwright')
const es = require('esbuild')
const [scenario] = require('./cases.cjs')
const { args, html } = require('./fixture.cjs')
const provider = require('./provider.cjs')
const { bundle } = require('../../paired-tools.cjs')
const dir = path.resolve('.tmp/webdesk')
fs.mkdirSync(dir, { recursive: true })
const run = fs.mkdtempSync(path.join(dir, 'run-'))
console.log(run)
const sha = (x) => createHash('sha256').update(x).digest('hex')
const report = {
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  scope:
    'Offline query loop + registry + actual React ChatPane. Synthetic IPC/model/HTTP. Separate generic and isolated Docs registries.',
  traffic: [],
  errors: [],
  rows: [],
}
function build() {
  const outfile = path.join(run, 'tools.mjs')
  es.buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: [
        "export { query } from './src/agent/core/query'",
        "export { ToolRegistry } from './src/main/agent/tools/ToolRegistry'",
        "export { PermissionEngine } from './src/main/agent/permissions/PermissionEngine'",
        "export { webSearchTool } from './src/main/agent/tools/coreTools'",
        "export { docsWebSearchTool } from './src/main/agent/tools/wordWebSearch'",
        "export { buildBlankDocx } from './src/packages/docx-engine'",
      ].join('\n'),
    },
    outfile,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    bundle: true,
    packages: 'external',
    tsconfig: 'tsconfig.node.json',
  })
  report.tools = sha(fs.readFileSync(outfile))
  const ui = es.buildSync({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'jsx',
      contents: `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      import { ChatPane } from './src/renderer/src/workspace/pane-content/ChatPane'
      import { PaneHostContext } from './src/renderer/src/workspace/pane-host-context'
      import { sessionEventBus } from './src/renderer/src/utils/sessionEventBus'
      const root = createRoot(document.getElementById('view'))
      const sessionId = 'synthetic'
      let seq = 0
      window.electronAPI = {
        sendMessage:async (message,workspace,id)=>{
          window.submission = {message,workspace,id}
        },
        respondApproval:async (id,approved,reason,updatedInput,decision,rulePrefix,sid)=>{
          window.response = {id,approved,reason,updatedInput,decision,rulePrefix,sid}
          return true
        },
        getSession:async()=>({id:sessionId,messages:[],title:'Test',status:'idle'}),
        listSessions:async()=>[],
      }
      window.begin=(workspace,key)=>{
        window.submission=null
        window.response=null
        root.render(
          <PaneHostContext.Provider value={{workspace,providers:[],currentModelId:'fixture',currentProviderId:'local',
            permissionMode:'ask',notifyFilesDirty:()=>{},onRequestWordDrawer:()=>{}}}>
            <ChatPane key={key} active target={{kind:'chat',sessionId}}/>
          </PaneHostContext.Provider>)
      }
      window.publish=event=>sessionEventBus.ingestBatch([{sessionId,event,seq:++seq}])
      window.approve = request => window.publish({type:'approval_required',request})
    `,
    },
    alias: { '@shared': path.resolve('src/shared'), '@renderer': path.resolve('src/renderer/src') },
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    logLevel: 'silent',
    external: ['happy-dom', 'fs/promises', 'path'],
    bundle: true,
    platform: 'browser',
    write: false,
    banner: { js: 'const noProviderIcons=()=>({});' },
    define: { 'import.meta.glob': 'noProviderIcons', 'process.env.NODE_ENV': '"production"' },
  }).outputFiles[0].text
  report.ui = sha(ui)
  return { ui, outfile }
}

async function main() {
  let current
  const originalFetch = globalThis.fetch
  const { ui, outfile } = build()
  const { query, PermissionEngine, ToolRegistry, webSearchTool, docsWebSearchTool, buildBlankDocx } =
    await import(pathToFileURL(outfile))
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    report.chromium = browser.version()
    const page = await browser.newPage({ offline: true })
    page.setDefaultTimeout(3500)
    page.on('pageerror', (e) => report.errors.push(String(e)))
    await page.route('**/*', (route) => {
      report.traffic.push(route.request().url())
      return route.abort()
    })
    await page.route(
      'https://fixture.invalid/',
      (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><meta charset="utf-8"><div id="view"></div>',
        }),
      { times: 1 },
    )
    await page.goto('https://fixture.invalid/')
    await page.addScriptTag({ content: ui })
    assert.equal(await page.evaluate(() => typeof window.begin), 'function')
    assert.deepEqual(report.errors, [])
    const zip = await require('jszip').loadAsync(await buildBlankDocx())
    const mainXml = 'word/document.xml'
    const xml = await zip.file(mainXml).async('string')
    const marked = xml.replace(
      /<w:body\b[^>]*>/,
      'const before = Buffer.from(await buildBlankDocx())<w:p><w:r><w:t>private-neighbor</w:t></w:r></w:p>',
    )
    assert.notEqual(xml, marked)
    zip.file(mainXml, marked)
    const before = await zip.generateAsync({ type: 'nodebuffer' })
    const file = path.join(run, 'synthetic.docx')
    fs.writeFileSync(file, before)
    report.before = sha(before)
    const pinned = await bundle(false)
    await page.addScriptTag({ content: pinned })
    await page.exposeFunction('webSearch', provider.webSearch)
    const up = await page.evaluate(async (input) => {
      const { Editor, editorExtensions, executeTool } = window.app
      const editor = new Editor({ extensions: editorExtensions, content: '<p>private-neighbor</p>' })
      const doc = editor.state.doc
      window.desktop = { webSearch: window.webSearch }
      const result = await executeTool(editor, { name: 'web_search', input }, {})
      if (editor.state.doc !== doc || editor.can().undo() || result.mutated || result.isError)
        throw Error('upstream unexpected edit or failure')
      editor.destroy()
      return result.output
    }, args)
    assert.equal(provider.requests.length, 1)
    report.up = { output: up, requests: provider.requests, renderer: sha(pinned) }
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://html.duckduckgo.com/html/')
      assert.equal(options.method, 'POST')
      const fields = [...new URLSearchParams(options.body).entries()]
      current.requests.push({ url, fields, redirect: options.redirect })
      return new Response(html)
    }
    for (const mode of [
      'canonical',
      'generic',
      'selection',
      'deny',
      'unchanged',
      'edited',
      'canonicalEdited',
    ]) {
      const id = 'lookup_' + mode
      const registry = new ToolRegistry()
      registry.registerTool(
        ['canonical', 'generic', 'selection'].includes(mode) ? webSearchTool : docsWebSearchTool,
      )
      current = { mode, requests: [], approvals: [] }
      report.rows.push(current)
      const editing = ['edited', 'canonicalEdited'].includes(mode)
      const proposal = editing ? { query: 'unapproved', maxResults: 2 } : args
      let turns = 0
      const start = performance.now()
      await page.evaluate(({ run, id }) => window.begin(run, id), { run, id })
      const input = page.locator('.ns-composer textarea')
      await input.fill(scenario.prompt)
      await input.press('Enter')
      await page.waitForFunction(() => window.submission)
      const { message, id: sessionId } = await page.evaluate(() => window.submission)
      assert.equal(sessionId, 'synthetic')
      assert.equal(message, scenario.prompt)
      await page.evaluate(
        ({ message, id }) => window.publish({ type: 'start_turn', prompt: message, turnId: id }),
        { message, id },
      )
      const events = query({
        workspaceRoot: run,
        sessionId: 'synthetic',
        toolRegistry: registry,
        permissionMode: 'ask',
        permissionEngine: new PermissionEngine(),
        maxTurns: 3,
        writingPath: mode === 'selection' ? file : undefined,
        messages: [{ role: 'user', content: message }],
        provider: {
          async chatStream(messages, tools) {
            if (!turns++) {
              current.advertised = tools.map((t) => t.name)
              return {
                fullContent: '',
                fullThinking: '',
                toolCalls: [
                  {
                    id,
                    name: ['canonical', 'canonicalEdited'].includes(mode) ? 'WebSearch' : 'web_search',
                    arguments: proposal,
                  },
                ],
              }
            }
            current.responseToModel = JSON.stringify(messages.filter((m) => m.role === 'tool'))
            return { fullContent: 'done', fullThinking: '', toolCalls: [] }
          },
        },
        onApprovalRequired: async (request) => {
          current.approvals.push(request.toolCallId)
          assert.equal(request.toolCallId, id)
          await page.evaluate((r) => window.approve(r), request)
          const card = page.getByTestId('agent-permission-card')
          await card.waitFor()
          assert.deepEqual(JSON.parse(await card.locator('pre').innerText()), proposal)
          assert.equal(current.requests.length, 0)
          if (editing) {
            await page.getByRole('button', { name: /Edit parameters|编辑参数/ }).click()
            const editor = page.locator('textarea')
            await editor.fill('{')
            await page.getByTestId('approval-option-allow').click()
            assert.equal(await page.evaluate(() => window.response), null)
            assert.equal(current.requests.length, 0)
            await editor.fill(JSON.stringify(args))
          }
          await page.screenshot({ path: path.join(run, mode + '-approval.png') })
          await page
            .getByTestId(mode === 'deny' ? 'approval-option-deny' : 'approval-option-allow')
            .click()
          await page.waitForFunction(() => !!window.response)
          current.decision = await page.evaluate(() => window.response)
          assert.equal(current.decision.id, request.id)
          assert.equal(current.decision.sid, sessionId)
          return current.decision
        },
      })
      for await (const event of events) {
        if (['tool_call_start', 'tool_call_complete'].includes(event.type))
          await page.evaluate((e) => window.publish(e), event)
        if (event.type === 'tool_call_start') current.toolCall = event.toolCall
        if (event.type === 'tool_call_complete') {
          assert(!current.result)
          current.result = event.result
        }
      }
      assert.deepEqual(report.errors, [])
      assert.equal(current.result.toolCallId, id)
      assert(!JSON.stringify(current).includes('private-neighbor'))
      if (mode === 'selection') assert.deepEqual(current.approvals, [])
      else if (mode !== 'canonical') assert.deepEqual(current.approvals, [id])
      else if (!current.approvals.length)
        current.gap = 'Generic canonical name ran without approval in ask mode'
      assert.deepEqual(fs.readFileSync(file), before)
      const ok = mode === 'canonical' || mode === 'generic' || editing
      assert.equal(!!current.result.isError, !ok)
      assert.deepEqual(
        current.requests.map((r) => r.fields),
        ok ? [[['q', args.query]]] : [],
      )
      if (editing) {
        assert.deepEqual(current.decision.updatedInput, args)
        assert.equal(current.requests[0].redirect, 'error')
        await scenario.verify({
          before,
          after: fs.readFileSync(file),
          output: current.result.output,
          side: 'local',
        })
        assert.equal(
          current.result.output,
          up + '\n[Note: user modified the tool input during approval]',
        )
      }
      if (mode === 'generic' || mode === 'canonical') {
        assert.match(current.result.output, /fixture\.invalid\/2/)
        assert.doesNotMatch(current.result.output, /fixture\.invalid\/3/)
      }
      if (mode === 'selection') {
        assert.equal(current.result.error, 'GRANT_DENIED')
        assert.equal(current.toolCall, undefined)
        assert.deepEqual(current.advertised, [])
        continue
      }
      if (mode === 'deny') {
        assert.equal(current.decision.approved, false)
        assert.match(current.result.error, /cancelled by user/i)
      }
      if (mode === 'unchanged') {
        assert.equal(current.decision.approved, true)
        assert.equal(current.decision.updatedInput, undefined)
        assert.equal(current.result.error, 'GRANT_DENIED')
      }
      assert.equal(current.toolCall.id, id)
      await page.locator('.ns-step > div').first().click()
      const receipt = current.result.isError ? current.result.error : current.result.output
      await page.waitForFunction((s) => document.body.textContent.includes(s), receipt)
      if (!current.result.isError) {
        const sent = JSON.parse(current.responseToModel)
        assert.equal(sent.length, 1)
        assert.equal(sent[0].tool_call_id, id)
        assert(sent[0].content.startsWith(receipt))
      }
      current.visibleMs = performance.now() - start
      await page.screenshot({ path: path.join(run, mode + '-receipt.png') })
      console.log(mode, current.approvals.length, current.requests.length, current.visibleMs)
    }
    assert.deepEqual(report.traffic, [])
    assert.deepEqual(report.errors, [])
    report.probesPassed = true
    report.productionDocsParity = false
    report.gaps = [
      'Generic output differs from upstream',
      'The dedicated Docs adapter is not registered in production',
      ...report.rows.map((row) => row.gap).filter(Boolean),
    ]
  } finally {
    globalThis.fetch = originalFetch
    await browser.close()
  }
}
main()
  .catch((error) => {
    console.error(error.errors?.slice(0, 3) || error, report.errors)
    process.exitCode = 1
  })
  .finally(() => {
    fs.writeFileSync(path.join(run, 'report.json'), JSON.stringify(report, null, 2))
  })
