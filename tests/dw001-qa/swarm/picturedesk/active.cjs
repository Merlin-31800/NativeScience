// node tests/dw001-qa/swarm/picturedesk/active.cjs
// Offline, real Docs skill and editor. The browser's image host returns fixed PNG bytes.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const cases = require('./cases.cjs')
const hash = (b) => createHash('sha256').update(b).digest('hex')
const extra = (r) =>
  "export {createDocsSkill} from './" +
  r +
  "/ai/docs-skill';" +
  "export {blocksToPmDoc,pmDocToSavePlan} from './" +
  r +
  "/editor/convert';" +
  "export {buildBlankDocx,generateTableXml,parseDocx,saveDocx} from '@genoffice/docx-engine';" +
  "export {undo,redo,undoDepth} from '@tiptap/pm/history';"

async function seed() {
  const doc = await app.parseDocx(await app.buildBlankDocx())
  const p = (text) => '<w:p><w:r><w:t xml:space="preserve">' + text + '</w:t></w:r></w:p>'
  const table = app
    .generateTableXml(1, 2)
    .replace(/<w:p\/>/, p('Cell'))
    .replace(/<w:p\/>/, p('Keep'))
  return Array.from(
    await app.saveDocx(
      doc,
      [p('Left'), table, p('Right')].map((xml) => ({ kind: 'xml', xml })),
    ),
  )
}

async function run({ doc, width, dataUrl, kind, input }) {
  document.querySelector('#sizes').textContent =
    'table{width:' +
    width * 2 +
    'px!important;min-width:0!important;max-width:' +
    width * 2 +
    'px!important;table-layout:fixed;border-collapse:collapse}col{width:' +
    width +
    'px!important}td,th{width:' +
    width +
    'px!important;max-width:' +
    width +
    'px!important;padding:0}'
  const source = await app.parseDocx(Uint8Array.from(doc))
  const element = document.body.appendChild(document.createElement('div'))
  const editor = new app.Editor({
    element,
    extensions: app.editorExtensions,
    content: app.blocksToPmDoc(source.blocks, source.sections),
  })
  const remote = 'https://fixture.invalid/800x400.png'
  let downloads = 0
  window.desktop = {
    async fetchImage(url) {
      if (url !== remote) throw Error('unexpected source')
      downloads++
      return { base64: dataUrl.split(',')[1] }
    },
  }
  try {
    const skill = app.createDocsSkill(
      () => editor,
      () => ({ bullet: null, ordered: null }),
    )
    let start
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'docTableCell' && start === undefined) start = pos
    })
    if (start === undefined) throw Error('fixture has no table')
    editor.commands.setTextSelection(start + 2)
    skill.buildContext()
    const cellWidth = editor.view.nodeDOM(start).clientWidth
    const before = editor.state.doc
    const depth = app.undoDepth(editor.state)
    const picture = !['cell', 'embedded'].includes(kind)
    const name = picture ? 'insert_picture' : 'insert_image'
    const controller = new AbortController()
    if (kind === 'locked') editor.setEditable(false)
    const t = performance.now()
    const pending = skill.executeTool(
      {
        id: 'image',
        name,
        input: ['cell', 'locked'].includes(kind) ? { ...input, url: remote } : input,
      },
      controller.signal,
    )
    if (kind === 'readonly') editor.setEditable(false)
    if (kind === 'cancel') controller.abort()
    if (kind === 'changed') editor.commands.insertContent('manual')
    const expected = editor.state.doc
    const expectedDepth = app.undoDepth(editor.state)
    const result = await pending
    const ms = performance.now() - t
    const unchanged = editor.state.doc.eq(expected) && app.undoDepth(editor.state) === expectedDepth
    if (result.isError || ['readonly', 'cancel', 'changed', 'locked'].includes(kind))
      return { result, downloads, ms, unchanged }
    if (!result.mutated || before.eq(editor.state.doc) || app.undoDepth(editor.state) !== depth + 1)
      throw Error('missing image transaction')
    const after = editor.state.doc
    if (
      !app.undo(editor.state, editor.view.dispatch) ||
      !before.eq(editor.state.doc) ||
      !app.redo(editor.state, editor.view.dispatch) ||
      !after.eq(editor.state.doc)
    )
      throw Error('image history mismatch')
    const plan = app.pmDocToSavePlan(editor.getJSON(), source.blocks)
    const data = await app.saveDocx(source, plan.saveBlocks, { newPictures: plan.newPictures })
    const reopened = await app.parseDocx(data)
    const table = reopened.blocks.find((b) => b.type === 'table').table
    const image = table.rows[0][0].richParas?.[0].runs?.find((r) => r.image)?.image
    return {
      result,
      ms,
      downloads,
      cellWidth,
      saved: Array.from(data),
      reopened: image && [image.widthPx, image.heightPx],
    }
  } finally {
    editor.destroy()
    element.remove()
  }
}

async function check(result, picture, width) {
  const zip = await JSZip.loadAsync(Buffer.from(result.saved), { checkCRC32: true })
  const body = await zip.file('word/document.xml').async('string')
  const doc = new DOMParser().parseFromString(body, 'application/xml')
  const cells = Array.from(doc.getElementsByTagName('w:tc'))
  assert.equal(cells.length, 2)
  assert.equal(cells[0].textContent.trim(), 'Cell')
  assert.equal(cells[1].textContent.trim(), 'Keep')
  assert.equal(cells[1].getElementsByTagName('w:drawing').length, 0)
  assert.equal(cells[0].getElementsByTagName('w:drawing').length, picture ? 0 : 1)
  const expected = picture ? 320 : Math.min(width, 320)
  if (!picture) {
    assert.equal(result.cellWidth, width)
    assert.deepEqual(result.reopened, [expected, expected / 2])
  }
  await cases.checkDrawing(zip, doc, expected, expected / 2, picture)
  return hash(body)
}

async function main() {
  fs.mkdirSync('.tmp/picturedesk', { recursive: true })
  const dir = fs.mkdtempSync('.tmp/picturedesk/run-')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = { browser: browser.version(), bundles: {}, results: {}, requests: [] }
  try {
    let doc
    for (const side of ['up', 'local']) {
      const page = await browser.newPage({ offline: true })
      await page.route('**/*', (route) => {
        report.requests.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><style id="sizes"></style><body></body>',
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      const code = await bundle(side === 'local', extra)
      report.bundles[side] = hash(code)
      await page.addScriptTag({ content: code })
      doc ??= await page.evaluate(seed)
      report.doc = hash(Buffer.from(doc))
      for (const [kind, width] of [
        ['cell', 160],
        ['cell', 400],
        ['embedded', 160],
        ['picture', 160],
        ['cancel', 160],
        ['changed', 160],
        ['readonly', 160],
        ['locked', 160],
      ]) {
        if (kind === 'locked' && side === 'up') continue
        const picture = !['cell', 'embedded'].includes(kind)
        const input = cases[picture ? 0 : 1].args
        const row = await page.evaluate(run, { doc, kind, width, input, dataUrl: input.url })
        const key = kind + width
        const result = (report.results[key] ??= {})
        const { saved, ...evidence } = row
        result[side] = evidence
        console.log(side, key, evidence.result.output, evidence.ms, evidence.unchanged)
        assert.equal(row.downloads, kind === 'cell' ? 1 : 0)
        if (kind === 'readonly' && side === 'up') {
          // Upstream is observed, never used as a positive for the protection check.
          evidence.upstreamWroteAfterLock = !!row.result.mutated && !row.unchanged
          continue
        }
        if (
          ['cancel', 'changed', 'readonly', 'locked'].includes(kind) ||
          (side === 'up' && kind === 'embedded')
        ) {
          assert.equal(row.result.isError, true)
          assert.equal(row.result.mutated, false)
          assert.equal(row.unchanged, true)
          if (kind === 'readonly' || kind === 'locked')
            assert.equal(row.result.output, 'STALE_RANGE')
          if (kind === 'embedded') assert.equal(row.result.output, 'invalid url')
          continue
        }
        assert.equal(row.result.mutated, true)
        fs.writeFileSync(dir + '/' + side + '-' + key + '.docx', Buffer.from(saved))
        evidence.xml = await check(row, picture, width)
        if (side === 'local') {
          if (kind === 'embedded') assert.equal(evidence.xml, report.results.cell160.up.xml)
          else {
            assert.equal(evidence.xml, result.up.xml)
            assert.deepEqual(evidence.result, result.up.result)
          }
        }
      }
      await page.close()
    }
    assert.deepEqual(report.requests, [])
    report.passed = true
  } finally {
    console.log(dir)
    fs.writeFileSync(dir + '/report.json', JSON.stringify(report, null, 2))
    await browser.close()
  }
}
main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
