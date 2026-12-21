// Same DOCX, real Chrome editors, no provider or network.
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  JSZip = require('jszip')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const [source] = require('../docreplace/cases.cjs')
const path = 'word/document.xml'
const digest = (b) => createHash('sha256').update(b).digest('hex')
async function seed(bytes) {
  let z = await JSZip.loadAsync(bytes)
  const xml = await z.file(path).async('string')
  const p = (t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>'
  z.file(
    path,
    xml.replace(
      /<w:body>[\s\S]*?(?=<w:sectPr)/,
      '<w:body>' + ['left', 'middle', 'right'].map(p).join(''),
    ),
  )
  z = await JSZip.loadAsync(await source.seed(await z.generateAsync({ type: 'nodebuffer' })))
  const doc = await z.file(path).async('string')
  const middle = doc.match(/<w:p><w:r><w:t>middle[\s\S]*?<\/w:p>/)[0]
  const pics = middle.match(/<w:r><w:drawing>[\s\S]*?<\/w:drawing><\/w:r>/g)
  const cells = pics
    .map(
      (pic, k) =>
        '<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="3000"/></w:tcPr><w:p><w:r><w:t>' +
        ['red', 'blue'][k] +
        '</w:t></w:r>' +
        pic +
        '</w:p></w:tc>',
    )
    .join('')
  z.file(
    path,
    doc.replace(
      middle,
      '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid><w:tr>' +
        cells +
        '</w:tr></w:tbl>',
    ),
  )
  return z.generateAsync({ type: 'nodebuffer' })
}
async function exercise({ bytes, local }) {
  const a = window.app
  async function open(raw) {
    const parsed = await a.parseDocx(Uint8Array.from(raw))
    const editor = new a.Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: a.editorExtensions,
      content: a.blocksToPmDoc(parsed.blocks, parsed.sections, a.pmDocOptions(parsed)),
    })
    return { parsed, editor }
  }
  const { parsed, editor } = await open(bytes)
  try {
    const range = { startBlockIndex: 1, endBlockIndex: 1 }
    const read = async (ed) =>
      (await a.executeTool(ed, { name: 'read_blocks', input: range }, {})).output
    const before = await read(editor)
    let mapped = 0
    const exported = a.serializeRangeToHtml(editor, 1, 1, null, () => '/asset/' + mapped++)
    const only = a.buildSelectionOnlyContext(editor, { startIndex: 1, endIndex: 1, isRange: true })
    const initial = editor.state.doc
    if (local) {
      const scope = { startIndex: 1, endIndex: 1, isRange: true }
      const positions = []
      initial.descendants((node, pos) => {
        if (node.type.name === 'docInlineImage') positions.push(pos)
      })
      if (positions.length !== 2) throw Error('fixture')
      const resolver = a.pictureRefs(editor, 1, 1, {
        ...scope,
        from: positions[1],
        to: positions[1] + 1,
      })
      let denied = false
      try {
        resolver.resolve(1, 0)
      } catch {
        denied = true
      }
      if (!denied || !resolver.resolve(1, 1)) throw Error('partial selection outside grant')
      const content = editor.getJSON()
      const row = structuredClone(content.content[1].content[0])
      row.attrs.rowRevision = { kind: 'del', author: 'Test', id: '11' }
      row.content[0].content[0].content[0].text = 'SECRET'
      row.content.reverse()
      content.content[1].content.unshift(row)
      content.content[0].content = [
        { type: 'text', text: 'start' },
        { type: 'text', text: 'SECRET', marks: [{ type: 'del' }] },
        { type: 'text', text: 'end' },
      ]
      const redline = new a.Editor({
        element: document.body.appendChild(document.createElement('div')),
        extensions: a.editorExtensions,
        content,
      })
      try {
        const table = a.buildSelectionOnlyContext(redline, scope)
        const partial = a.buildSelectionOnlyContext(redline, {
          ...scope,
          startIndex: 0,
          endIndex: 0,
          from: 2,
          to: 14,
        })
        const all = a.buildDocumentContext(redline)
        if (
          !redline.state.doc.textContent.includes('SECRET') ||
          /SECRET|data:image/.test(table + partial + all)
        )
          throw Error('withheld content')
        if (
          !partial.includes('<sel>tarten</sel>') ||
          !table.includes('red<img src="doc:1.0">') ||
          table.includes('doc:1.2')
        )
          throw Error('projection ' + partial + ' ' + table)
        const source = a.pictureRefs(editor, 1, 1),
          filtered = a.pictureRefs(redline, 1, 1)
        for (const i of [0, 1])
          if (JSON.stringify(source.resolve(1, i)) !== JSON.stringify(filtered.resolve(1, i)))
            throw Error('wrong picture')
        if (filtered.resolve(1, 2)) throw Error('deleted picture')
      } finally {
        redline.destroy()
      }
      for (const ref of ['doc:2.0', 'doc:1.7', 'doc:invalid', 'https://fixture.invalid/img.png']) {
        const fail = await a.executeTool(
          editor,
          { name: 'replace_blocks', input: { ...range, html: before.replace('doc:1.0', ref) } },
          {},
        )
        if (!fail.isError || editor.state.doc !== initial) throw Error('unsafe reference ' + ref)
      }
    }
    const t = performance.now()
    const edit = await a.executeTool(
      editor,
      {
        name: 'replace_blocks',
        input: { ...range, html: before.replace('red', 'control').replace('blue', 'sample') },
      },
      {},
    )
    const elapsed = performance.now() - t
    if (edit.isError) throw Error(edit.output)
    const after = await read(editor),
      changed = editor.state.doc
    if (!a.undo(editor.state, editor.view.dispatch) || !editor.state.doc.eq(initial))
      throw Error('undo mismatch')
    if (!a.redo(editor.state, editor.view.dispatch) || !editor.state.doc.eq(changed))
      throw Error('redo mismatch')
    const plan = a.pmDocToSavePlan(editor.getJSON(), parsed.blocks)
    const saved = await a.saveDocx(parsed, plan.saveBlocks)
    const next = await open(saved)
    try {
      const reopened = await read(next.editor)
      return {
        before,
        after,
        reopened,
        only,
        exported,
        elapsed,
        output: edit.output,
        bytes: Array.from(saved),
      }
    } finally {
      next.editor.destroy()
    }
  } finally {
    editor.destroy()
  }
}
async function main() {
  fs.mkdirSync('.tmp/airead', { recursive: true })
  const dir = fs.mkdtempSync('.tmp/airead/pair-')
  const save = (f, b) => fs.writeFileSync(dir + '/' + f, b, { flag: 'wx' })
  console.log(dir)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = { browser: browser.version() }
  let input
  try {
    for (const local of [false, true]) {
      const side = local ? 'local' : 'up'
      const page = await browser.newPage({ offline: true })
      await page.route('**/*', (route) => route.abort())
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      const code = await bundle(local, (r) =>
        [
          "export {buildBlankDocx,parseDocx,saveDocx} from '@genoffice/docx-engine'",
          "export {blocksToPmDoc,pmDocToSavePlan,pmDocOptions} from './" + r + "/editor/convert'",
          'export {serializeRangeToHtml,buildSelectionOnlyContext' +
            (local ? ',pictureRefs,buildDocumentContext' : '') +
            "} from './" +
            r +
            "/ai/protocol'",
          "export {undo,redo} from '@tiptap/pm/history'",
        ].join(';\n'),
      )
      await page.addScriptTag({ content: code })
      if (!input) {
        input = await seed(
          Buffer.from(
            await page.evaluate(async () => Array.from(await window.app.buildBlankDocx())),
          ),
        )
        save('input.docx', input)
        report.input = digest(input)
      }
      const { bytes, ...info } = await page.evaluate(exercise, { bytes: Array.from(input), local })
      const out = Buffer.from(bytes)
      save(side + '.docx', out)
      const z = await JSZip.loadAsync(out, { checkCRC32: true })
      const xml = await z.file(path).async('string')
      const ids = Array.from(xml.matchAll(/r:embed="(rMarker\d+)"/g), (m) => m[1])
      report[side] = { ...info, ids, sha: digest(out) }
      console.log(side, info.before, info.reopened, ids)
      assert(!/left|right|data:image/.test(info.only))
      assert.match(info.reopened, /control[\s\S]*sample/)
      assert.equal(info.after, info.reopened)
      assert.match(info.exported, /asset\/0[\s\S]*asset\/1/)
      if (local) {
        assert.equal(info.exported, report.up.exported)
        assert.match(info.reopened, /doc:1\.0[\s\S]*doc:1\.1/)
        assert.deepEqual(ids, ['rMarker1', 'rMarker2'])
        assert(!/deleted/.test(info.output))
        const orig = await JSZip.loadAsync(input)
        for (const f of orig.file(/^word\/media\//))
          assert.deepEqual(await f.async('nodebuffer'), await z.file(f.name).async('nodebuffer'))
      }
      await page.close()
    }
    report.verified = true
  } finally {
    save('report.json', JSON.stringify(report, null, 2))
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
