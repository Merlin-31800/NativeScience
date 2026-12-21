// Run from nexus-agent-main. Compare the actual command, table DOM and pagination in Chromium.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { chromium } = require('playwright')
const { bundle } = require('./paired-tools.cjs')

function extraEntry(r) {
  return `
    export { CellSelection } from '@tiptap/pm/tables'
    export { undo, redo } from '@tiptap/pm/history'
    export { repeatHeaderState, toggleRepeatHeaderRows } from './${r}/editor/table-properties'
    export { sliceWithLineSplit, outerTableRows } from './${r}/pagination-lines'
  `
}

function exercise({ initiallyOn, count }) {
  const api = window.app
  const ed = new api.Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: api.editorExtensions,
    content: {
      type: 'doc',
      content: [{
        type: 'docTable', attrs: { docxIndex: 0 },
        content: Array.from({ length: 14 }, (_, i) => ({
          type: 'docTableRow', attrs: { repeatHeader: initiallyOn && i < count },
          content: [{
            type: 'docTableCell',
            content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'R' + i }] }],
          }],
        })),
      }],
    },
  })
  try {
    const { view } = ed
    const el = view.dom.querySelector('table')
    const cellPos = []
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'docTableCell') cellPos.push(pos)
    })
    const selection = api.CellSelection.create(view.state.doc, cellPos[0], cellPos[count - 1])
    view.dispatch(view.state.tr.setSelection(selection))
    const baseText = view.state.doc.textContent
    const metaOf = () => ({
      tableRowFlags: cellPos.map((_, i) => ({ isHeader: initiallyOn && i < count, cantSplit: true })),
    })
    function sample() {
      if (el !== view.dom.querySelector('table')) throw Error('table DOM identity changed')
      if (view.state.doc.textContent !== baseText) throw Error('table contents changed')
      const height = el.getBoundingClientRect().height
      const block = { el, height, top: 0, section: 0, docxIndex: 0, isTable: true }
      const geom = { contentHeight: 144, contentWidth: 320, forceBreak: false }
      const slices = api.sliceWithLineSplit([block], [geom], height, 1, metaOf)
      const domRows = api.outerTableRows(el)
      return {
        active: api.repeatHeaderState(view.state).active,
        dom: domRows.filter(row => row.dataset.repeatHeader === '1').length,
        measured: block.tableRows.filter(row => row.isHeader).length,
        pages: slices.map(s => [s.start, s.end, s.repeatHeader?.height ?? 0]),
      }
    }
    const samples = [sample()]
    for (const command of [api.toggleRepeatHeaderRows(), api.undo, api.redo, api.toggleRepeatHeaderRows()]) {
      if (!command(view.state, view.dispatch)) throw Error('command refused')
      samples.push(sample())
    }
    return samples
  } finally { ed.destroy() }
}

async function main() {
  const browser = await chromium.launch({ headless: true,
    ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) })
  try {
    const cases = [1, 2].flatMap(count => [false, true].map(initiallyOn => ({ initiallyOn, count })))
    const results = {}
    for (const name of ['upstream', 'local']) {
      const page = await browser.newPage({ offline: true })
      await page.route('https://fixture.invalid/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
      await page.goto('https://fixture.invalid/')
      await page.setContent('<style>table{width:320px;border-spacing:0}tr{height:24px}td,p{margin:0;padding:0;line-height:16px}</style><body></body>')
      await page.addScriptTag({ content: await bundle(name === 'local', extraEntry) })
      results[name] = []
      for (const c of cases) {
        const samples = await page.evaluate(exercise, c)
        console.log(name, c, samples.map(s => s.measured), samples.map(s => s.pages[1]?.[2]))
        results[name].push(samples)
      }
      await page.close()
    }
    fs.writeFileSync('.tmp/dw001-paired/repeat-header.json', JSON.stringify({ browser: browser.version(), cases, results }, null, 2))
    for (const [i, { initiallyOn, count }] of cases.entries()) {
      for (const [j, s] of results.upstream[i].entries()) {
        const on = initiallyOn !== (j % 2 === 1)
        assert.equal(s.active, on)
        assert.equal(s.dom, on ? count : 0)
        assert.equal(s.measured, s.dom)
        assert.ok(s.pages.length >= 3)
        assert.ok(s.pages.slice(1).every(([, , h]) => h === s.dom * 24))
      }
      assert.deepEqual(results.local[i], results.upstream[i])
    }
  } finally { await browser.close() }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
