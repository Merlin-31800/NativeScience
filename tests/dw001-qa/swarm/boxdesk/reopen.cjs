// Two isolated Chrome processes. Compare the inserted shape and a cold reopen,
// including DOM placement. Optional arguments connect a ToolRegistry run and its actual saved DOCX:
// node tests/dw001-qa/swarm/boxdesk/reopen.cjs <seed.docx> <run-dir/report.json>
// This checks the real editor and storage path, without simulating chat or claiming desktop approval.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const [scenario] = require('./cases.cjs')
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const extra = (root) =>
  "export { buildBlankDocx, parseDocx, saveDocx } from '@genoffice/docx-engine';" +
  "export { pmDocToSavePlan, blocksToPmDoc } from './" +
  root +
  "/editor/convert'"
const base = '.tmp/boxdesk'
fs.mkdirSync(base, { recursive: true })
const dir = fs.mkdtempSync(path.join(base, 'run-'))
const write = (file, bytes) => fs.writeFileSync(path.join(dir, file), bytes)
const errors = []
async function pageFor(browser, arm) {
  const page = await browser.newPage({
    offline: true,
    locale: 'zh-CN',
    viewport: { width: 1280, height: 900 },
  })
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (r) => {
    errors.push(r.request().url())
    return r.abort()
  })
  await page.route(
    'https://fixture.invalid/',
    (r) =>
      r.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html><body><div class="doc-zoom"></div></body></html>',
      }),
    { times: 1 },
  )
  await page.goto('https://fixture.invalid/')
  await page.addStyleTag({ content: arm.css })
  await page.addStyleTag({
    content: 'body{padding:100px} .doc-page{position:relative;width:760px;min-height:500px}',
  })
  await page.addScriptTag({ content: arm.code })
  return page
}
async function seed(page) {
  if (process.argv[2]) return fs.readFileSync(process.argv[2])
  const st = await page.evaluate(async () => [...(await window.app.buildBlankDocx())])
  const zip = await JSZip.loadAsync(Buffer.from(st))
  const file = 'word/document.xml'
  const xml = await zip.file(file).async('string')
  const body = ['left', 'middle', 'right']
    .map(
      (t, i) =>
        '<w:p><w:r>' +
        (i === 1 ? '<w:rPr><w:b/><w:bCs/></w:rPr>' : '') +
        '<w:t xml:space="preserve">' +
        t +
        '</w:t></w:r></w:p>',
    )
    .join('')
  zip.file(file, xml.replace('<w:p/>', body))
  return zip.generateAsync({ type: 'nodebuffer' })
}
async function render({ bytes, input }) {
  const api = window.app
  const start = performance.now()
  const parsed = await api.parseDocx(new Uint8Array(bytes))
  const ed = new api.Editor({
    extensions: api.editorExtensions,
    element: document.querySelector('.doc-zoom'),
    content: api.blocksToPmDoc(parsed.blocks, parsed.sections),
    editorProps: { attributes: { class: 'doc-page' } },
  })
  const opened = performance.now()
  const receipt = input && (await api.executeTool(ed, { name: 'insert_text_box', input }, {}))
  const done = performance.now()
  await document.fonts.ready
  await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))
  const visible = performance.now()
  const root = ed.view.dom
  const box = root.querySelector('.doc-textbox')
  const coords = (el) => {
    const r = el.getBoundingClientRect(),
      p = root.getBoundingClientRect()
    return [r.left - p.left, r.top - p.top, r.width, r.height]
  }
  const visual = {
    count: root.querySelectorAll('.doc-textbox').length,
    lines: [...box.querySelectorAll('.doc-textbox-para')].map((el) => el.textContent),
    rect: coords(box),
    neighbors: [...root.children]
      .filter((el) => el.tagName === 'P')
      .map((el) => [el.textContent, coords(el)]),
  }
  if (!input) return { visual, openMs: opened - start }
  const plan = api.pmDocToSavePlan(ed.getJSON(), parsed.blocks)
  const saved = await api.saveDocx(parsed, plan.saveBlocks)
  return { visual, bytes: [...saved], receipt, callMs: done - opened, paintMs: visible - opened }
}
async function main() {
  const options = { channel: process.env.DW_BROWSER || 'chrome', headless: true }
  const arms = {}
  const log = { dir, errors }
  let before
  for (const key of ['up', 'local']) {
    const r =
      key === 'up'
        ? '.tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer'
        : 'src/renderer/src/components/word'
    arms[key] = {
      code: await bundle(key === 'local', extra),
      css: fs.readFileSync(r + '/styles.css', 'utf8'),
    }
  }
  for (const phase of ['insert', 'cold']) {
    const browser = await chromium.launch(options)
    try {
      log.browser = browser.version()
      for (const [key, arm] of Object.entries(arms)) {
        const p = await pageFor(browser, arm)
        if (!before) {
          before = await seed(p)
          log.seed = digest(before)
          write('before.docx', before)
        }
        const cold = phase === 'cold'
        const bytes = cold ? fs.readFileSync(path.join(dir, key + '.docx')) : before
        const result = await p.evaluate(render, {
          bytes: [...bytes],
          input: cold ? null : scenario.args,
        })
        await p.screenshot({ path: path.join(dir, key + '-' + phase + '.png') })
        await p.close()
        if (!cold) {
          assert(result.receipt.mutated)
          const after = Buffer.from(result.bytes)
          write(key + '.docx', after)
          delete result.bytes
          log[key] = { bundle: digest(arm.code), css: digest(arm.css), saved: digest(after) }
          await scenario.verify({ before, after, output: result.receipt.output, side: key })
        }
        log[key][phase] = result
        assert.equal(result.visual.count, 1)
        assert.deepEqual(result.visual.lines, scenario.args.text.split('\n'))
        assert.deepEqual(result.visual.rect.slice(2), [216, 96])
        assert.deepEqual(
          result.visual.neighbors.map(([name]) => name),
          ['left', 'middle', 'right'],
        )
      }
      if (phase === 'cold' && process.argv[3]) {
        const file = process.argv[3]
        const report = JSON.parse(fs.readFileSync(file, 'utf8'))
        const hits = report.filter((t) => t.name === scenario.name)
        assert.equal(hits.length, 1)
        const [row] = hits
        const after = fs.readFileSync(path.join(path.dirname(file), scenario.name + '.docx'))
        assert.equal(row.passed, true)
        assert.equal(row.before, digest(before))
        assert.equal(row.after, digest(after))
        await scenario.verify({ before, after, output: row.output, side: 'local' })
        const p = await pageFor(browser, arms.local)
        const reopened = await p.evaluate(render, { bytes: [...after] })
        await p.screenshot({ path: path.join(dir, 'registered-cold.png') })
        await p.close()
        assert.deepEqual(reopened.visual, log.local.cold.visual)
        log.registered = { row, reopened }
        write('registered.docx', after)
      }
    } finally {
      await browser.close()
    }
    assert.deepEqual(log.local[phase].visual, log.up[phase].visual)
  }
  for (const side of [log.up, log.local]) {
    const a = side.insert.visual.rect,
      b = side.cold.visual.rect
    side.shift = [b[0] - a[0], b[1] - a[1]]
    side.followingParagraphDeltaY =
      side.cold.visual.neighbors[2][1][1] - side.insert.visual.neighbors[2][1][1]
    assert.deepEqual(side.shift, [0, 0])
  }
  assert.deepEqual(errors, [])
  write('report.json', JSON.stringify(log, null, 2))
  console.log(dir, log.up.shift, log.local.shift)
}
main().catch((e) => {
  console.error(dir, e)
  process.exitCode = 1
})
