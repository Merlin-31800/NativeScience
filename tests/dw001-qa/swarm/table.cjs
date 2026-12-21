// DW-001. From the worktree root: node tests/dw001-qa/swarm/table.cjs
// This compares renderer tool calls, not the model, IPC or first paint.
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const JSZip = require('jszip')
const digest = data => crypto.createHash('sha256').update(data).digest('hex')
const out = '.tmp/table'
const target = { nodeType: 'table', blockIndexes: [0] }
const range = { row: 1, col: 0, colEnd: 1 }
const fmt = attrs => ({ op: 'setTableCellFormat', target, range, ...attrs })
const line = width => ({ style: 'single', width, color: '#000000' })
const three = [
  fmt({ range: undefined, borders: null }),
  fmt({ range: { row: 0, col: 0, colEnd: 4 }, borders: { top: line(1.5) } }),
  fmt({ range: { row: 1, col: 0, colEnd: 4 }, borders: { bottom: line(0.75) } }),
  fmt({ range: { row: 3, col: 0, colEnd: 4 }, borders: { bottom: line(1.5) } }),
]
const cases = [
  ['three', three],
  ['preview', three, 'dryRun'],
  ['off', [fmt({ borders: { top: null, right: { style: 'none' } } })]],
  ['redraw', [fmt({ borders: null }), fmt({ borders: { bottom: { width: 1 } } })]],
  ['last', [fmt({ range: { row: 3, col: 4 }, fill: '#112233' })]],
  ['limit', [fmt({ width: '35in' })]],
  ['over', [fmt({ width: 50401 })], 'reject'],
  ['over-string', [fmt({ width: '36in' })], 'reject'],
  ['negative', [fmt({ range: { row: -1, col: 1 }, borders: null })], 'reject'],
  ['too-wide', [fmt({ range: { ...range, colEnd: 5 }, borders: null })], 'reject'],
  ['rollback', [fmt({ borders: null }), fmt({ range: { row: 4, col: 0 }, borders: null })], 'reject'],
  ['span-cross', [{ op: 'mergeTableCells', target, range }], 'reject'],
  ['empty-row', [{ op: 'deleteTableColumn', target, col: 1, count: 4 }], 'reject'],
  ['ambiguous', [fmt({ target: { nodeType: 'table' }, borders: null })], 'reject'],
]

async function initialize(encoded) {
  const a = window.app
  const parsed = await a.parseDocx(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)))
  const content = a.blocksToPmDoc(parsed.blocks, parsed.sections, a.pmDocOptions(parsed))
  const make = () => new a.Editor({ extensions: a.editorExtensions, content })
  const run = async ([name, ops, mode], save = false) => {
    const editor = make()
    try {
      const before = editor.state.doc
      const input = { ops, dryRun: mode === 'dryRun' }
      const start = performance.now()
      const result = await a.executeTool(editor, { name: 'apply_ops', input }, {})
      const ms = performance.now() - start
      const after = editor.state.doc
      if (after.childCount !== before.childCount) throw Error('unexpected block count')
      for (let i = 1; i < before.childCount; i++) {
        if (!before.child(i).eq(after.child(i))) throw Error('neighbor changed: ' + name)
      }
      const cells = []
      after.child(0).forEach(row => {
        const r = []
        row.forEach(cell => {
          const { borders, rowspan, colspan, colwidth, fill } = cell.attrs
          r.push({ text: cell.textContent, borders, rowspan, colspan, colwidth, fill })
        })
        cells.push(r)
      })
      let bytes
      if (save) {
        const plan = a.pmDocToSavePlan(after.toJSON(), parsed.blocks)
        bytes = Array.from(await a.saveDocx(parsed, plan.saveBlocks))
      }
      const changed = !before.eq(after)
      if (changed && (!editor.commands.undo() || !before.eq(editor.state.doc))) throw Error('undo: ' + name)
      if (!changed && editor.can().undo()) throw Error('phantom history: ' + name)
      return { name, result, changed, cells, ms, bytes }
    } finally { editor.destroy() }
  }
  window.tableTest = { make, run, parsed }
}

async function selection() {
  const { make, parsed } = window.tableTest
  const a = window.app
  const editor = make()
  try {
    const initial = editor.state.doc
    const source = index => parsed.blocks.find(b => b.docxIndex === index)?.table
    function call(headerRows, dryRun = false) {
      const request = {
        ref: { workspaceId: 'QA', docId: 'Synthetic', generation: 1, sessionId: 'test' },
        requestId: 'table-' + headerRows, command: 'apply_ops',
        target: { kind: 'anchor', anchor: { kind: 'cell', from: 0, to: initial.child(0).nodeSize, storyId: 'body' } },
        args: { dryRun, ops: [{ op: 'setThreeLineTable', headerRows, target: { scope: 'selection' } }] },
      }
      a.validateToolSelection(request, [])
      return a.tablePatch(editor, request, false, source)
    }
    const bad = call(1), preview = call(2, true)
    if (!initial.eq(editor.state.doc) || editor.can().undo()) throw Error('preview mutated document')
    const verified = call(2), again = call(2)
    const after = editor.state.doc
    if (!after.child(1).eq(initial.child(1)) || after.child(0).textContent !== initial.child(0).textContent)
      throw Error('non-target content changed')
    if (!editor.commands.undo() || !editor.state.doc.eq(initial) || !editor.commands.redo() || !editor.state.doc.eq(after))
      throw Error('undo/redo')
    const plan = a.pmDocToSavePlan(after.toJSON(), parsed.blocks)
    const file = await a.saveDocx(parsed, plan.saveBlocks)
    if (!editor.commands.undo() || !editor.state.doc.eq(initial)) throw Error('restore original')
    editor.view.dispatch(editor.state.tr.setNodeAttribute(1, 'rowRevision', { kind: 'del', author: 'Test' }))
    const protectedDoc = editor.state.doc
    if (!protectedDoc.child(0).firstChild.attrs.rowRevision) throw Error('fixture lacks revision')
    let reason
    try { call(2) } catch (e) { reason = e.code ?? e.message }
    if (!protectedDoc.eq(editor.state.doc)) throw Error('revised row changed')
    return { statuses: [bad, preview, verified, again].map(r => [r.status, r.mutated]),
      reason, bytes: Array.from(new Uint8Array(file)) }
  } finally { editor.destroy() }
}

async function header(encoded) {
  const a = window.app
  const parsed = await a.parseDocx(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)))
  const content = a.blocksToPmDoc(parsed.blocks, parsed.sections, a.pmDocOptions(parsed))
  const host = document.body.appendChild(document.createElement('div'))
  const editor = new a.Editor({ element: host, extensions: a.editorExtensions, content })
  try {
    const { view } = editor
    const el = view.dom.querySelector('table')
    const initial = view.state.doc
    const cells = []
    initial.descendants((node, pos) => {
      if (node.type.name === 'docTableCell') cells.push(pos)
    })
    const select = index => view.dispatch(view.state.tr.setSelection(a.CellSelection.create(view.state.doc, cells[index])))
    // First cell spans the first two rows, eighth cell is in the body.
    select(7)
    if (a.toggleRepeatHeaderRows()(view.state, view.dispatch)) throw Error('body treated as header')
    select(0)
    const meta = () => ({ tableRowFlags: Array.from({ length: initial.child(0).childCount }, () => ({ isHeader: false, cantSplit: true })) })
    const sample = () => {
      const height = el.getBoundingClientRect().height
      const block = { el, height, top: 0, section: 0, docxIndex: 0 }
      const pages = a.sliceWithLineSplit([block], [{ contentHeight: 900, contentWidth: 600, forceBreak: false }], height, 1, meta)
      if (!view.state.doc.child(2).eq(initial.child(2)) || view.state.doc.textContent !== initial.textContent)
        throw Error('header changed control table or body')
      return {
        dom: a.outerTableRows(el).filter(r => r.dataset.repeatHeader === '1').length,
        measured: block.tableRows.filter(r => r.isHeader).length,
        pages: pages.map(p => [p.start, p.end, p.repeatHeader?.height ?? 0]),
      }
    }
    const rows = [sample()]
    for (const command of [a.toggleRepeatHeaderRows(), a.undo, a.redo, a.toggleRepeatHeaderRows()]) {
      if (!command(view.state, view.dispatch)) throw Error('header command refused')
      rows.push(sample())
    }
    return rows
  } finally { editor.destroy(); host.remove() }
}

async function main() {
  fs.mkdirSync(out, { recursive: true })
  const raw = fs.readFileSync('tests/dw001-qa/layout/inputs/adjacent.docx')
  const long = fs.readFileSync('tests/dw001-qa/layout/long.docx')
  const browser = await chromium.launch({ channel: process.env.DW_BROWSER || 'chrome', headless: true })
  const report = { input: digest(raw), long: digest(long), chrome: browser.version(), requests: [], errors: [], cases }
  const pages = {}
  try {
    for (const name of ['upstream', 'local']) {
      const local = name === 'local'
      const src = await bundle(local, r => `
        export { CellSelection } from '@tiptap/pm/tables'
        export { undo, redo } from '@tiptap/pm/history'
        export { toggleRepeatHeaderRows } from './${r}/editor/table-properties'
        export { sliceWithLineSplit, outerTableRows } from './${r}/pagination-lines'
        export { parseDocx, saveDocx } from '@genoffice/docx-engine'
        export { blocksToPmDoc, pmDocOptions, pmDocToSavePlan } from './${r}/editor/convert'
        ${local ? "export { tablePatch } from './"+r+"/ai/format-tables'; export { validateToolSelection } from './"+r+"/ai/tool-approval'" : ''}
      `)
      const page = pages[name] = await browser.newPage({ locale: 'zh-CN', offline: true })
      page.on('pageerror', e => report.errors.push(String(e)))
      await page.route('**/*', route => { report.requests.push(route.request().url()); return route.abort() })
      await page.route('https://fixture.invalid/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' }), { times: 1 })
      await page.goto('https://fixture.invalid/')
      await page.addStyleTag({ content: 'table{border-spacing:0}tr{height:32px!important}td,p{margin:0;padding:0;line-height:16px}' })
      await page.addScriptTag({ content: src })
      await page.evaluate(initialize, raw.toString('base64'))
      report[name] = { bundle: digest(src), rows: [], samples: [] }
      report[name].header = await page.evaluate(header, long.toString('base64'))
      for (const c of cases) {
        const row = await page.evaluate(c => window.tableTest.run(c, c[0] === 'three'), c)
        if (row.bytes) {
          const bytes = Buffer.from(row.bytes)
          fs.writeFileSync(out + '/' + name + '.docx', bytes)
          report[name].saved = digest(bytes)
          delete row.bytes
        }
        report[name].rows.push(row)
        console.log(name, row.name, row.result.mutated, row.result.output.slice(0, 70))
      }
    }
    assert.deepEqual(report.local.header, report.upstream.header)
    for (const [i, s] of report.local.header.entries()) {
      assert.equal(s.dom, i % 2 ? 2 : 0)
      assert.equal(s.measured, s.dom)
      assert.ok(s.pages.length >= 3)
      assert.ok(s.pages.slice(1).every(p => p[2] === 32 * s.dom))
    }
    const selected = await pages.local.evaluate(selection)
    const saved = Buffer.from(selected.bytes)
    delete selected.bytes
    report.selection = { ...selected, sha: digest(saved) }
    fs.writeFileSync(out + '/saved.docx', saved)
    const original = await JSZip.loadAsync(raw), written = await JSZip.loadAsync(saved)
    assert.deepEqual(Object.keys(written.files).sort(), Object.keys(original.files).sort())
    for (const part of Object.keys(original.files)) {
      if (part !== 'word/document.xml')
        assert.deepEqual(await original.file(part).async('nodebuffer'), await written.file(part).async('nodebuffer'))
    }
    const xml = await written.file('word/document.xml').async('string')
    const prior = await original.file('word/document.xml').async('string')
    const strip = s => s.replace(/<w:tblBorders>.*?<\/w:tblBorders>|<w:tcBorders>.*?<\/w:tcBorders>/gs, '')
    assert.equal(xml.slice(xml.indexOf('</w:tbl>')), prior.slice(prior.indexOf('</w:tbl>')))
    assert.equal(strip(xml), strip(prior))
    assert.equal((xml.match(/<w:tblHeader\b/g) || []).length, 4)
    // The native border-only path preserves the physical grid. The upstream
    // writer regenerates cells, so compare its neighboring XML separately.
    for (const name of ['local','upstream']) {
      const docx = await JSZip.loadAsync(fs.readFileSync(out + '/' + name + '.docx'))
      const body = await docx.file('word/document.xml').async('string')
      assert.equal(body.slice(body.indexOf('</w:tbl>')), prior.slice(prior.indexOf('</w:tbl>')))
      const first = body.slice(0, body.indexOf('</w:tbl>'))
      report[name].document = {
        grid: [...first.matchAll(/<w:gridCol w:w="(\d+)"/g)].map(m => +m[1]),
        normalStyles: (first.match(/<w:pStyle w:val="Normal"/g) || []).length,
        onlyBordersChanged: strip(body) === strip(prior),
      }
      if (name === 'local') {
        assert.equal(strip(body), strip(prior))
        const edges = s => s.match(/<w:tcBorders>.*?<\/w:tcBorders>/gs)
        assert.deepEqual(edges(body), edges(xml))
      }
    }
    const rows = [...xml.slice(0, xml.indexOf('</w:tbl>')).matchAll(/<w:tr>(.*?)<\/w:tr>/gs)]
    assert.equal(rows.length, 4)
    for (const [i, row] of rows.entries()) {
      const edges = [...row[1].matchAll(/<w:tcBorders>(.*?)<\/w:tcBorders>/gs)]
      assert.equal(edges.length, i === 0 ? 3 : 5)
      for (const [, edge] of edges) {
        assert.match(edge, /<w:left w:val="nil"/)
        assert.match(edge, /<w:right w:val="nil"/)
        assert.match(edge, i === 0 ? /<w:top w:val="single" w:sz="12"/ : /<w:top w:val="nil"/)
        assert.match(edge, i === 3 ? /<w:bottom w:val="single" w:sz="12"/ :
          i === 1 ? /<w:bottom w:val="single" w:sz="6"/ : /<w:bottom w:val="nil"/)
      }
    }
    for (const [i, [name, , mode]] of cases.entries()) {
      const up = report.upstream.rows[i], local = report.local.rows[i]
      assert.equal(!!up.result.isError, mode === 'reject', name)
      assert.equal(up.changed, !mode, name)
      assert.equal(up.result.mutated, up.changed, name)
      assert.deepEqual(local.result, up.result, name)
      assert.deepEqual(local.cells, up.cells, name)
      assert.equal(local.changed, up.changed, name)
    }
    assert.deepEqual(selected.statuses, [['unsupported',false],['preview',false],['verified',true],['already',false]])
    assert.equal(selected.reason, 'PROTECTED')
    const formatted = report.local.rows[0].cells
    assert.equal(formatted[0][0].rowspan, 2)
    assert.equal(formatted[0][0].borders.bottom.szEighths, 6)
    assert.equal(formatted[0][0].borders.left.style, 'nil')
    assert.equal(report.local.rows[3].cells[0][0].borders.bottom.style, 'single')
    assert.equal(report.local.rows[4].cells[3][4].fill, '112233')
    assert.equal(report.local.rows[5].cells[0][0].colwidth[0], 3360)
    for (let i = 0; i < 3; i++) {
      for (const name of ['upstream','local','local','upstream']) {
        const batch = await pages[name].evaluate(async c => {
          const times = []
          for (let j = 0; j < 5; j++) {
            const row = await window.tableTest.run(c)
            if (!row.changed || !row.result.mutated || row.result.isError) throw Error('invalid timing case')
            times.push(row.ms)
          }
          return times
        }, cases[0])
        report[name].samples.push(...batch)
      }
    }
    for (const name of ['upstream', 'local']) {
      const times = report[name].samples.slice().sort((a,b) => a-b)
      console.log(name, 'n/min/median/p95/max ms', times.length, times[0], (times[14]+times[15])/2, times[28], times[29])
    }
    assert.deepEqual(report.errors, [])
    assert.deepEqual(report.requests, [])
    report.pass = true
  } finally {
    await browser.close()
    fs.writeFileSync(out + '/results.json', JSON.stringify(report, null, 2))
  }
}
main().catch(e => { console.error(String(e.stack).slice(0, 750)); process.exitCode = 1 })
