// Same DOCX bytes through both editors. Real parser, executor, undo/redo and saver.
// There is no conversation host in this probe. UI tests consume cases.cjs separately.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { bundle } = require('../../paired-tools.cjs')
const cases = require('./cases.cjs')
const sha = (b) => createHash('sha256').update(b).digest('hex')

function modules(root) {
  const local = root.startsWith('src/')
  return [
    'export {buildBlankDocx,parseDocx,saveDocx,readSections} from "@genoffice/docx-engine";',
    'export {blocksToPmDoc,pmDocOptions,pmDocToSavePlan} from "./' + root + '/editor/convert";',
    'export {listRevisionEntries} from "./' + root + '/ai/revision-ops";',
    'export {' +
      (local ? 'readStories' : 'collectHfRevisions,collectNoteRevisions') +
      '} from "./' +
      root +
      '/editor/story-revisions";',
  ].join('')
}

async function exercise({ input, local, name, args }) {
  const app = window.app
  const bytes = Uint8Array.from(atob(input), (c) => c.charCodeAt(0))
  async function open(data) {
    const parsed = await app.parseDocx(data)
    const sections = app.readSections(parsed)
    const editor = new app.Editor({
      extensions: app.editorExtensions,
      content: app.blocksToPmDoc(parsed.blocks, sections, app.pmDocOptions(parsed)),
    })
    function list() {
      if (local)
        return app.readStories({
          doc: { parsed },
          sections: [],
          editor,
          footnotes: parsed.footnotes,
          endnotes: parsed.endnotes,
        })
      return [
        ...app.collectHfRevisions({
          sections: [],
          links: {},
          edits: {},
          docStrips: { header: { paras: parsed.headerParas }, variants: {} },
        }),
        ...app.collectNoteRevisions(editor.state.doc, 'footnote', parsed.footnotes),
      ]
    }
    const entries = () =>
      app
        .listRevisionEntries(editor.state.doc, list())
        .map((r) => [r.author, r.kind, r.text, r.story?.story.kind ?? 'body'])
    return { editor, list, parsed, entries }
  }
  const x = await open(bytes)
  const { editor } = x
  try {
    const before = x.entries()
    const initial = editor.state.doc
    const start = performance.now()
    const res = await app.executeTool(
      editor,
      { name, input: args },
      {},
      undefined,
      undefined,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        storyRevisions: {
          list: x.list,
          apply() {
            throw Error('attempted write to side part')
          },
        },
      },
    )
    const toolMs = performance.now() - start
    if (res.isError) throw Error(res.output)
    const result = { before, output: res.output, toolMs, current: x.entries() }
    if (name === 'read_revisions') {
      if (res.mutated || initial !== editor.state.doc || editor.can().undo())
        throw Error('read mutated')
      return result
    }
    if (!res.mutated || initial.eq(editor.state.doc)) throw Error('no revision applied')
    const applied = editor.state.doc
    if (!editor.commands.undo() || !initial.eq(editor.state.doc)) throw Error('undo mismatch')
    if (!editor.commands.redo() || !applied.eq(editor.state.doc)) throw Error('redo mismatch')
    const save = performance.now()
    const plan = app.pmDocToSavePlan(editor.getJSON(), x.parsed.blocks)
    const saved = await app.saveDocx(x.parsed, plan.saveBlocks)
    result.saveMs = performance.now() - save
    const y = await open(saved)
    try {
      result.reopened = y.entries()
      result.data = btoa(Array.from(saved, (b) => String.fromCharCode(b)).join(''))
      return result
    } finally {
      y.editor.destroy()
    }
  } finally {
    editor.destroy()
  }
}

async function main() {
  fs.mkdirSync('.tmp/revisedesk', { recursive: true })
  const dir = fs.mkdtempSync('.tmp/revisedesk/pair-')
  console.log(dir)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const pages = {}
  const report = {
    scope: 'Offline Chrome editor and ZIP only',
    browser: browser.version(),
    bundles: {},
    scenarios: [],
  }
  try {
    for (const side of ['up', 'local']) {
      const code = await bundle(side === 'local', modules)
      report.bundles[side] = sha(code)
      const page = (pages[side] = await browser.newPage({ offline: true }))
      await page.route('https://fixture.invalid/', (r) =>
        r.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
    }
    const base = await JSZip.loadAsync(
      await pages.up.evaluate(async () => Array.from(await window.app.buildBlankDocx())),
    )
    const xml = await base.file('word/document.xml').async('string')
    base.file(
      'word/document.xml',
      xml.replace(
        '<w:p/>',
        '<w:p><w:r><w:t>left</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>middle</w:t></w:r></w:p><w:p><w:r><w:t>right</w:t></w:r></w:p>',
      ),
    )
    const template = await base.generateAsync({ type: 'nodebuffer' })
    for (const { name, args, seed, verify } of cases) {
      // A registration run may supply the exact archived inputs for all three cases.
      const before = process.argv[2]
        ? fs.readFileSync(require('node:path').join(process.argv[2], name + '.docx.input'))
        : await seed(template)
      fs.writeFileSync(dir + '/' + name + '.docx', before)
      const row = { name, args, input: sha(before) }
      report.scenarios.push(row)
      for (const side of ['up', 'local']) {
        const { data, ...run } = await pages[side].evaluate(exercise, {
          name,
          args,
          input: before.toString('base64'),
          local: side === 'local',
        })
        row[side] = run
        const after = data ? Buffer.from(data, 'base64') : before
        if (data) fs.writeFileSync(dir + '/' + name + '-' + side + '.docx', after)
        await verify({ before, after, side, output: run.output })
        assert.deepEqual(run.reopened ?? run.before, run.current)
        console.log(name, side, run.toolMs, run.saveMs)
      }
      for (const field of ['before', 'current', 'output', 'reopened'])
        assert.deepEqual(row.up[field], row.local[field])
    }
    report.passed = true
  } finally {
    fs.writeFileSync(dir + '/report.json', JSON.stringify(report, null, 2))
    await browser.close()
  }
}
main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
