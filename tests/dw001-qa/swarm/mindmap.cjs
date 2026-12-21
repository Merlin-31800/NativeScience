// Run from the repository root with the pinned, separately verified DW-001 fixture.
// Pairs real renderer tool execution and React cards in one offline Chromium.
// Dock-only scenario uses synthetic doc/session and a local model-transport test double.
// Does not test Electron permissions, real chat service, persistence or insertion.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const hash = (x) => crypto.createHash('sha256').update(x).digest('hex')
const out = '.tmp/mindmap'
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const doc = '<p>Left</p><p>Target</p><p>Right</p>'
const inputs = [
  {
    focus: '结构',
    root: {
      label: '计划',
      children: [
        { label: '目标', block: 1, children: [{ label: '周期', block: 2 }] },
        { label: '预算', block: 0 },
      ],
    },
  },
  {
    root: {
      label: 'A'.repeat(61),
      children: [
        { label: 'Out', block: 3 },
        { label: 'Unsafe <tag>', block: -1 },
      ],
    },
  },
  {
    root: {
      label: 'Root',
      children: Array.from({ length: 125 }, (_, i) => ({ label: String(i) })),
    },
  },
  {
    root: Array.from({ length: 9 }).reduce(
      (node, _, i) => ({ label: String(i), children: [node] }),
      { label: 'leaf' },
    ),
  },
  { root: { label: ' ', children: [{ label: 'x' }] } },
  { root: { label: 'Only' } },
]
function extra(r, local) {
  return (
    "import * as React from 'react';window.React=React;export {createRoot} from 'react-dom/client';" +
    "export {MindMapCard} from './" +
    r +
    "/ai/MindMapCard';" +
    "export {layoutMindMap,countMindMapNodes} from '@genoffice/agent-core/mind-map';" +
    (local
      ? "export {DocsQueueDock} from './" +
        r +
        "/components/DocsQueueDock';" +
        "export {bindDocumentWriting,captureDocumentSelection} from './" +
        r +
        "/components/DocumentWriting';" +
        "export {generateWriting} from './" +
        r +
        "/ai/writing';"
      : '')
  )
}
async function runCases({ inputs, doc }) {
  const ed = (window.ed = new app.Editor({ extensions: app.editorExtensions, content: doc }))
  const before = ed.state.doc
  const schema = app.AGENT_TOOLS.filter((t) => t.name === 'generate_mindmap')
  const run = (input, i) =>
    app.executeTool(
      ed,
      { id: 'mm-' + i, name: 'generate_mindmap', input },
      { bullet: null, ordered: null },
    )
  const outcomes = []
  for (const [i, input] of inputs.entries()) {
    const result = await run(input, i)
    const tree = result.display?.tree
    outcomes.push({
      result,
      nodes: tree ? app.countMindMapNodes(tree) : 0,
      layout: tree ? app.layoutMindMap(tree, new Set(), { orientation: 'left-right' }) : null,
    })
  }
  // Batch timer to avoid per-call quantization. No layout / model / render in these timings.
  const batches = []
  for (let j = 0; j < 12; j++) {
    const t = performance.now()
    for (let i = 0; i < 10000; i++) {
      const result = run(inputs[0], i)
      if (result.display?.tree?.label !== '计划') throw Error('missing synchronous result')
    }
    if (j >= 2) batches.push(((performance.now() - t) * 1000) / 10000)
  }
  const events = (window.events = [])
  window.root = app.createRoot(document.getElementById('root'))
  const start = performance.now()
  root.render(
    React.createElement(app.MindMapCard, {
      tree: outcomes[0].result.display.tree,
      onAsk: (l) => events.push(['ask', l]),
      onJumpBlock: (n) => events.push(['jump', n]),
    }),
  )
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const rafMs = performance.now() - start
  window.unchanged = () => ed.state.doc === before && !ed.can().undo()
  return { schema, outcomes, batches, rafMs, unchanged: unchanged() }
}
async function interactions(page) {
  const view = page.locator('.ai-mindmap-viewport')
  const toggle = page.locator('.ai-mindmap-node.root .ai-mindmap-toggle')
  const nodes = page.locator('.ai-mindmap-node')
  const svg = view.locator('svg')
  const dims = () => svg.evaluate((el) => [el.getAttribute('width'), el.getAttribute('height')])
  // Measure React updates in the page's clock. A mutation is not a painted frame.
  const measureUpdate = async (count) => {
    await page.evaluate((count) => {
      const root = document.querySelector('.ai-mindmap-node.root .ai-mindmap-toggle')
      window.updateTiming = new Promise((resolve) => {
        root.addEventListener(
          'keydown',
          () => {
            const start = performance.now()
            const observer = new MutationObserver(() => {
              if (document.querySelectorAll('.ai-mindmap-node').length !== count) return
              observer.disconnect()
              const domMs = performance.now() - start
              requestAnimationFrame(() =>
                requestAnimationFrame(() =>
                  resolve({ domMs, twoRafMs: performance.now() - start }),
                ),
              )
            })
            observer.observe(document.querySelector('.ai-mindmap-viewport'), {
              subtree: true,
              childList: true,
            })
          },
          { once: true },
        )
      })
    }, count)
    await toggle.press(count === 1 ? 'Enter' : 'Space')
    await page.waitForFunction(
      (n) => document.querySelectorAll('.ai-mindmap-node').length === n,
      count,
    )
    return page.evaluate(() => window.updateTiming)
  }
  const original = await dims()
  assert.equal(await nodes.count(), 4)
  const timings = []
  for (let i = 0; i < 5; i++) {
    timings.push({ collapse: await measureUpdate(1), expand: await measureUpdate(4) })
  }
  await page.locator('.ai-mindmap-node.root').press('Enter')
  await page
    .locator('.ai-mindmap-node')
    .filter({ hasText: '目标' })
    .locator('.ai-mindmap-badge')
    .press('Enter')
  await page.locator('.ai-mindmap-layout-btn').click()
  const rotated = await dims()
  assert.notDeepEqual(original, rotated)
  const zoom = () => page.locator('.ai-mindmap-canvas').evaluate((el) => el.style.transform)
  const before = await zoom()
  await view.dispatchEvent('wheel', { deltaY: -100, ctrlKey: true })
  assert.notEqual(await zoom(), before)
  await page.locator('.ai-mindmap-btn').nth(1).click()
  assert.match(await zoom(), /scale\(1\)/)
  const exports = []
  for (const index of [2, 3]) {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('.ai-mindmap-btn').nth(index).click(),
    ])
    const data = fs.readFileSync(await download.path())
    if (index === 2) assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    else assert.match(data.toString('utf8'), /计划/)
    exports.push({ file: download.suggestedFilename(), bytes: data.length, hash: hash(data) })
  }
  const events = await page.evaluate(() => window.events)
  assert.deepEqual(events, [
    ['ask', '计划'],
    ['jump', 1],
  ])
  assert.equal(await page.evaluate(() => unchanged()), true)
  return { timings, events, original, rotated, exports }
}
async function dockCase(page) {
  await page.evaluate((input) => {
    const requests = (window.requests = [])
    const model = (window.model = { response: JSON.stringify(input) })
    const ctx = (window.ctx = {
      ref: {
        docId: 'D1',
        generation: 1,
        workspaceId: 'W',
        sessionId: 's',
        revision: 0,
        sideRevision: 0,
        diskHash: null,
      },
      grantId: 'G',
      model: 'Test',
      recipient: 'Local',
      dirty: false,
      loading: false,
      locked: false,
      readOnly: false,
      trackChanges: false,
      generate: app.generateWriting,
    })
    // Isolate the renderer. The model boundary is a fixture, not a test of host authorization.
    const valid = (i) =>
      i.grantId === ctx.grantId &&
      i.ref.docId === ctx.ref.docId &&
      i.ref.revision === ctx.ref.revision
    let payload
    window.desktop = {
      docxWriting: {
        activate: async (i) => ({ ok: valid(i) }),
        authorize: async (i) => {
          if (!valid(i) || i.command !== 'ask' || i.mode !== 'ask' || i.text !== 'Target')
            throw Error('scope')
          payload = JSON.stringify(i)
          requests.push(i)
          return { requestId: i.requestId, ok: true, sendGrantId: 'fixture' }
        },
        generate: async ({ sendGrantId, ...i }) => {
          if (sendGrantId !== 'fixture' || JSON.stringify(i) !== payload) throw Error('mismatch')
          payload = undefined
          return { requestId: i.requestId, ok: true, text: model.response }
        },
        cancel: async () => {},
      },
    }
    app.bindDocumentWriting(ed, () => ctx)
    document.body.prepend(ed.view.dom)
    ed.commands.setTextSelection({ from: 7, to: 13 })
    ed.view.focus()
    const frozen = app.captureDocumentSelection(ed)
    if (!frozen || frozen.text !== 'Target') throw Error('selection')
    const noop = () => {}
    root.render(
      React.createElement(app.DocsQueueDock, {
        editor: ed,
        open: true,
        onOpen: noop,
        items: [],
        onEditInstruction: noop,
        onRemove: noop,
        onDiscardAll: noop,
        onFocus: noop,
        locked: false,
        tracking: false,
        setTracking: noop,
        count: 0,
        applyAll: noop,
        preset: {
          text: '提炼主题',
          nonce: 1,
          quote: 'Target',
          selectionId: frozen.anchor.selectionId,
        },
      }),
    )
  }, inputs[0])
  const mode = page.locator('.ai-composer select')
  const send = page.locator('.dw-writing-start')
  await mode.selectOption('mindmap')
  await send.click()
  const preview = await page.locator('dialog.dw-writing-confirm').innerText()
  assert.match(preview, /Target/)
  assert.match(preview, /JSON/)
  assert.doesNotMatch(preview, /Left|Right/)
  await page.locator('.ai-ask-cancel').click()
  assert.equal(await page.evaluate(() => window.requests.length), 0)
  await send.click()
  await page.locator('.ai-ask-confirm').click()
  await page.locator('.ai-dock .ai-mindmap').waitFor()
  assert.equal(await page.locator('.ai-mindmap-node').count(), 4)
  assert.equal(await page.locator('.ai-mindmap-badge').count(), 1)
  await page.locator('.ai-mindmap-badge').press('Enter')
  assert.deepEqual(
    await page.evaluate(() => [ed.state.selection.from, ed.state.selection.to]),
    [7, 13],
  )
  await page.locator('.ai-mindmap-node.root').press('Enter')
  assert.match(await page.locator('.ai-composer textarea').inputValue(), /计划/)
  assert.equal(await mode.inputValue(), 'ask')
  assert.equal(await page.evaluate(() => window.requests.length), 1)
  await mode.selectOption('mindmap')
  await page.evaluate(() => {
    model.response = '{"root":{"label":"No branches"}}'
  })
  await send.click()
  await page.locator('.ai-ask-confirm').click()
  await page.getByText(/未收到有效的思维导图/).waitFor()
  await page.locator('.ai-composer textarea').fill('')
  assert.equal(await page.locator('.ai-mindmap').count(), 0)
  await send.click()
  await page.evaluate(() => {
    ctx.grantId = 'revoked'
  })
  await page.locator('.ai-ask-confirm').click()
  await page.getByText(/选区或授权已变化/).waitFor()
  assert.equal(await page.evaluate(() => window.requests.length), 2)
  assert.equal(await page.evaluate(() => unchanged()), true)
  return { modelBoundary: 'fixture', cancelled: true, card: true, invalid: true, stale: true }
}
async function main() {
  fs.mkdirSync(out, { recursive: true })
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const report = {
    rev,
    browser: browser.version(),
    inputHash: hash(JSON.stringify({ doc, inputs })),
    cases: {},
  }
  try {
    for (const local of [false, true]) {
      const name = local ? 'local' : 'upstream'
      const code = await bundle(local, (r) => extra(r, local))
      const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
      page.setDefaultTimeout(6000)
      const errors = [],
        network = []
      page.on('pageerror', (e) => {
        errors.push(e.message)
        console.error(e.message)
      })
      await page.route('**/*', (r) => {
        network.push(r.request().url())
        return r.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (r) =>
          r.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>',
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      const loaded = await page.addScriptTag({ content: code })
      const loadedHash = hash(await loaded.textContent())
      assert.equal(loadedHash, hash(code))
      const css = local
        ? fs.readFileSync('src/renderer/src/components/word/ai/mind-map.css', 'utf8')
        : fs
            .readFileSync(
              '.tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer/styles.css',
              'utf8',
            )
            .split('/* ---- interactive mind map card')[1]
            .split('*/')
            .slice(1)
            .join('*/')
            .split('/* Row holding the typing indicator')[0]
      await page.addStyleTag({ content: css })
      const result = await page.evaluate(runCases, { inputs, doc })
      assert.equal(result.schema.length, 1)
      assert.equal(result.unchanged, true)
      assert.deepEqual(
        result.outcomes.map((o) => o.nodes),
        [4, 3, 120, 6, 0, 0],
      )
      assert.deepEqual(
        result.outcomes.map((o) => !!o.result.isError),
        [false, false, false, false, true, true],
      )
      assert.equal(result.outcomes[1].result.display.tree.label.length, 60)
      assert.ok(result.outcomes[1].result.display.tree.children.every((c) => c.block === undefined))
      assert.ok(result.outcomes.every((o) => o.result.mutated === false))
      const { timings, ...interact } = await interactions(page)
      const dock = local ? await dockCase(page) : null
      assert.deepEqual(errors, [])
      assert.deepEqual(network, [])
      report.cases[name] = {
        ...result,
        timings,
        interact,
        dock,
        loadedHash,
        jsHash: hash(code),
        cssHash: hash(css),
      }
      console.log(
        name,
        'tool microseconds by batch',
        result.batches,
        'first two RAF ms',
        result.rafMs,
        interact.events,
        dock,
      )
      await page.close()
    }
    const { upstream, local } = report.cases
    assert.deepEqual(local.schema, upstream.schema)
    assert.deepEqual(local.outcomes, upstream.outcomes)
    assert.deepEqual(local.interact, upstream.interact)
    console.log('PASS')
  } finally {
    fs.writeFileSync(out + '/pair.json', JSON.stringify(report, null, 2))
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e.errors?.map((i) => i.text) || e)
  process.exitCode = 1
})
