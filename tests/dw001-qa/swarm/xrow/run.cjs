const fs = require('node:fs')
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { build, sha } = require('../updesk/build.cjs')
const { localFiles, render, out, measure } = require('../vtable/run.cjs')
const heights = (r) => r.tables[0].rows.map((row) => row.box[3])
const shape = (r) =>
  r.tables.map((t) => t.rows.map((row) => row.cells.map((c) => [c.box[2], c.merge, c.text])))
const twoFrames = () =>
  new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))
async function gesture(p, index, delta, action, side) {
  const start = await p.evaluate(measure)
  const row = start.tables[0].rows[index],
    [left, top, w, h] = row.cells.at(-1).box
  const x = left + w / 2,
    y = row.box[1] + row.box[3] - 2
  await p.mouse.click(x, top + h / 2)
  await p.mouse.move(x, y)
  await p.evaluate(twoFrames)
  const cursor = await p.evaluate(
    ([x, y]) => getComputedStyle(document.elementFromPoint(x, y)).cursor,
    [x, y],
  )
  const time = performance.now()
  await p.mouse.down()
  await p.mouse.move(x, y + delta, { steps: 5 })
  await p.evaluate(twoFrames)
  const preview = await p.evaluate(measure)
  if (action === 'esc') await p.keyboard.press('Escape')
  if (action === 'blur') await p.evaluate(() => window.dispatchEvent(new Event('blur')))
  if (action === 'lock') await p.keyboard.press('Control+Shift+e')
  await p.mouse.up()
  await p.evaluate(twoFrames)
  const ms = performance.now() - time
  await p.waitForTimeout(230)
  const end = await p.evaluate(measure)
  const details = {
    action,
    index,
    delta,
    cursor,
    ms,
    start: heights(start),
    preview: heights(preview),
    end: heights(end),
  }
  fs.writeFileSync(out + '/' + side + '-' + action + '.json', JSON.stringify(details, null, 2))
  await p.screenshot({ path: out + '/' + side + '-' + action + '.png' })
  console.log(side, details)
  assert.deepEqual(shape(end), shape(start))
  const blocked = ['tracking', 'readonly'].includes(action)
  if (blocked) {
    assert.notEqual(cursor, 'row-resize')
    assert.deepEqual(details.preview, details.start)
  } else {
    assert.equal(cursor, 'row-resize')
    if (side === 'local')
      assert(Math.abs(details.preview[index] - details.start[index] - delta) < 1)
  }
  if (!['exact', 'merged', 'shrink'].includes(action)) assert.deepEqual(details.end, details.start)
  else {
    assert(Math.abs(details.end[index] - details.start[index] - delta) < 1.5)
    for (let i = 0; i < 4; i++) if (i !== index) assert.equal(details.start[i], details.end[i])
    await p.keyboard.press('Control+z')
    await p.waitForTimeout(250)
    assert.deepEqual(heights(await p.evaluate(measure)), details.start)
    await p.keyboard.press('Control+y')
    await p.waitForTimeout(250)
    assert.deepEqual(heights(await p.evaluate(measure)), details.end)
  }
  return details
}
async function fixture() {
  const z = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/layout/inputs/adjacent.docx'))
  const xml = await z.file('word/document.xml').async('string')
  let i = 0
  z.file(
    'word/document.xml',
    xml.replace(/<w:tr>(<w:trPr>)?/g, (m, pr) => {
      if (++i !== 3) return m
      const exact = '<w:trHeight w:hRule="exact" w:val="780"/>'
      return pr ? m + exact : m + '<w:trPr>' + exact + '</w:trPr>'
    }),
  )
  return z.generateAsync({ type: 'nodebuffer' })
}
async function main() {
  const bytes = await fixture()
  console.log(out)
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
      await render(browser, local ? own : files, local, bytes, 'row', {
        [local ? 'edit' : 'inspect']: async (p, r) => {
          actions.visibleMs = r.visibleMs
          actions.esc = await gesture(p, 2, 40, 'esc', side)
          actions.merged = await gesture(p, 0, 32, 'merged', side)
          actions.exact = await gesture(p, 2, 24, 'exact', side)
        },
      })
    }
    const saved = fs.readFileSync(out + '/row.docx')
    const xml = await (await JSZip.loadAsync(saved)).file('word/document.xml').async('string')
    const rules = xml.match(/<w:trHeight\b[^>]*>/g)
    report.rules = rules
    console.log(rules)
    assert.equal(rules.length, 2)
    assert.match(rules[0], /w:hRule="atLeast"/)
    assert.match(rules[1], /w:hRule="exact"/)
    const up = await render(browser, files, false, saved, 'reopen')
    const local = await render(browser, own, true, saved, 'reopen')
    report.reopened = { sha: sha(saved), up: heights(up), local: heights(local) }
    assert.deepEqual(shape(local), shape(up))
    for (const a of ['merged', 'exact', 'esc'])
      for (const phase of ['start', 'end']) {
        report.up[a][phase].forEach((h, i) => assert(Math.abs(h - report.local[a][phase][i]) < 1))
      }
    heights(local).forEach((h, i) => {
      assert(Math.abs(h - heights(up)[i]) < 1)
      assert(Math.abs(h - report.local.exact.end[i]) < 0.1)
    })
    await render(browser, own, true, bytes, 'guard', {
      inspect: async (p) => {
        const s = 'local'
        report.shrink = await gesture(p, 2, -10, 'shrink', s)
        report.blur = await gesture(p, 2, 24, 'blur', s)
        report.lock = await gesture(p, 2, 24, 'lock', s)
        report.tracking = await gesture(p, 2, 24, 'tracking', s)
        await p.keyboard.press('Control+Shift+e')
        for (const text of ['视图', '阅读视图'])
          await p.getByText(text, { exact: true }).first().click()
        await p.waitForTimeout(400)
        assert.equal(
          await p
            .locator('.doc-page')
            .first()
            .evaluate((el) => el.isContentEditable),
          false,
        )
        report.readonly = await gesture(p, 2, 24, 'readonly', s)
      },
    })
    console.log('passed', report.reopened)
  } finally {
    fs.writeFileSync(out + '/rows.json', JSON.stringify(report, null, 2))
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
