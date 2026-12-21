// Compare real local and pinned GenOffice 0688a850 editor tools. No external requests.
const { bundle } = require('../../paired-tools.cjs')
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  crypto = require('node:crypto')
const { chromium } = require('playwright')
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

async function exercise() {
  const { Editor, editorExtensions, executeTool, undo, redo, parseHtmlFragment } = window.app
  const sample = parseHtmlFragment(
    '<p>İ <strong>TiO</strong>2 2025</p><p>TiO2</p><table><tr><td>TiO2</td><td>TiO</td><td>2</td></tr></table>',
    {},
  )
  const first = sample[0].content.find((n) => n.text === 'TiO')
  first.marks.push({ type: 'docTextStyle', attrs: { color: 'AA0222', sizeHalfPoints: 24 } })
  const samples = [
    [
      'cross-runs-and-cells',
      {
        op: 'findReplace',
        target: { scope: 'document' },
        find: 'tio2',
        replace: 'Oxide',
        matchCase: false,
      },
    ],
    [
      'color-and-size',
      { op: 'setMatchedFont', matchColor: '#aa0222', matchFontSize: 12, italic: true },
    ],
    [
      'default-size',
      { op: 'setMatchedFont', matchFontSize: 'default', matchColor: 'auto', bold: true },
    ],
    [
      'table',
      { op: 'setMatchedFont', text: '2', target: { nodeType: 'table' }, baseline: 'subscript' },
    ],
    [
      'narrow-selection',
      {
        op: 'setMatchedFont',
        matchColor: '#aa0222',
        baseline: 'superscript',
        target: { range: { from: 4, to: 5 } },
      },
    ],
    [
      'bad-scope',
      {
        op: 'findReplace',
        find: 'TiO2',
        replace: 'bad',
        target: { scope: 'footer', blockIndexes: [1] },
      },
    ],
    ['bad-filter', { op: 'setMatchedFont', matchFontSize: 0, bold: true }],
  ]
  const rows = []
  for (const [id, op] of samples) {
    const e = new Editor({
      extensions: editorExtensions,
      content: { type: 'doc', content: sample },
    })
    try {
      const orig = e.state.doc
      const start = performance.now()
      const result = await executeTool(
        e,
        { name: 'apply_ops', input: { ops: [op] } },
        { ordered: null, bullet: null },
      )
      const ms = performance.now() - start
      const doc = e.state.doc
      const runs = []
      doc.descendants((node) => {
        if (!node.isText) return
        const style = node.marks.find((m) => m.type.name === 'docTextStyle')?.attrs
        runs.push([
          node.text,
          node.marks.map((m) => m.type.name),
          style?.vertAlign || '',
          style?.sizeHalfPoints || 0,
          style?.color || '',
        ])
      })
      const restored = undo(e.state, e.view.dispatch) && e.state.doc.eq(orig)
      const redone = restored && redo(e.state, e.view.dispatch) && e.state.doc.eq(doc)
      rows.push({ id, error: !!result.isError, changed: !doc.eq(orig), runs, restored, redone, ms })
    } finally {
      e.destroy()
    }
  }
  return rows
}
async function main() {
  fs.mkdirSync('.tmp/aichar', { recursive: true })
  const dir = fs.mkdtempSync('.tmp/aichar/paired-')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const pages = [],
    reports = []
  try {
    for (const local of [false, true]) {
      const code = await bundle(
        local,
        (r) =>
          "export {undo,redo} from '@tiptap/pm/history';export {parseHtmlFragment} from './" +
          r +
          "/ai/protocol';",
      )
      const page = await browser.newPage({ offline: true })
      await page.route('https://fixture.invalid/', (r) =>
        r.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><body></body>',
          headers: {
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp',
          },
        }),
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      pages.push(page)
      reports.push({ local, bundle: sha(code), times: [] })
    }
    for (let i = 0; i < 10; i++)
      for (const s of i % 2 ? [1, 0] : [0, 1]) {
        const rows = await pages[s].evaluate(exercise)
        const comparable = rows.map(({ ms, ...r }) => r)
        if (i > 0) {
          assert.deepEqual(comparable, reports[s].rows)
          reports[s].times.push(rows.map((r) => r.ms))
        } else reports[s].rows = comparable
      }
    assert.deepEqual(reports[0].rows, reports[1].rows)
    for (const r of reports[1].rows) {
      const pass = !r.id.startsWith('bad')
      assert.equal(r.error, !pass, r.id)
      for (const k of ['changed', 'restored', 'redone']) assert.equal(r[k], pass, r.id)
    }
    const rows = reports[1].rows
    assert.equal(rows[0].runs.map((r) => r[0]).join(''), 'İ Oxide 2025OxideOxideTiO2')
    assert.deepEqual(
      rows[1].runs.filter((r) => r[1].includes('italic')).map((r) => r[0]),
      ['TiO'],
    )
    assert.deepEqual(
      rows[3].runs.filter((r) => r[2] === 'subscript').map((r) => r[0]),
      ['2', '2'],
    )
    assert.deepEqual(
      rows[4].runs.filter((r) => r[2] === 'superscript').map((r) => r[0]),
      ['i'],
    )
    console.log(dir)
    for (const [i, row] of rows.entries())
      console.log(
        row.id,
        ...reports.map((s) =>
          s.times
            .map((t) => t[i])
            .sort((a, b) => a - b)[4]
            .toFixed(3),
        ),
      )
  } finally {
    fs.writeFileSync(
      dir + '/results.json',
      JSON.stringify({ version: browser.version(), reports }, null, 2),
    )
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
