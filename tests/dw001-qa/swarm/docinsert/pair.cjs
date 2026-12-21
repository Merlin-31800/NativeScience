// After node ../trycases.cjs docinsert run:
// node tests/dw001-qa/swarm/docinsert/pair.cjs .tmp/trycases/run-XXXXXX
// Offline editors and registration evidence only. This does not exercise the desktop UI.
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  { chromium } = require('playwright'),
  { bundle } = require('../../paired-tools.cjs'),
  [s] = require('./cases.cjs'),
  JSZip = require('jszip')
const source = process.argv[2] + '/insert_content.docx'
const input = fs.readFileSync(source + '.input')
const registered = fs.readFileSync(source)
const sha = (bytes) => require('node:crypto').createHash('sha256').update(bytes).digest('hex')
const receipt = JSON.parse(fs.readFileSync(process.argv[2] + '/report.json', 'utf8')).find(
  (row) => row.name === s.name,
)
assert(receipt.passed)
assert.equal(receipt.before, sha(input))
assert.equal(receipt.after, sha(registered))
fs.mkdirSync('.tmp/docinsert', { recursive: true })
const base = fs.mkdtempSync('.tmp/docinsert/pair-')
console.log(base)
;(async () => {
  await s.verify({ before: input, after: registered, output: receipt.output, side: 'local' })
  const expectedXML = await (await JSZip.loadAsync(registered))
    .file('word/document.xml')
    .async('string')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const reports = []
    for (const side of ['up', 'local']) {
      const js = await bundle(
        side === 'local',
        (r) => `export { parseDocx, saveDocx, readSections } from '@genoffice/docx-engine'
   export {pmDocOptions,blocksToPmDoc,pmDocToSavePlan} from './${r}/editor/convert'`,
      )
      const page = await browser.newPage({ offline: true })
      await page.route('**/*', (r) => r.abort())
      await page.route(
        'https://fixture.invalid/',
        (r) => r.fulfill({ body: '<!doctype html><body>', contentType: 'text/html' }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: js })
      const result = await page.evaluate(
        async ({ bytes, name, args }) => {
          const a = window.app
          const open = async (b) => {
            const parsed = await a.parseDocx(b)
            const editor = new a.Editor({
              extensions: a.editorExtensions,
              content: a.blocksToPmDoc(
                parsed.blocks,
                a.readSections(parsed),
                a.pmDocOptions(parsed),
              ),
            })
            return { editor, parsed }
          }
          const { editor, parsed } = await open(Uint8Array.from(bytes))
          a.markDocSeen(editor)
          const start = performance.now()
          const result = await a.executeTool(editor, { name, input: args }, {})
          const toolMs = performance.now() - start
          const plan = a.pmDocToSavePlan(editor.getJSON(), parsed.blocks)
          const body = await a.saveDocx(parsed, plan.saveBlocks)
          const ms = performance.now() - start
          const blocks = (ed) => ed.state.doc.content.content.map((n) => n.textContent)
          const applied = blocks(editor)
          const undo = editor.commands.undo() && blocks(editor)
          const redo = editor.commands.redo() && blocks(editor)
          editor.destroy()
          const { editor: other } = await open(body)
          const reopened = blocks(other)
          other.destroy()
          return { raw: Array.from(body), result, toolMs, ms, applied, undo, redo, reopened }
        },
        { bytes: Array.from(input), name: s.name, args: s.args },
      )
      await page.close()
      const { raw, ...row } = result,
        after = Buffer.from(raw)
      fs.writeFileSync(base + '/' + side + '.docx', after)
      reports.push({ side, ...row })
      console.log(side, row)
      const verify = (bytes) =>
        s.verify({ before: input, after: bytes, output: row.result.output, side })
      await verify(after)
      assert.equal(row.result.mutated, true)
      assert.deepEqual(row.applied, ['left', 'B\t42', 'middle', 'right'])
      assert.deepEqual(row.undo, ['left', 'middle', 'right'])
      assert.deepEqual(row.redo, row.applied)
      assert.deepEqual(row.reopened, row.applied)
      await assert.rejects(verify(input))
      const zip = await JSZip.loadAsync(after)
      const xml = await zip.file('word/document.xml').async('string')
      assert.equal(xml, expectedXML)
      for (const substitute of [
        xml.replace('<w:tab/>', '<w:t> </w:t>'),
        xml.replace('<w:i/>', ''),
        xml.replace('middle', 'edited'),
      ]) {
        assert.notEqual(xml, substitute)
        zip.file('word/document.xml', substitute)
        await assert.rejects(verify(await zip.generateAsync({ type: 'nodebuffer' })))
      }
    }
    assert.deepEqual(reports[0].result, reports[1].result)
    fs.writeFileSync(
      base + '/report.json',
      JSON.stringify({ receipt, reports, xmlSha: sha(expectedXML) }, null, 2),
    )
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
