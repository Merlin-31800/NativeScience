// node tests/dw001-qa/swarm/writerperf/run.cjs
// Offline Chrome. Compare the pinned renderer and this branch. A third arm
// reenables the old Tiptap attribute merge on the same local source.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { bundle } = require('../../paired-tools.cjs')
const hash = value => createHash('sha256').update(value).digest('hex')
const extra = root =>
  "export {streamText} from '@genoffice/agent-core/stream-text';" +
  "export {buildDocWriterRequest,extractFragment,DOC_MAX_CHARS} from './" + root + "/ai/doc-writer';" +
  "export {blocksToPmDoc,pmDocToSavePlan,pmDocOptions} from './" + root + "/editor/convert';" +
  "export {parseDocx,saveDocx,buildBlankDocx} from '@genoffice/docx-engine';" +
  "export {undo,undoDepth,redo} from '@tiptap/pm/history';"

async function setup(legacy) {
  const a = window.app
  const extensions = legacy ? a.editorExtensions.map(ext => {
    if (!['docParagraph', 'docHeading'].includes(ext.name)) return ext
    return ext.extend({
      addAttributes() {
        const old = this.parent()
        for (const k of Object.keys(old)) {
          if (k !== 'tableExitPlaceholder') old[k] = { ...old[k], rendered: true }
        }
        return old
      },
    })
  }) : a.editorExtensions
  window.newEditor = content => new a.Editor({
    element: document.body.appendChild(document.createElement('div')), extensions, content,
  })
  window.closeEditor = ed => {
    const mount = ed.options.element
    ed.destroy()
    mount.remove()
  }
}

async function run(chunks) {
  const a = window.app, editor = window.newEditor('<p></p>')
  const before = editor.state.doc
  const signal = new AbortController().signal
  const drafts = []
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged && transaction.getMeta('aiDraft')) drafts.push(a.undoDepth(editor.state))
  })
  const transport = {
    stream(request, callbacks) {
      queueMicrotask(() => {
        for (const delta of chunks) callbacks.onDelta(delta)
        callbacks.onStopReason('end_turn')
        callbacks.onDone()
      })
      return { cancel() { throw new Error('unexpected cancellation') } }
    },
  }
  const writer = {
    async write(spec, onProgress, signal) {
      const outcome = await a.streamText({
        ...a.buildDocWriterRequest(spec, ''), transport, signal,
        maxChars: a.DOC_MAX_CHARS, extract: raw => ({ text: a.extractFragment(raw) }), onProgress,
      })
      if (outcome.status !== 'complete') throw new Error(outcome.status)
      return { ok: true, html: outcome.text }
    },
  }
  try {
    const start = performance.now()
    const result = await a.executeTool(editor, { name: 'write_document', input: { plan: 'Write a chapter' } },
      {}, undefined, signal, null, undefined, undefined, writer, {
        list: () => [{ firstBlock: 0, lastBlock: 0, width: 11906,
          margins: { left: 1000, right: 1000, gutter: 0 }, columns: { count: 1, spacing: 0 } }],
      })
    const elapsed = performance.now() - start
    const content = editor.state.doc, html = editor.getHTML()
    if (a.undoDepth(editor.state) !== 1 || !a.undo(editor.state, editor.view.dispatch)
      || !editor.state.doc.eq(before) || !a.redo(editor.state, editor.view.dispatch)
      || !editor.state.doc.eq(content)) throw new Error('history')
    return { result, elapsed, drafts, html, paragraphs: content.content.content.map(n => n.textContent) }
  } finally {
    window.closeEditor(editor)
  }
}

async function clipboard(bytes) {
  const a = window.app
  const content = { type: 'doc', content: [
    // The opening paragraph merges with the target at its caret.
    { type: 'docParagraph', content: [{ type: 'text', text: '导语' }] },
    { type: 'docParagraph', attrs: { lineRule: 'exact', lineRawTwips: 600, align: 'center',
      indentLeft: 360, tabStops: '[{"pos":1440,"val":"left","leader":"dot"}]' },
      content: [{ type: 'text', text: '固定行高' }] },
    { type: 'docHeading', attrs: { level: 2, lineRule: 'atLeast', lineRawTwips: 480, spaceAfter: 120 },
      content: [{ type: 'text', text: '小节标题' }] },
    { type: 'docParagraph', attrs: { lineSpacing: 1.5, lineRule: 'auto', snapToGrid: false },
      content: [{ type: 'text', text: '多倍行距' }] },
  ] }
  const source = window.newEditor(content)
  const target = window.newEditor('<p></p>')
  try {
    const html = source.getHTML()
    if (!target.view.pasteHTML(html)) throw Error('paste failed')
    const pasted = target.getJSON()
    const original = await a.parseDocx(new Uint8Array(bytes))
    const plan = a.pmDocToSavePlan(pasted, original.blocks)
    const saved = await a.saveDocx(original, plan.saveBlocks)
    const doc = await a.parseDocx(saved)
    const reopened = a.blocksToPmDoc(doc.blocks, doc.sections, a.pmDocOptions(doc))
    // Exercise an in-place property edit and a reset, not just fresh output.
    const edited = structuredClone(reopened)
    edited.content[1].attrs.snapToGrid = false
    edited.content[3].attrs.snapToGrid = null
    const newPlan = a.pmDocToSavePlan(edited, doc.blocks)
    const second = await a.saveDocx(doc, newPlan.saveBlocks)
    const doc2 = await a.parseDocx(second)
    const reread = a.blocksToPmDoc(doc2.blocks, doc2.sections, a.pmDocOptions(doc2))
    return { html, pastedHtml: target.getHTML(), pasted, reopened, saved: Array.from(saved),
      second: Array.from(second), reread,
      styles: Array.from(target.view.dom.children, el => [el.tagName, el.style.cssText, getComputedStyle(el).lineHeight]) }
  } finally {
    window.closeEditor(target)
    window.closeEditor(source)
  }
}

async function main() {
  const chunks = Array.from({ length: 100 }, (_, i) => '<p>测量结果 ' + i + '，重复三次。</p>')
  const browser = await chromium.launch({ headless: true, channel: process.env.DW_BROWSER || 'chrome' })
  const arms = ['up', 'local', 'legacy']
  const pages = {}
  const report = {
    upstream: '0688a85052a5e9143e2f25c38c61b73fb4a9a026', browser: browser.version(),
    scope: 'executeTool ms, offline stream replay. No model, IPC, disk, or paint time. 5 warmups and 18 measured calls per arm.',
    input: hash(JSON.stringify(chunks)), bundles: {}, errors: [], requests: [],
    warmup: {}, samples: {}, median: {}, clipboard: {},
  }
  fs.mkdirSync('.tmp/writerperf', { recursive: true })
  const out = fs.mkdtempSync('.tmp/writerperf/run-')
  try {
    const local = await bundle(true, extra)
    for (const arm of arms) {
      const page = pages[arm] = await browser.newPage({ offline: true, locale: 'zh-CN' })
      page.on('pageerror', e => report.errors.push(String(e)))
      await page.route('**/*', route => {
        report.requests.push(route.request().url())
        return route.abort()
      })
      await page.route('https://fixture.invalid/', route => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><body></body>',
        headers: { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' },
      }), { times: 1 })
      await page.goto('https://fixture.invalid/')
      const js = arm === 'up' ? await bundle(false, extra) : local
      report.bundles[arm] = hash(js)
      await page.addScriptTag({ content: js })
      await page.evaluate(setup, arm === 'legacy')
      report.samples[arm] = []
      report.warmup[arm] = []
    }

    let expected
    const outputs = {}
    for (let i = 0; i < 23; i++) {
      const order = arms.slice(i % 3).concat(arms.slice(0, i % 3))
      if (i % 2) order.reverse()
      for (const arm of order) {
        await pages[arm].bringToFront()
        const { elapsed, html, ...snapshot } = await pages[arm].evaluate(run, chunks)
        ;(i < 5 ? report.warmup : report.samples)[arm].push(elapsed)
        assert.equal(snapshot.result.mutated, true)
        assert.deepEqual(snapshot.drafts, [0, 0])
        assert.deepEqual(snapshot.paragraphs, chunks.map(c => c.slice(3, -4)))
        expected ??= snapshot
        assert.deepEqual(snapshot, expected, arm + ' stream output and history')
        outputs[arm] ??= html
        assert.equal(html, outputs[arm])
      }
    }
    assert.equal(outputs.local, outputs.legacy, 'local HTML changed')
    report.finalHtml = outputs
    report.upstreamHtmlEqual = outputs.up === outputs.local
    // Existing CJK rendering difference on the wave-1 baseline. Allow only
    // the upstream East Asian strut and its matching zero lead gap here.
    if (!report.upstreamHtmlEqual) {
      assert.equal(outputs.up.match(/doc-ea-strut/g)?.length, 100)
      assert.equal(outputs.up.match(/--doc-lead-gap: 0px;/g)?.length, 100)
      assert.equal(outputs.up.replaceAll(' doc-ea-strut', '').replaceAll(' --doc-lead-gap: 0px;', ''), outputs.local)
    }
    const blank = await pages.up.evaluate(async () => Array.from(await window.app.buildBlankDocx()))
    report.blank = hash(Buffer.from(blank))
    for (const arm of arms) {
      const sorted = report.samples[arm].slice().sort((a, b) => a - b)
      report.median[arm] = (sorted[8] + sorted[9]) / 2
      const { saved, second, ...checks } = await pages[arm].evaluate(clipboard, blank)
      const zip = await JSZip.loadAsync(Buffer.from(saved))
      checks.xml = await zip.file('word/document.xml').async('string')
      const zip2 = await JSZip.loadAsync(Buffer.from(second))
      checks.xml2 = await zip2.file('word/document.xml').async('string')
      report.clipboard[arm] = checks
      assert.deepEqual(checks.styles.map(style => style[0]), ['P', 'P', 'H2', 'P'])
      assert.equal(checks.styles[1][2], '40px')
      assert.equal(checks.pasted.content[1].attrs.indentLeft, 360)
      assert.equal(checks.pasted.content[2].attrs.spaceAfter, 120)
      assert.equal(checks.pasted.content[3].attrs.snapToGrid, false)
      assert.equal(checks.reopened.content[1].attrs.lineRawTwips, 600)
      assert.equal(checks.reopened.content[2].attrs.lineRawTwips, 480)
      assert.equal(checks.reopened.content[3].attrs.lineSpacing, 1.5)
    }
    const { local: optimized, legacy, up } = report.clipboard
    assert.deepEqual(optimized, legacy, 'attribute merge changed paste or save')
    assert.deepEqual(optimized.styles.map(s => s[2]), up.styles.map(s => s[2]))
    report.upstreamXmlEqual = optimized.xml === up.xml
    const gridOff = '<w:snapToGrid w:val="0"/>'
    assert.equal(up.reopened.content[3].attrs.snapToGrid, false)
    assert.equal(optimized.xml, up.xml)
    assert.equal(optimized.xml2, up.xml2)
    for (const saved of [up, optimized]) {
      assert.equal(saved.reopened.content[3].attrs.snapToGrid, false)
      assert.equal(saved.reread.content[1].attrs.snapToGrid, false)
      assert.equal(saved.reread.content[3].attrs.snapToGrid, null)
      assert.equal(saved.xml.split(gridOff).length, 2)
      assert.equal(saved.xml2.split(gridOff).length, 2)
      assert.equal(saved.xml.replace(gridOff, ''), saved.xml2.replace(gridOff, ''))
    }
    assert.deepEqual(report.errors, [])
    assert.deepEqual(report.requests, [])
    report.localRegressionPassed = true
    console.log('Local regression passed, upstream HTML/XML equal:',
      report.upstreamHtmlEqual, report.upstreamXmlEqual, report.median)
  } finally {
    await browser.close()
    fs.writeFileSync(out + '/report.json', JSON.stringify(report, null, 2))
    console.log(out)
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
