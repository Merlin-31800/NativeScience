const fs = require('node:fs')
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { build, sha } = require('../updesk/build.cjs')
const { localFiles, render, out, measure } = require('../vtable/run.cjs')
const four = [1, 2, 3, 4]
async function fixture() {
  const zip = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/layout/inputs/adjacent.docx'))
  const xml = await zip.file('word/document.xml').async('string')
  const grid = '<w:tblGrid>' + '<w:gridCol w:w="1800"/>'.repeat(4) + '</w:tblGrid>'
  const rows = four
    .map(
      (i) =>
        '<w:tr>' +
        four
          .map(
            (j) =>
              '<w:tc><w:tcPr><w:tcW w:w="1800" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>' +
              i +
              '.' +
              j +
              '</w:t></w:r></w:p></w:tc>',
          )
          .join('') +
        '</w:tr>',
    )
    .join('')
  zip.file(
    'word/document.xml',
    xml
      .replace('w:w="8000"', 'w:w="7200"')
      .replace(/<w:tblGrid>[\s\S]*?<\/w:tbl>/, grid + rows + '</w:tbl>'),
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}
const dims = (r) => ({
  rows: r.tables[0].rows.map((row) => row.box[3]),
  cols: r.tables[0].rows[0].cells.map((c) => c.box[2]),
})
async function exercise(p, r, side, log) {
  const fields = p.locator('.table-size-inputs input')
  log.visibleMs = r.visibleMs
  log.start = dims(r)
  const center = (i, j) => {
    const [x, y, w, h] = r.tables[0].rows[i].cells[j].box
    return [x + w / 2, y + h / 2]
  }
  await p.mouse.click(...center(1, 1))
  await p.getByText('表格布局', { exact: true }).first().click()
  await p.waitForTimeout(300)
  await p.mouse.click(...center(1, 1))
  await p.keyboard.down('Shift')
  await p.mouse.click(...center(2, 2))
  await p.keyboard.up('Shift')
  await p.waitForTimeout(250)
  const frame = () =>
    new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))
  const shot = async (key, ms) => {
    const inputs = await fields.evaluateAll((list) =>
      list.map((el) => [
        el.type,
        el.value,
        el.getBoundingClientRect().width,
        el.getBoundingClientRect().height,
      ]),
    )
    const selected = await p.locator('.doc-table .selectedCell').count()
    const state = dims(await p.evaluate(measure))
    log[key] = { ...state, inputs, selected, ms }
    console.log(side, key, selected, inputs, state)
    await p.screenshot({ path: out + '/' + side + '-' + key + '.png' })
  }
  await shot('selection')
  assert.equal(log.selection.selected, 4)
  const change = async (i, raw, key, action = 'Enter') => {
    const el = fields.nth(i)
    await el.click()
    await el.press('Control+a')
    if (raw) await el.pressSequentially(raw)
    else await el.press('Backspace')
    const start = performance.now()
    await el.press(action)
    await p.evaluate(frame)
    const ms = performance.now() - start
    await p.waitForTimeout(210)
    await shot(key, ms)
  }
  await change(0, '48pt', 'point')
  await change(0, '', 'clear', 'Tab')
  await change(0, '1.27 cm', 'metric')
  if (log.reclear) {
    await change(0, '', 'automatic')
    return
  }
  await change(1, '0', 'zero')
  await change(1, '100in', 'clamp')
  await p.keyboard.press('Control+z')
  await p.waitForTimeout(280)
  await shot('undo')
  await change(1, '1in', 'inch')
}
async function main() {
  console.log(out)
  const bytes = await fixture()
  fs.writeFileSync(out + '/input.docx', bytes)
  const { files, meta } = await build(),
    own = await localFiles(files['index.html'])
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = {
    source: meta.rev,
    input: sha(bytes),
    browser: browser.version(),
    js: sha(own['main.js']),
    css: sha(own['main.css']),
  }
  try {
    for (const side of ['up', 'local']) {
      const local = side === 'local'
      const actions = (report[side] = {})
      await render(browser, local ? own : files, local, bytes, 'dimensions', {
        [local ? 'edit' : 'inspect']: (p, r) => exercise(p, r, side, actions),
      })
    }
    const saved = fs.readFileSync(out + '/dimensions.docx')
    const xml = await (await JSZip.loadAsync(saved)).file('word/document.xml').async('string')
    fs.writeFileSync(out + '/saved.xml', xml)
    const up = await render(browser, files, false, saved, 'reopen')
    const local = await render(browser, own, true, saved, 'reopen')
    report.reopen = { sha: sha(saved), up: dims(up), local: dims(local) }
    const tables = (s) => s.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g)
    const inputXml = await (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string')
    const [table, other] = tables(xml)
    assert.equal(tables(xml).length, 2)
    assert.equal(other, tables(inputXml)[1])
    const widths = (s, tag) =>
      Array.from(s.matchAll(new RegExp('<w:' + tag + '\\b[^>]* w:w="(\\d+)"', 'g')), (m) => +m[1])
    const heightByRow = (s) =>
      s
        .match(/<w:tr>[\s\S]*?<\/w:tr>/g)
        .map((row) => Number(row.match(/<w:trHeight\b[^>]* w:val="(\d+)"/)?.[1] ?? 0))
    assert.deepEqual(widths(table, 'tblW'), [6480])
    assert.deepEqual(widths(table, 'gridCol'), [1800, 1440, 1440, 1800])
    assert.deepEqual(
      widths(table, 'tcW'),
      four.flatMap(() => [1800, 1440, 1440, 1800]),
    )
    assert.deepEqual(heightByRow(table), [0, 720, 720, 0])
    const compare = (a, b) => {
      for (const key of ['rows', 'cols']) {
        assert.equal(a[key].length, 4)
        assert.equal(b[key].length, 4)
        a[key].forEach((v, i) =>
          assert(Math.abs(v - b[key][i]) < 0.1, [key, i, v, b[key][i]].join(' ')),
        )
      }
    }
    const checkStep = (a, b) => {
      assert.equal(a.selected, 4)
      assert.equal(b.selected, 4)
      assert.deepEqual(a.inputs, b.inputs)
      compare(a, b)
    }
    for (const step of ['selection', 'point', 'clear', 'metric', 'zero', 'clamp', 'undo', 'inch']) {
      checkStep(report.up[step], report.local[step])
    }
    for (const s of [report.up, report.local]) {
      compare(s.clear, s.start)
      compare(s.zero, s.metric)
      compare(s.undo, s.metric)
      compare(s.point, {
        rows: [s.start.rows[0], 64.65625, 64.65625, s.start.rows[3]],
        cols: s.start.cols,
      })
      assert(s.clamp.cols.reduce((a, b) => a + b, 0) <= (11906 - 2880) / 15 + 0.1)
      assert(s.clamp.cols[1] > 250 && s.clamp.cols[2] > 250)
      compare(s.inch, {
        rows: [s.start.rows[0], 48.65625, 48.65625, s.start.rows[3]],
        cols: [120, 96, 96, 120],
      })
      compare(s.inch, report.reopen.up)
      compare(s.inch, report.reopen.local)
    }
    const again = (report.again = {})
    for (const side of ['up', 'local']) {
      const isLocal = side === 'local'
      const actions = (again[side] = { reclear: true })
      await render(browser, isLocal ? own : files, isLocal, saved, 'reset', {
        [isLocal ? 'edit' : 'inspect']: (p, r) => exercise(p, r, side + '-reset', actions),
      })
    }
    for (const step of ['selection', 'point', 'clear', 'metric', 'automatic']) {
      checkStep(again.up[step], again.local[step])
    }
    const reset = fs.readFileSync(out + '/reset.docx')
    const resetXml = await (await JSZip.loadAsync(reset)).file('word/document.xml').async('string')
    const [cleared, neighbor] = tables(resetXml)
    assert.equal(neighbor, other)
    assert.deepEqual(heightByRow(cleared), [0, 0, 0, 0])
    assert.deepEqual(widths(cleared, 'gridCol'), [1800, 1440, 1440, 1800])
    again.reset = { sha: sha(reset) }
    for (const side of ['up', 'local']) {
      const isLocal = side === 'local'
      const state = await render(browser, isLocal ? own : files, isLocal, reset, 'auto')
      const current = (again.reset[side] = dims(state))
      compare(current, { rows: report[side].start.rows, cols: [120, 96, 96, 120] })
    }
    console.log('passed', report.reopen, again.reset)
  } finally {
    fs.writeFileSync(out + '/dims.json', JSON.stringify(report, null, 2))
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
