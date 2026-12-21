// R8-02 renderer check. Run from the prepared DW-001 worktree with
// node tests/dw001-qa/swarm/e2e.cjs. No network, model, disk-save or approval timing.
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')

const text = (text, marks = []) => ({ type: 'text', text, marks })
const picture = (attrs = {}, marks = []) => ({
  type: 'docInlineImage',
  attrs: {
    dataUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
    xml: '<private>do-not-send</private>',
    widthPx: 8,
    heightPx: 8,
    ...attrs,
  },
  marks,
})
const para = (...content) => ({ type: 'docParagraph', content })
const item = (ilvl, ...content) => ({
  type: 'docListItem',
  attrs: { kind: 'ordered', ilvl },
  content,
})
const del = [{ type: 'del', attrs: { author: 'Tester' } }]
const fixture = {
  type: 'doc',
  content: [
    para(text('not in range')),
    para(
      picture(),
      picture({ rule: { color: '888888', width: 10, height: 1 } }),
      picture({}, del),
      text('A & B'),
      picture(),
    ),
    { type: 'docHeading', attrs: { level: 2 }, content: [picture()] },
    item(0, text('Top'), picture()),
    item(1, text('Sub'), picture()),
    item(0, text('Next')),
    para(
      text('Main text '),
      text('Change', [{ type: 'docTextStyle', attrs: { sizeHalfPoints: 30, color: 'ff0000' } }]),
    ),
    para(text('not in range')),
  ],
}
const cases = [
  [1, 1, 0],
  [1, 2, 0],
  [2, 2, 0],
  [3, 5, 0],
  [4, 5, 0],
  [6, 6, 0],
  [1, 1, 5],
  [1, 1, 9999],
  [1, 8, 0],
  [-1, 1, 0],
].map(([startBlockIndex, endBlockIndex, offset]) => ({ startBlockIndex, endBlockIndex, offset }))

function install({ fixture, cases }) {
  const { Editor, editorExtensions, executeTool, undoDepth, redoDepth } = window.app
  const ed = new Editor({ extensions: editorExtensions, content: fixture })
  const fingerprint = () =>
    JSON.stringify([
      ed.getJSON(),
      ed.state.selection.toJSON(),
      undoDepth(ed.state),
      redoDepth(ed.state),
    ])
  const before = fingerprint()
  let updateCount = 0
  ed.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) updateCount++
  })
  // Batch calls to keep timer quantization out of the short reads.
  window.runReads = async (count) => {
    const samples = []
    for (const input of cases) {
      const req = { name: 'read_blocks', input }
      const start = performance.now()
      let result
      const batch = []
      for (let n = 0; n < count; n++) batch.push(await executeTool(ed, req, {}))
      result = batch[0]
      const ms = (performance.now() - start) / count
      const first = JSON.stringify(result)
      if (!first || batch.some(r => JSON.stringify(r) !== first))
        throw Error('unstable read_blocks reply')
      if (result.mutated || updateCount || fingerprint() !== before)
        throw Error('read_blocks changed the document, selection or history')
      samples.push({ result, ms })
    }
    return samples
  }
}

async function main() {
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const hash = (s) => createHash('sha256').update(s).digest('hex')
  const report = {
    browser: browser.version(),
    fixture: hash(JSON.stringify(fixture)),
    cases,
    timing: 'ms per executeTool, one initial call and 10 alternating batches of 50 per case',
    requests: [],
    sides: {},
  }
  try {
    const pages = {}
    for (const [key, isLocal] of [
      ['upstream', false],
      ['local', true],
    ]) {
      const page = (pages[key] = await browser.newPage({ offline: true, locale: 'zh-CN' }))
      await page.route('**/*', (route) => {
        report.requests.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><body></body>',
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      const code = await bundle(
        isLocal,
        () => "export {undoDepth,redoDepth} from '@tiptap/pm/history'",
      )
      await page.addScriptTag({ content: code })
      await page.evaluate(install, { fixture, cases })
      report.sides[key] = { bundle: hash(code), batches: [] }
    }
    for (let i = 0; i <= 10; i++) {
      for (const key of i % 2 ? ['local', 'upstream'] : ['upstream', 'local']) {
        const row = report.sides[key]
        const samples = await pages[key].evaluate((count) => window.runReads(count), i ? 50 : 1)
        const results = samples.map((x) => x.result)
        if (!i) {
          row.first = samples.map((x) => x.ms)
          row.results = results
        } else {
          assert.deepEqual(results, row.results, key + ' unstable')
          row.batches.push(samples.map((x) => x.ms))
        }
      }
    }
    for (const row of Object.values(report.sides)) {
      row.medianMs = cases.map((_, i) => {
        const samples = row.batches.map((b) => b[i]).sort((a, b) => a - b)
        return Number(((samples[4] + samples[5]) / 2).toFixed(5))
      })
    }
    fs.mkdirSync('.tmp/e2e', { recursive: true })
    fs.writeFileSync('.tmp/e2e/read_blocks.json', JSON.stringify(report, null, 2))
    assert.deepEqual(report.requests, [])
    assert.deepEqual(report.sides.local.results, report.sides.upstream.results)
    const rows = report.sides.local.results
    assert.equal(rows[0].output, '<p><img src="doc:1.0">A &amp; B<img src="doc:1.1"></p>')
    assert.equal(rows[2].output, '<h2><img src="doc:2.0"></h2>')
    assert.match(rows[3].output, /doc:3\.0.*<ol><li>Sub<img src="doc:4\.0">/)
    assert.match(rows[5].output, /color:#FF0000;font-size:15pt/)
    for (const r of rows.slice(0, 7)) assert.ok(!r.isError)
    for (const r of rows.slice(7)) assert.ok(r.isError)
    assert.doesNotMatch(JSON.stringify(rows), /not in range|do-not-send|base64|file:\/\//)
    console.log(
      '7 reads, 3 refusals. No writes. Upstream/local ms',
      report.sides.upstream.medianMs,
      report.sides.local.medianMs,
    )
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
