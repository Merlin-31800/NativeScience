// Run from repo root with node tests/dw001-qa/swarm/charts.cjs.
// Renderer tool -> PM save plan -> real DOCX/XLSX bytes -> new parser and editor.
// The model, permissions, filesystem bridge and app chrome are outside this test.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const entry = (r) =>
  "export {blocksToPmDoc, pmDocToSavePlan} from './" +
  r +
  "/editor/convert'; export * as docx from '@genoffice/docx-engine';"
const out = '.tmp/charts'
fs.mkdirSync(out, { recursive: true })

async function pageFor(browser, code) {
  const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    errors.push(route.request().url())
    return route.abort()
  })
  await page.route(
    'https://fixture.invalid/',
    (route) =>
      route.fulfill({
        headers: {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
        },
        contentType: 'text/html',
        body: '<!doctype html><html><body></body></html>',
      }),
    { times: 1 },
  )
  await page.goto('https://fixture.invalid/')
  await page.addScriptTag({ content: code })
  return { page, errors }
}

async function toolRun({ raw, name, input }) {
  const { Editor, editorExtensions, executeTool, blocksToPmDoc, pmDocToSavePlan, docx } = window.app
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))
  const parsed = await docx.parseDocx(bytes)
  const content = blocksToPmDoc(parsed.blocks, parsed.sections)
  const editor = new Editor({ extensions: editorExtensions, content })
  try {
    const before = editor.state.doc
    const start = performance.now()
    const response = await executeTool(editor, { name, input }, {})
    const receipt = performance.now() - start
    if (response.isError) return { response, receipt, unchanged: editor.state.doc.eq(before) }
    const plan = pmDocToSavePlan(editor.getJSON(), parsed.blocks)
    const options = { partXml: {}, partBinary: {} }
    for (const { partPath, patch } of plan.chartPatches) {
      const xml = docx.patchChartPartXml(parsed.extras.chartParts[partPath], patch)
      options.partXml[partPath] = xml
      const model = docx.parseChartPartXml(xml, partPath)
      const book = await docx.findChartWorkbookPath(bytes, partPath)
      const source = await docx.readDocxPartBase64(bytes, book)
      const edited = await docx.patchChartWorkbookXlsxBase64(source, model.categories, model.series)
      if (!edited) throw Error('Workbook update refused')
      options.partBinary[book] = edited
    }
    const saved = await docx.saveDocx(parsed, plan.saveBlocks, options)
    const total = performance.now() - start
    const reopened = await docx.parseDocx(saved)
    const other = new Editor({
      extensions: editorExtensions,
      content: blocksToPmDoc(reopened.blocks, reopened.sections),
    })
    try {
      const charts = other.getJSON().content.filter((b) => b.attrs.chartDisplay)
      return {
        response,
        receipt,
        total,
        charts: charts.map((b) => b.attrs.chartDisplay),
        saved: btoa(String.fromCharCode(...saved)),
      }
    } finally {
      other.destroy()
    }
  } finally {
    editor.destroy()
  }
}

async function parts(raw) {
  const zip = await JSZip.loadAsync(raw, { base64: true })
  const chartPath = Object.keys(zip.files).find((x) => /^word\/charts\/chart\d+\.xml$/.test(x))
  const bookPath = Object.keys(zip.files).find((x) => x.endsWith('.xlsx'))
  assert(chartPath && bookPath)
  const book = await JSZip.loadAsync(await zip.file(bookPath).async('uint8array'))
  const sheetPath = 'xl/worksheets/sheet1.xml'
  const sheet = await book.file(sheetPath).async('string')
  const xml = await zip.file(chartPath).async('string')
  const body = await zip.file('word/document.xml').async('string')
  const rels = await zip.file('word/_rels/document.xml.rels').async('string')
  const chartRels = await zip.file(chartPath.replace('charts/', 'charts/_rels/') + '.rels').async('string')
  assert(rels.includes(chartPath.slice(5)))
  assert(chartRels.includes(bookPath.split('/').pop()))
  assert.match(xml, /<c:externalData r:id=/)
  return { zip, book, bookPath, sheetPath, sheet, xml, body, chartPath }
}

async function inject(raw, ref) {
  const { zip, book, bookPath, sheetPath, sheet } = await parts(raw)
  const formula = '<c r="' + ref + '"><f>SUM(2,3)</f><v>5</v></c>'
  assert(!sheet.includes('r="' + ref + '"'))
  book.file(sheetPath, sheet.replace(/(<row r="2">[\s\S]*?)<\/row>/, '$1' + formula + '</row>'))
  zip.file(bookPath, await book.generateAsync({ type: 'uint8array' }))
  return { raw: await zip.generateAsync({ type: 'base64' }), formula }
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const pages = [],
      report = { browser: browser.version(), bundles: [], cases: [] }
    for (const local of [false, true]) {
      const js = await bundle(local, entry)
      pages.push(await pageFor(browser, js))
      report.bundles.push(sha(js))
    }
    const blank = await pages[0].page.evaluate(async () =>
      btoa(String.fromCharCode(...(await window.app.docx.buildBlankDocx()))),
    )
    async function pair(name, raw, input, kind, rounds = 1) {
      const calls = [[], []]
      for (let i = 0; i < rounds; i++) {
        for (const side of i % 2 ? [1, 0] : [0, 1]) {
          const result = await pages[side].page.evaluate(toolRun, { raw, name, input })
          assert.deepEqual(pages[side].errors, [])
          assert.equal(!!result.response.isError, kind === 'reject', JSON.stringify(result.response))
          if (kind === 'reject') assert(result.unchanged)
          else {
            assert.equal(result.response.mutated, true)
            assert.equal(result.charts.length, 1)
          }
          calls[side].push(result)
        }
      }
      const [up, local] = calls.map((rows) => rows[0])
      for (const row of calls.flat()) {
        assert.deepEqual(row.response, up.response)
        assert.deepEqual(row.charts, up.charts)
      }
      const summary = {
        name,
        input,
        kind,
        inputSha: sha(Buffer.from(raw, 'base64')),
        response: up.response,
        ms: calls.map((side) => side.map(({ receipt, total }) => ({ receipt, total }))),
      }
      if (kind !== 'reject') {
        const [u, l] = await Promise.all([parts(up.saved), parts(local.saved)])
        assert.equal(sha(l.xml), sha(u.xml), kind + ' chart XML mismatch')
        assert.equal(l.body.includes('<c:chart'), true)
        summary.chartSha = sha(l.xml)
        for (const [which, row] of [
          ['up', up],
          ['local', local],
        ])
          fs.writeFileSync(out + '/' + kind + '-' + which + '.docx', Buffer.from(row.saved, 'base64'))
      }
      report.cases.push(summary)
      return [up, local]
    }

    for (const n of [2, 1, 26]) {
      const series = Array.from({ length: n }, (_, j) => ({ name: 'RATE' + j, values: [1.8 + j, 3 + j] }))
      const input = { kind: 'bar', title: 'Rate', categories: ['Jan', 'Feb'], series, afterBlockIndex: 0 }
      const [u, l] = await pair('insert_chart', blank, input, 'insert-' + n, n === 2 ? 6 : 1)
      assert.deepEqual(
        l.charts[0].series.map((s) => s.values),
        series.map((s) => s.values),
      )
      const fromLocal = await parts(l.saved),
        fromUp = await parts(u.saved)
      assert.equal(fromLocal.sheet, fromUp.sheet)
      const last = n === 26 ? 'AA' : n === 2 ? 'C' : 'B'
      assert(fromLocal.xml.includes('Sheet1!$' + last + '$2:$' + last + '$3'))
      assert(fromLocal.sheet.includes('r="' + last + '3"><v>' + (n + 2) + '</v>'))
      const { raw, formula } = await inject(u.saved, n === 1 ? 'C2' : n === 2 ? 'D2' : 'AB2')
      const before = await parts(raw)
      const idx = n === 26 ? 25 : 0
      const target = n === 26 ? 'AA2' : 'B2'
      const [up, local] = await pair(
        'edit_chart',
        raw,
        { blockIndex: 1, series: [{ index: idx, values: [1.9, null] }] },
        'edit-' + n,
        n === 2 ? 6 : 1,
      )
      const a = await parts(local.saved),
        b = await parts(up.saved)
      assert.equal(a.body, before.body)
      assert.deepEqual(local.charts[0].series[idx].values, [1.9, 3 + idx])
      assert.equal(
        a.sheet,
        before.sheet.replace(
          '<c r="' + target + '"><v>' + (1.8 + idx) + '</v>',
          '<c r="' + target + '"><v>1.9</v>',
        ),
      )
      assert(a.sheet.includes(formula))
      report.cases.at(-1).neighbourFormula = { up: b.sheet.includes(formula), local: true }
      if (n === 2) {
        await pair('edit_chart', raw, { blockIndex: 1, series: [{ index: 0, values: [9] }] }, 'reject')
        // Local safeguards are additional to the upstream writer: neither a stale
        // value nor a reference into another column may redirect an accepted edit.
        report.protection = []
        for (const kind of ['stale', 'reference']) {
          const p = await parts(raw)
          if (kind === 'stale') {
            const stale = p.sheet.replace('<c r="B2"><v>1.8</v>', '<c r="B2"><v>8</v>')
            assert.notEqual(stale, p.sheet)
            p.book.file(p.sheetPath, stale)
            p.zip.file(p.bookPath, await p.book.generateAsync({ type: 'uint8array' }))
          } else {
            const wrong = p.xml.replace('Sheet1!$B$2:$B$3', 'Sheet1!$D$2:$D$3')
            assert.notEqual(wrong, p.xml)
            p.zip.file(p.chartPath, wrong)
          }
          const modified = await p.zip.generateAsync({ type: 'base64' })
          await assert.rejects(
            pages[1].page.evaluate(toolRun, {
              raw: modified,
              name: 'edit_chart',
              input: { blockIndex: 1, series: [{ index: 0, values: [1.9, null] }] },
            }),
            /UNSAFE_ROUNDTRIP/,
          )
          report.protection.push(kind)
        }
      }
    }

    const views = await Promise.all(
      pages.map(({ page }) =>
        page.evaluate(() => {
          const { docx } = window.app
          const spec = {
            title: 'Probe',
            kind: 'pie',
            categories: ['A', 'B'],
            series: [{ name: 'Date', values: [1, 2] }],
          }
          const parse = (xml) => docx.parseChartPartXml(xml, 'word/charts/chart1.xml')
          const root = docx.buildChartPartXml(spec)
          const hole = root
            .replaceAll('c:pieChart', 'c:doughnutChart')
            .replace('<c:ser>', '<c:holeSize val="invalid"/><c:ser>')
          const dates = root.replace(
            /<c:cat>[\s\S]*?<\/c:cat>/,
            '<c:cat><c:numRef><c:numCache><c:formatCode>m/d/yyyy</c:formatCode><c:ptCount val="2"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>61</c:v></c:pt></c:numCache></c:numRef></c:cat>',
          )
          const many = docx.buildChartPartXml({
            ...spec,
            series: Array.from({ length: 257 }, () => spec.series[0]),
          })
          return {
            hole: parse(hole).holePct,
            dates: parse(dates).categories,
            count: parse(many).series.length,
          }
        }),
      ),
    )
    assert.deepEqual(views[0], { hole: 50, dates: ['1/1/1900', '3/1/1900'], count: 256 })
    assert.deepEqual(views[1], views[0])
    report.parser = views
    fs.writeFileSync(out + '/report.json', JSON.stringify(report, null, 2))
    console.log(
      'Paired chart checks passed:',
      report.cases.map((c) => c.kind),
    )
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
