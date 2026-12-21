// node tests/dw001-qa/swarm/ops.cjs
// Real editor and DOCX engine in offline Chrome. No model, approval bridge, app shell or OS file dialogs.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { bundle } = require('../paired-tools.cjs')
const path = '.tmp/ops'
const hash = value => createHash('sha256').update(value).digest('hex')
const extra = r =>
  "export { blocksToPmDoc,pmDocToSavePlan,pmDocOptions } from './" + r + "/editor/convert';" +
  "export { parseDocx,saveDocx } from '@genoffice/docx-engine';" +
  "export { undo,redo,undoDepth } from '@tiptap/pm/history'"

const left = '<w:p><w:r><w:t>Left</w:t></w:r></w:p>'
const right = '<w:p><w:r><w:t>Right</w:t></w:r></w:p>'
async function fixture(toc = false) {
  const zip = new JSZip()
  const put = (name, xml) => zip.file(name, xml, { date: new Date('2000-01-01T00:00:00Z') })
  put('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  put('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  put('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    left + '<w:p><w:pPr>' + (toc ? '<w:pStyle w:val="TOC1"/>' : '') +
    '<w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs>' +
    '<w:spacing w:lineRule="exact" w:line="440"/></w:pPr>' +
    '<w:r><w:t>Chapter 1</w:t><w:tab/><w:t>12</w:t></w:r></w:p>' + right + '<w:sectPr/></w:body></w:document>')
  return zip.generateAsync({ type: 'nodebuffer' })
}

async function exercise({ bytes, full }) {
  const a = window.app
  const parse = async data => {
    const doc = await a.parseDocx(new Uint8Array(data))
    const content = a.blocksToPmDoc(doc.blocks, doc.sections, a.pmDocOptions(doc))
    return { doc, content }
  }
  const t0 = performance.now()
  const { doc, content } = await parse(bytes)
  const mount = document.body.appendChild(document.createElement('div'))
  const ed = new a.Editor({ element: mount, extensions: a.editorExtensions, content })
  const open = performance.now() - t0
  const ops = fields => ({ op: 'setParagraphFormat', target: { blockIndexes: [1] }, ...fields })
  const exact = { lineSpacing: '30pt', tabs: [{ pos: '1in', align: 'right', leader: 'dot' }] }
  const check = (ok, message) => { if (!ok) throw Error(message) }
  const state = () => {
    const { lineSpacing, lineRawTwips, lineRule, tabStops } = ed.state.doc.child(1).attrs
    return { lineSpacing, lineRawTwips, lineRule, tabs: JSON.parse(tabStops || '[]') }
  }
  const base = ed.state.doc
  const samples = []
  const timing = { open }
  const saved = {}
  async function run(id, fields, { dryRun = false, invalid = false } = {}) {
    const before = ed.state.doc
    const call = { id, name: 'apply_ops', input: { ops: invalid ? [ops(exact), ops(fields)] : [ops(fields)], dryRun } }
    const start = performance.now()
    const result = await a.executeTool(ed, call, { bullet: null, ordered: null })
    timing[id] = performance.now() - start
    check(Boolean(result.isError) === invalid, id + ': ' + result.output)
    if (invalid || dryRun) check(ed.state.doc === before && !result.mutated && !a.undoDepth(ed.state), id + ' wrote data')
    for (const i of [0, 2]) check(ed.state.doc.child(i).eq(base.child(i)), id + ' touched neighbor')
    check(ed.state.doc.textContent === base.textContent, id + ' changed text')
    samples.push({ id, call, result, state: state(), height: ed.view.dom.children[1].style.lineHeight })
    return result
  }
  async function persist(key) {
    const begin = performance.now()
    const plan = a.pmDocToSavePlan(ed.getJSON(), doc.blocks)
    const file = await a.saveDocx(doc, plan.saveBlocks)
    timing[key + 'Save'] = performance.now() - begin
    const then = performance.now()
    const reopened = await parse(file)
    timing[key + 'Reparse'] = performance.now() - then
    check(reopened.content.content[1].type === 'docParagraph', key + ' no longer editable')
    const attrs = reopened.content.content[1].attrs
    saved[key] = { bytes: Array.from(file), attrs: { lineRule: attrs.lineRule, lineRawTwips: attrs.lineRawTwips,
      lineSpacing: attrs.lineSpacing, tabs: JSON.parse(attrs.tabStops || '[]') } }
  }
  try {
    if (full) {
      await run('dryRun', exact, { dryRun: true })
      await run('badHeight', { lineSpacing: '1585pt' }, { invalid: true })
      await run('badLeader', { tabs: [{ pos: 800, leader: 'bad' }] }, { invalid: true })
      await run('badPosition', { tabs: [{ pos: '123abc' }] }, { invalid: true })
    }
    const t = performance.now()
    check((await run('exact', exact)).mutated && a.undoDepth(ed.state) === 1, 'exact not applied')
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    timing.exactTwoRaf = performance.now() - t
    if (full) {
      const changed = ed.state.doc
      await persist('exact')
      check(!(await run('repeat', exact)).mutated && a.undoDepth(ed.state) === 1, 'repeat not idempotent')
      check(a.undo(ed.state, ed.view.dispatch) && base.eq(ed.state.doc), 'undo')
      check(a.redo(ed.state, ed.view.dispatch) && changed.eq(ed.state.doc), 'redo')
    }
    await a.executeTool(ed, { id: 'refresh', name: 'get_document_context', input: {} }, {})
    await run('multiple', { lineSpacing: 1.5, tabs: [] })
    await persist('multiple')
    if (full) {
      await run('reset', { lineSpacing: null, tabs: null })
      await persist('reset')
      const attrs = ed.state.doc.child(1).attrs
      const tabStops = JSON.stringify([{ pos: 40, val: 'right', rel: 'margin' },
        { pos: 120, val: 'decimal', inherited: true }, { pos: 240, val: 'left', inherited: true }])
      ed.view.dispatch(ed.state.tr.setNodeMarkup(ed.state.doc.child(0).nodeSize, undefined, { ...attrs, tabStops }))
      await a.executeTool(ed, { id: 'fresh', name: 'get_document_context', input: {} }, {})
      await run('clearStyle', { tabs: [{ pos: 120, clear: true }, { pos: 800, align: 'decimal' }] })
    }
    return { timing, samples, saved }
  } finally {
    ed.destroy()
    mount.remove()
  }
}

async function main() {
  fs.mkdirSync(path, { recursive: true })
  const input = await fixture()
  fs.writeFileSync(path + '/input.docx', input)
  const toc = await fixture(true)
  const browser = await chromium.launch({ channel: process.env.DW_BROWSER || 'chrome' })
  const report = { chromium: browser.version(), input: hash(input), toc: hash(toc), sides: {}, requests: [], errors: [] }
  const store = () => fs.writeFileSync(path + '/report.json', JSON.stringify(report, null, 2))
  try {
    const pages = {}
    for (const side of ['up', 'local']) {
      const code = await bundle(side === 'local', extra)
      const page = pages[side] = await browser.newPage({ locale: 'zh-CN', offline: true })
      page.on('pageerror', e => report.errors.push(String(e)))
      await page.route('**/*', route => { report.requests.push(route.request().url()); return route.abort() })
      await page.route('https://fixture.invalid/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }), { times: 1 })
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      const protection = await page.evaluate(async bytes => {
        const a = window.app
        const doc = await a.parseDocx(new Uint8Array(bytes))
        const content = a.blocksToPmDoc(doc.blocks, doc.sections, a.pmDocOptions(doc))
        const ed = new a.Editor({ extensions: a.editorExtensions, content })
        try {
          const before = ed.state.doc
          const result = await a.executeTool(ed, { name: 'apply_ops', input: {
            ops: [{ op: 'setParagraphFormat', target: { blockIndexes: [1] }, tabs: [], lineSpacing: 1.5 }],
          } }, {})
          return { type: before.child(1).type.name, label: doc.blocks[1].label, mutated: result.mutated,
            unchanged: before.eq(ed.state.doc) }
        } finally { ed.destroy() }
      }, [...toc])
      report.sides[side] = { hash: hash(code), protection, warm: [] }
      assert.deepEqual(protection, { type: 'docProtected', label: 'TOC entry', mutated: false, unchanged: true })
    }
    for (let i = 0; i <= 10; i++) {
      for (const side of i % 2 === 0 ? ['up', 'local'] : ['local', 'up']) {
        const result = await pages[side].evaluate(exercise, { bytes: [...input], full: i === 0 })
        const record = report.sides[side]
        if (i > 0) {
          record.warm.push(result.timing)
          continue
        }
        for (const [k, saved] of Object.entries(result.saved)) {
          const data = Buffer.from(saved.bytes)
          fs.writeFileSync(path + '/' + side + '-' + k + '.docx', data)
          const zip = await JSZip.loadAsync(data, { checkCRC32: true })
          saved.xml = await zip.file('word/document.xml').async('string')
          delete saved.bytes
        }
        record.first = result
      }
    }
  } finally {
    store()
    await browser.close()
  }
  const { up, local } = report.sides
  assert.deepEqual(report.requests, [])
  assert.deepEqual(report.errors, [])
  assert.deepEqual(local.first.samples, up.first.samples)
  assert.equal(local.first.samples.find(s => s.id === 'exact').height, '30pt')
  assert.deepEqual(local.first.saved, up.first.saved)
  const { exact, multiple, reset } = local.first.saved
  for (const { xml } of Object.values(local.first.saved)) {
    assert.ok(xml.includes(left) && xml.includes(right))
    assert.match(xml, /<w:tab\/>/)
  }
  assert.match(exact.xml, /w:line="600"/)
  assert.match(exact.xml, /w:lineRule="exact"/)
  assert.match(exact.xml, /w:leader="dot"/)
  assert.match(exact.xml, /w:pos="1440"/)
  assert.equal(exact.attrs.lineRawTwips, 600)
  assert.equal(exact.attrs.tabs[0].val, 'right')
  assert.match(multiple.xml, /w:line="360"/)
  assert.match(multiple.xml, /w:lineRule="auto"/)
  assert.equal(multiple.attrs.lineSpacing, 1.5)
  assert.doesNotMatch(multiple.xml, /<w:tabs\b/)
  assert.doesNotMatch(reset.xml, /<w:tabs\b|w:lineRule=|w:line=/)
  assert.deepEqual(local.first.samples.at(-1).state.tabs, [
    { pos: 40, val: 'right', rel: 'margin' }, { pos: 120, val: 'clear' },
    { pos: 240, val: 'left', inherited: true }, { pos: 800, val: 'decimal' },
  ])
  for (const [side, { warm }] of Object.entries(report.sides)) {
    const stats = {}
    for (const k of Object.keys(warm[0])) {
      const ms = warm.map(t => t[k]).sort((a, b) => a - b)
      stats[k] = [ms[0], (ms[4] + ms[5]) / 2, ms.at(-1)].map(x => +x.toFixed(2))
    }
    console.log(side, 'warm [min,median,max] ms', stats)
  }
  report.passed = true
  store()
}
main().catch(e => { console.error(e); process.exitCode = 1 })
