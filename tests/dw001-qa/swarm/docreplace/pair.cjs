// Run from the isolated project root with node tests/dw001-qa/swarm/docreplace/pair.cjs.
// Browser editor + DOCX engine. Does not substitute for the two desktop drivers.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const [scenario] = require('./cases.cjs')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const base = '.tmp/docreplace'
fs.mkdirSync(base, { recursive: true })
const dir = fs.mkdtempSync(base + '/pair-')
const put = (file, bytes) => fs.writeFileSync(dir + '/' + file, bytes, { flag: 'wx' })
console.log(dir)
async function generate(page) {
  const raw = await page.evaluate(async () => Array.from(await window.app.buildBlankDocx()))
  const zip = await JSZip.loadAsync(Buffer.from(raw))
  const entry = 'word/document.xml'
  const body = await zip.file(entry).async('string')
  const paragraphs = ['left', 'middle', 'right']
    .map(
      (word, i) =>
        '<w:p><w:r>' +
        (i === 1 ? '<w:rPr><w:b/><w:bCs/></w:rPr>' : '') +
        '<w:t xml:space="preserve">' +
        word +
        '</w:t></w:r></w:p>',
    )
    .join('')
  zip.file(entry, body.replace(/<w:body>[\s\S]*?(?=<w:sectPr)/, '<w:body>' + paragraphs))
  return scenario.seed(await zip.generateAsync({ type: 'nodebuffer' }))
}
async function exercise({ bytes, args, side }) {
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
  const read = (ed) =>
    a.executeTool(ed, { name: 'read_blocks', input: { startBlockIndex: 1, endBlockIndex: 1 } }, {})
  try {
    const initial = editor.state.doc
    const beforeRead = await read(editor)
    let outside
    if (side === 'local') {
      const wrong = { ...args, html: args.html.replace('doc:1.1', 'doc:0.0') }
      outside = await a.executeTool(editor, { name: 'replace_blocks', input: wrong }, {})
      if (
        !outside.isError ||
        outside.mutated ||
        !outside.output.includes('outside the approved range') ||
        editor.state.doc !== initial ||
        a.undo(editor.state)
      )
        throw Error('outside-range claim or write')
    }
    const t = performance.now()
    const result = await a.executeTool(editor, { name: 'replace_blocks', input: args }, {})
    const elapsed = performance.now() - t
    if (result.isError || !result.mutated) throw Error(JSON.stringify(result))
    const changed = editor.state.doc
    const images = editor.view.dom.querySelectorAll('img[data-inline-image]')
    await Promise.all(Array.from(images, (el) => el.decode()))
    const markers = Array.from(images, (image) => {
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0, 1, 1)
      return Array.from(context.getImageData(0, 0, 1, 1).data)
    })
    if (!a.undo(editor.state, editor.view.dispatch) || !editor.state.doc.eq(initial))
      throw Error('undo mismatch')
    if (!a.redo(editor.state, editor.view.dispatch) || !editor.state.doc.eq(changed))
      throw Error('redo mismatch')
    const plan = a.pmDocToSavePlan(editor.getJSON(), parsed.blocks)
    const out = await a.saveDocx(parsed, plan.saveBlocks)
    const next = await open(out)
    try {
      const reread = await read(next.editor)
      if (beforeRead.isError || reread.isError) throw Error('read failed')
      return {
        bytes: Array.from(out),
        before: beforeRead.output,
        after: reread.output,
        output: result.output,
        markers,
        elapsed,
        outside: outside?.output,
      }
    } finally {
      next.editor.destroy()
    }
  } finally {
    editor.destroy()
  }
}
async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = { browser: browser.version(), network: [] }
  let before
  try {
    for (const side of ['up', 'local']) {
      const page = await browser.newPage({ offline: true })
      await page.route('**/*', (route) => {
        report.network.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      const code = await bundle(side === 'local', (root) =>
        [
          "export { buildBlankDocx, parseDocx, saveDocx } from '@genoffice/docx-engine'",
          "export { blocksToPmDoc, pmDocToSavePlan, pmDocOptions } from './" +
            root +
            "/editor/convert'",
          "export { undo, redo } from '@tiptap/pm/history'",
        ].join(';\n'),
      )
      await page.addScriptTag({ content: code })
      if (!before) {
        before = await generate(page)
        put('before.docx', before)
        report.input = sha(before)
      }
      const { bytes, ...evidence } = await page.evaluate(exercise, {
        bytes: [...before],
        args: scenario.args,
        side,
      })
      const after = Buffer.from(bytes)
      put(side + '.docx', after)
      console.log(side, evidence)
      await scenario.verify({ before, after, side, output: evidence.output })
      assert.match(evidence.before, /doc:1\.0.*doc:1\.1/)
      assert.match(evidence.after, /Revised.*doc:1\.0/)
      assert(!evidence.after.includes('doc:1.1'))
      assert.deepEqual(evidence.markers, [[0, 0, 255, 255]])
      report[side] = { ...evidence, sha: sha(after), bundle: sha(code) }
      await page.close()
    }
    assert.deepEqual(report.network, [])
    for (const key of ['before', 'after', 'output']) assert.equal(report.up[key], report.local[key])
    put('report.json', JSON.stringify(report, null, 2))
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
