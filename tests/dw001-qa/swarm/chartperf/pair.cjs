// Run from project root with node tests/dw001-qa/swarm/chartperf/pair.cjs
// Optional third arm: save a previous bundle(true, entry) as .tmp/chartperf/before.js
// and add --before. Each timed edit starts with a fresh parse and editor outside
// the clock. It ends with DOCX bytes, before reopening or any disk/network I/O.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const entry = r => "export {blocksToPmDoc, pmDocToSavePlan} from './" +
  r + "/editor/convert'; export * as docx from '@genoffice/docx-engine';"
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const dir = '.tmp/chartperf'
const bookPath = 'word/charts/embeddings/workbook1.xlsx'
const sheetPath = 'xl/worksheets/sheet1.xml'
const chartPath = 'word/charts/chart1.xml'
const formula = '<c r="D2"><f>SUM(2,3)</f><v>5</v></c>'

async function fixture(up) {
  const raw = await up.evaluate(async () => {
    const { docx } = window.app
    const parsed = await docx.parseDocx(await docx.buildBlankDocx())
    const chart = {
      kind: 'bar', title: 'Rate', categories: ['Jan', 'Feb'],
      series: [{ name: 'Rate0', values: [1.8, 3] }, { name: 'Rate1', values: [2.8, 4] }],
    }
    return btoa(String.fromCharCode(...await docx.saveDocx(parsed, [
      { kind: 'original', docxIndex: 0 }, { kind: 'chart', chart },
    ])))
  })
  const zip = await JSZip.loadAsync(raw, { base64: true })
  const book = await JSZip.loadAsync(await zip.file(bookPath).async('uint8array'))
  const sheet = (await book.file(sheetPath).async('string'))
    .replace(/(<row r="2">[\s\S]*?)<\/row>/, '$1' + formula + '</row>')
  assert(sheet.includes(formula))
  book.file(sheetPath, sheet)
  zip.file(bookPath, await book.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }))
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return { bytes, sheet, zip }
}

async function edit({ raw, probe }) {
  const { docx, Editor, editorExtensions, executeTool, blocksToPmDoc, pmDocToSavePlan } = window.app
  const bytes = Uint8Array.from(atob(raw), c => c.charCodeAt(0))
  const parsed = await docx.parseDocx(bytes)
  const editor = new Editor({
    extensions: editorExtensions, content: blocksToPmDoc(parsed.blocks, parsed.sections),
  })
  try {
    const start = performance.now()
    const result = await executeTool(editor, {
      name: 'edit_chart', input: { blockIndex: 1, series: [{ index: 0, values: [1.9, null] }] },
    }, {})
    if (!result.mutated || result.isError) throw Error('edit_chart refused')
    const plan = pmDocToSavePlan(editor.getJSON(), parsed.blocks)
    const [{ partPath, patch }] = plan.chartPatches
    const xml = docx.patchChartPartXml(parsed.extras.chartParts[partPath], patch)
    const model = docx.parseChartPartXml(xml, partPath)
    const path = await docx.findChartWorkbookPath(bytes, partPath)
    if (!path) throw Error('No workbook')
    if (probe === 'before-read') bytes[bytes.length - 22] ^= 1
    const source = await docx.readDocxPartBase64(bytes, path)
    if (probe === 'before-read') return source
    const workbook = await docx.patchChartWorkbookXlsxBase64(source, model.categories, model.series)
    if (!workbook || workbook === source) throw Error('No workbook update')
    if (probe === 'before-save') parsed.internal.originalBytes[bytes.length - 22] ^= 1
    const saved = await docx.saveDocx(parsed, plan.saveBlocks, {
      partXml: { [partPath]: xml },
      partBinary: { [path]: probe === 'mismatch' ? source : workbook },
    })
    const ms = performance.now() - start
    const reopened = await docx.parseDocx(saved)
    return { ms, result, xml: reopened.extras.chartParts[partPath], saved: btoa(String.fromCharCode(...saved)) }
  } finally {
    editor.destroy()
  }
}

async function main() {
  fs.mkdirSync(dir, { recursive: true })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const codes = { up: await bundle(false, entry), local: await bundle(true, entry) }
    if (process.argv.includes('--before')) codes.before = fs.readFileSync(dir + '/before.js', 'utf8')
    const report = { browser: browser.version(), warm: 3, measured: 18, sides: {} }
    const pages = {}
    const errors = []
    for (const [side, code] of Object.entries(codes)) {
      const p = pages[side] = await browser.newPage({ offline: true })
      p.on('pageerror', e => errors.push(e.message))
      await p.route('**/*', route => {
        errors.push(route.request().url())
        return route.abort()
      })
      await p.route('https://fixture.invalid/', route => route.fulfill({
        headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
        contentType: 'text/html', body: '<!doctype html><html><body></body></html>',
      }), { times: 1 })
      await p.goto('https://fixture.invalid/')
      await p.addScriptTag({ content: code })
      report.sides[side] = { bundle: hash(code), ms: [] }
    }
    const { bytes, sheet, zip } = await fixture(pages.up)
    const raw = bytes.toString('base64')
    report.input = hash(bytes)
    fs.writeFileSync(dir + '/input.docx', bytes)
    const target = sheet.replace('<c r="B2"><v>1.8</v>', '<c r="B2"><v>1.9</v>')
    assert.notEqual(target, sheet)
    let reference
    const order = Object.keys(pages)
    for (let i = 0; i < report.warm + report.measured; i++) {
      for (const side of order) {
        const { ms, result, xml, saved } = await pages[side].evaluate(edit, { raw })
        reference ??= { result, xml }
        assert.deepEqual({ result, xml }, reference)
        const out = await JSZip.loadAsync(saved, { base64: true })
        assert.equal(await out.file(chartPath).async('string'), reference.xml)
        const edited = await JSZip.loadAsync(await out.file(bookPath).async('uint8array'))
        const actual = await edited.file(sheetPath).async('string')
        assert.match(actual, /<c r="B2"><v>1\.9<\/v>/)
        if (side !== 'up') assert.equal(actual, target)
        report.sides[side].formulaPreserved = actual.includes(formula)
        report.sides[side].ms.push(ms)
      }
      order.push(order.shift())
    }
    for (const side of Object.values(report.sides)) {
      const sorted = side.ms.slice(report.warm).sort((a, b) => a - b)
      side.median = (sorted[8] + sorted[9]) / 2
    }
    report.guards = []
    assert.equal(await pages.local.evaluate(edit, { raw, probe: 'before-read' }), null)
    report.guards.push('before-read')
    for (const probe of ['before-save', 'mismatch', 'signed']) {
      if (probe === 'signed') zip.file('_xmlsignatures/test.xml', '<Signature/>')
      await assert.rejects(pages.local.evaluate(edit, {
        raw: probe === 'signed' ? await zip.generateAsync({ type: 'base64' }) : raw,
        probe,
      }), probe === 'before-save' ? /CORRUPT_PACKAGE/ : /UNSAFE_ROUNDTRIP/)
      report.guards.push(probe)
    }
    assert.deepEqual(errors, [])
    fs.writeFileSync(dir + '/report.json', JSON.stringify(report, null, 2))
    console.log(report)
  } finally {
    await browser.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
