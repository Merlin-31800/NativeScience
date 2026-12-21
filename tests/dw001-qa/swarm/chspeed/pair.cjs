// Run after the chspeed Vitest spec. Reuse its synthetic two-tab DOCX in both editors.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { bundle } = require('../../paired-tools.cjs')
const hash = (b) => createHash('sha256').update(b).digest('hex')
const root = '.tmp/chspeed'
const text = (z, f) => z.file(f).async('string')
const open = (b) => JSZip.loadAsync(b, { checkCRC32: true })
const entry = (r) =>
  "export {blocksToPmDoc, pmDocToSavePlan} from './" +
  r +
  "/editor/convert'; export * as docx from '@genoffice/docx-engine';"
const book = 'word/charts/embeddings/workbook1.xlsx'
const tab1 = 'xl/worksheets/sheet1.xml'
const tab2 = 'xl/worksheets/sheet2.xml'
const chart = 'word/charts/chart1.xml'
async function read(bytes) {
  const doc = await open(bytes)
  const wb = await open(await doc.file(book).async('uint8array'))
  return {
    archive: await text(wb, tab1),
    target: await text(wb, tab2),
    chart: await text(doc, chart),
  }
}

async function run(raw) {
  const { Editor, editorExtensions, executeTool, blocksToPmDoc, pmDocToSavePlan, docx } = window.app
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))
  const parsed = await docx.parseDocx(bytes)
  const editor = new Editor({
    extensions: editorExtensions,
    content: blocksToPmDoc(parsed.blocks, parsed.sections),
  })
  try {
    const start = performance.now()
    const result = await executeTool(
      editor,
      { name: 'edit_chart', input: { blockIndex: 1, series: [{ index: 1, values: [13, null] }] } },
      {},
    )
    if (!result.mutated || result.isError) throw Error('edit failed')
    const plan = pmDocToSavePlan(editor.getJSON(), parsed.blocks)
    const [{ partPath, patch }] = plan.chartPatches
    const xml = docx.patchChartPartXml(parsed.extras.chartParts[partPath], patch)
    const display = docx.parseChartPartXml(xml, partPath)
    const wb = await docx.findChartWorkbookPath(bytes, partPath)
    const original = await docx.readDocxPartBase64(bytes, wb)
    const updated = await docx.patchChartWorkbookXlsxBase64(
      original,
      display.categories,
      display.series,
    )
    if (!updated || updated === original) throw Error('workbook edit refused')
    const data = await docx.saveDocx(parsed, plan.saveBlocks, {
      partXml: { [partPath]: xml },
      partBinary: { [wb]: updated },
    })
    const ms = performance.now() - start
    const reopened = await docx.parseDocx(data)
    const model = docx.parseChartPartXml(reopened.extras.chartParts[partPath], partPath)
    return {
      saved: btoa(String.fromCharCode(...data)),
      result,
      values: model.series.map((s) => s.values),
      ms,
    }
  } finally {
    editor.destroy()
  }
}

async function main() {
  const files = fs
    .readdirSync(root)
    .filter((f) => f.startsWith('run-'))
    .map((f) => path.join(root, f, 'input.docx'))
    .filter((f) => fs.existsSync(f))
  const file = files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
  assert(file, 'Run the chspeed Vitest config first')
  const bytes = fs.readFileSync(file)
  const before = await read(bytes)
  const target = before.target.replace('r="C2"><v>3<', 'r="C2"><v>13<')
  assert.notEqual(target, before.target)
  assert(target.includes('<f>SUM(2,3)</f>'))
  const out = fs.mkdtempSync(path.join(root, 'pair-'))
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = {
    file,
    input: hash(bytes),
    browser: browser.version(),
    scope: 'Chrome edit_chart to DOCX bytes, no IPC or provider. Every result reopened.',
    warm: 2,
    measured: 8,
  }
  try {
    const pages = {},
      errors = []
    for (const key of ['up', 'local']) {
      const code = await bundle(key === 'local', entry)
      report[key] = { bundle: hash(code), ms: [] }
      const page = (pages[key] = await browser.newPage({ offline: true }))
      page.on('pageerror', (e) => errors.push(e.message))
      await page.route('**/*', (route) => {
        errors.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html><body></body></html>',
            headers: {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
            },
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
    }
    let reference
    for (let i = 0; i < report.warm + report.measured; i++) {
      for (const key of i % 2 ? ['local', 'up'] : ['up', 'local']) {
        const { saved, result, values, ms } = await pages[key].evaluate(
          run,
          bytes.toString('base64'),
        )
        const binary = Buffer.from(saved, 'base64')
        const after = await read(binary)
        assert.deepEqual(values, [
          [1, 2],
          [13, 4],
        ])
        reference ??= { result, chart: after.chart }
        assert.deepEqual({ result, chart: after.chart }, reference)
        const checks = {
          archivePreserved: after.archive === before.archive,
          targetCorrect: after.target === target,
        }
        if (key === 'local')
          assert.deepEqual(checks, { archivePreserved: true, targetCorrect: true })
        if (i === 0) {
          fs.writeFileSync(path.join(out, key + '.docx'), binary)
          report[key].checks = checks
        } else assert.deepEqual(checks, report[key].checks)
        report[key].ms.push(ms)
      }
    }
    assert.deepEqual(errors, [])
    for (const key of ['up', 'local']) {
      const times = report[key].ms.slice(report.warm).sort((a, b) => a - b)
      report[key].median = (times[3] + times[4]) / 2
      console.log(key, report[key].checks, report[key].median)
    }
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2))
    console.log(out)
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
