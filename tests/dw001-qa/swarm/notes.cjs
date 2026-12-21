// DW-001. From repo root: node tests/dw001-qa/swarm/notes.cjs
// Real GenOffice/Native tools, note store, DOCX parser, writer and editor.
// React state setters are synchronous here. No model, IPC or host approvals.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { bundle } = require('../paired-tools.cjs')
const base = '.tmp/dw001-upstream-0688a850'
const commit = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const output = '.tmp/notes'
const sha = (b) => createHash('sha256').update(b).digest('hex')

function extraEntry(r) {
  const src = fs.readFileSync(r + '/App.tsx', 'utf8')
  if (r.startsWith(base)) {
    const original = execFileSync('git', [
      '-C',
      base + '/objects.git',
      'show',
      commit + ':apps/docs/src/renderer/App.tsx',
    ])
    assert.equal(sha(src), sha(original))
  }
  const start = src.indexOf('const aiNotesAccess = useMemo<AiNotesAccess>(() => {')
  const end = src.indexOf('}, [])', start)
  assert(start > 0 && end > start)
  const body = src.slice(src.indexOf('{', start) + 1, end)
  const shim =
    'import { nextNoteId } from "@genoffice/docx-engine";' +
    'import { protectedNoteMarkBlock } from "./' +
    r +
    '/ai/note-ops";' +
    'export function makeAccess(reviewCtxRef: any) {' +
    'const aiNotesMirror: any = { current: { footnote: null, endnote: null } };' +
    body +
    '}'
  return (
    require('esbuild').transformSync(shim, { loader: 'ts' }).code +
    'export { parseDocx, saveDocx, readSections } from "@genoffice/docx-engine";' +
    'export { pmDocOptions, blocksToPmDoc, pmDocToSavePlan } from "./' +
    r +
    '/editor/convert";'
  )
}

async function runBatch({ data, actions }) {
  const api = window.app
  const start = performance.now()
  const parsed = await api.parseDocx(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)))
  const editor = new api.Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: api.editorExtensions,
    content: api.blocksToPmDoc(parsed.blocks, api.readSections(parsed), api.pmDocOptions(parsed)),
  })
  try {
    const ctx = {
      editor,
      doc: { parsed },
      footnotes: parsed.footnotes,
      endnotes: parsed.endnotes,
      dirty: false,
      setFootnotes(v) {
        ctx.footnotes = v
      },
      setEndnotes(v) {
        ctx.endnotes = v
      },
      setNotesDirty(v) {
        ctx.dirty = v
      },
    }
    const notes = api.makeAccess({ current: ctx })
    function snapshot() {
      return {
        refs: [...editor.view.dom.querySelectorAll('sup[data-note-ref]')].map((el) => [
          el.dataset.noteKind,
          el.dataset.noteRef,
          el.textContent,
        ]),
        notes: ['footnote', 'endnote'].flatMap((kind) =>
          notes.list(kind).map((n) => [kind, n.id, n.text]),
        ),
        dirty: ctx.dirty,
      }
    }
    const timings = { open: performance.now() - start, commands: [] }
    const before = snapshot()
    const steps = []
    for (const [name, input] of actions) {
      const time = performance.now()
      const result = await api.executeTool(
        editor,
        { id: 'op-' + steps.length, name, input },
        {},
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        notes,
      )
      timings.commands.push({ name, ms: performance.now() - time })
      steps.push({
        name,
        output: result.output,
        isError: Boolean(result.isError),
        mutated: result.mutated,
        ...snapshot(),
      })
    }
    let saved
    if (ctx.dirty) {
      const time = performance.now()
      const plan = api.pmDocToSavePlan(editor.getJSON(), parsed.blocks)
      const bytes = await api.saveDocx(parsed, plan.saveBlocks, {
        footnotes: ctx.footnotes,
        endnotes: ctx.endnotes,
      })
      timings.save = performance.now() - time
      saved = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))
    }
    return { before, steps, timings, saved }
  } finally {
    const host = editor.view.dom.parentNode
    editor.destroy()
    host?.remove()
  }
}

async function variants(baseBytes) {
  const doc = 'word/document.xml'
  const foot = 'word/footnotes.xml'
  const zip = await JSZip.loadAsync(baseBytes)
  const get = (name) => zip.file(name).async('string')
  const body = await get(doc)
  // An extra citation of footnote 1 must not advance the number of footnote 2.
  zip.file(doc, body.replace('</w:p>', '<w:r><w:footnoteReference w:id="1"/></w:r></w:p>'))
  const repeated = await zip.generateAsync({ type: 'base64' })
  zip.file(doc, body)
  const source = await get(foot)
  // Deleting the highest id and inserting a new note in the same turn reuses
  // the identifier. None of the old note's hyperlink metadata may be inherited.
  zip.file(
    foot,
    source.replace(
      '>Foot A</w:t></w:r>',
      '>Foot A</w:t></w:r><w:hyperlink w:anchor="obsolete"><w:r><w:t>old</w:t></w:r></w:hyperlink>',
    ),
  )
  const reused = await zip.generateAsync({ type: 'base64' })
  assert.notEqual(await get(foot), source)
  zip.file(
    foot,
    source.replace(
      '</w:p></w:footnote></w:footnotes>',
      '</w:p><w:p w:rsidR="08401433"/><w:p><w:r><w:t>last</w:t></w:r></w:p></w:footnote></w:footnotes>',
    ),
  )
  const empty = await zip.generateAsync({ type: 'base64' })
  assert.notEqual(await get(foot), source)
  return { repeated, reused, empty }
}

async function makeFixture() {
  const zip = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/shared/cross.docx'))
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  zip.file(
    'word/document.xml',
    '<w:document xmlns:w="' +
      word +
      '"><w:body>' +
      '<w:p><w:r><w:t>First</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
      '<w:p><w:r><w:t>Second</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>' +
      '<w:p><w:r><w:t>Third</w:t></w:r></w:p><w:sectPr/></w:body></w:document>',
  )
  let types = await zip.file('[Content_Types].xml').async('string')
  let rels = await zip.file('word/_rels/document.xml.rels').async('string')
  for (const kind of ['footnote', 'endnote']) {
    const part = kind + 's.xml'
    const text = kind === 'footnote' ? 'Foot A' : 'End A'
    zip.file(
      'word/' + part,
      '<w:' +
        kind +
        's xmlns:w="' +
        word +
        '">' +
        '<w:' +
        kind +
        ' w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:' +
        kind +
        '>' +
        '<w:' +
        kind +
        ' w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:' +
        kind +
        '>' +
        '<w:' +
        kind +
        ' w:id="1"><w:p><w:r><w:' +
        kind +
        'Ref/></w:r><w:r><w:t>' +
        text +
        '</w:t></w:r></w:p></w:' +
        kind +
        '></w:' +
        kind +
        's>',
    )
    types = types.replace(
      '</Types>',
      '<Override PartName="/word/' +
        part +
        '" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
        kind +
        's+xml"/></Types>',
    )
    rels = rels.replace(
      '</Relationships>',
      '<Relationship Id="rId-' +
        kind +
        '" Type="' +
        office +
        '/' +
        kind +
        's" Target="' +
        part +
        '"/></Relationships>',
    )
  }
  assert(rels.includes('rId-footnote'))
  zip.file('[Content_Types].xml', types)
  zip.file('word/_rels/document.xml.rels', rels)
  return zip.generateAsync({ type: 'nodebuffer' })
}

async function main() {
  fs.mkdirSync(output, { recursive: true })
  const fixture = await makeFixture()
  const cases = await variants(fixture)
  const read = ['read_notes', {}]
  const del = ['delete_note', { kind: 'footnote', id: '1' }]
  const foot = ['insert_footnote', { blockIndex: 2, afterText: 'Third', text: 'Foot B' }]
  const end = ['insert_endnote', { blockIndex: 2, text: 'End B' }]
  const normal = fixture.toString('base64')
  const tasks = {
    regular: [normal, [read, foot, end, read, del, read]],
    repeated: [cases.repeated, [foot, read]],
    reuse: [cases.reused, [del, foot, read]],
    empty: [cases.empty, [read]],
    rejected: [
      normal,
      [
        ['insert_footnote', { blockIndex: 20, text: 'bad' }],
        ['insert_endnote', { blockIndex: 0, afterText: 'absent', text: 'bad' }],
        ['delete_note', { kind: 'footnote', id: 'missing' }],
      ],
    ],
  }
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = { commit, browser: browser.version(), inputSha256: sha(fixture), results: {} }
  const samples = []
  try {
    for (const side of ['upstream', 'local']) {
      const page = await browser.newPage({ offline: true })
      await page.route('https://fixture.invalid/', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
      )
      await page.goto('https://fixture.invalid/')
      const code = await bundle(side === 'local', extraEntry)
      await page.addScriptTag({ content: code })
      const result = (report.results[side] = {})
      for (const [key, [data, actions]] of Object.entries(tasks)) {
        const { before, steps, timings, saved } = await page.evaluate(runBatch, { data, actions })
        samples.push({ side, key, timings })
        const item = (result[key] = { before, steps })
        if (saved) {
          const bytes = Buffer.from(saved, 'base64')
          fs.writeFileSync(path.join(output, side + '-' + key + '.docx'), bytes)
          const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
          const xml = await zip.file('word/document.xml').async('string')
          item.marks = [
            ...xml.matchAll(/<w:(footnote|endnote)Reference\b[^>]*w:id="([^"]+)"/g),
          ].map((m) => m.slice(1))
          item.footnotes = await zip.file('word/footnotes.xml').async('string')
          item.endnotes = await zip.file('word/endnotes.xml').async('string')
          const reopened = await page.evaluate(runBatch, { data: saved, actions: [read] })
          item.reopened = reopened.steps[0]
        }
      }
      for (let i = 0; i < 5; i++) {
        const [data, actions] = tasks.regular
        const { timings } = await page.evaluate(runBatch, { data, actions })
        samples.push({ side, key: 'warm', timings })
      }
      await page.close()
    }
  } finally {
    await browser.close()
    fs.writeFileSync(output + '/results.json', JSON.stringify({ ...report, samples }, null, 2))
  }
  for (const [side, r] of Object.entries(report.results)) {
    console.log(
      side,
      r.regular.reopened?.output,
      r.repeated.steps[0].refs,
      r.reuse.footnotes.includes('obsolete'),
      r.empty.before.notes,
    )
    const timed = samples.filter((t) => t.side === side && t.key === 'warm').map((t) => t.timings)
    const range = (values) => [Math.min(...values), Math.max(...values)]
    console.log('ms, n=5', {
      open: range(timed.map((t) => t.open)),
      save: range(timed.map((t) => t.save)),
      commands: range(timed.map((t) => t.commands.reduce((acc, x) => acc + x.ms, 0))),
    })
  }
  const { upstream, local } = report.results
  for (const r of [upstream, local]) {
    assert(r.rejected.steps.every((s) => s.isError && !s.dirty && !s.mutated))
    assert(!r.rejected.reopened)
    assert.deepEqual(
      r.regular.steps.map((s) => s.mutated),
      [false, true, true, false, true, false],
    )
    assert(r.regular.steps.every((s) => !s.isError))
    assert.deepEqual(r.regular.marks, [
      ['endnote', '1'],
      ['footnote', '2'],
      ['endnote', '2'],
    ])
    assert.deepEqual(r.regular.reopened.notes, [
      ['footnote', '2', 'Foot B'],
      ['endnote', '1', 'End A'],
      ['endnote', '2', 'End B'],
    ])
    assert.deepEqual(r.regular.reopened.refs, [
      ['endnote', '1', 'i'],
      ['footnote', '2', '1'],
      ['endnote', '2', 'ii'],
    ])
    assert.deepEqual(
      r.repeated.steps[0].refs.filter((m) => m[0] === 'footnote').map((m) => m[2]),
      ['1', '1', '2'],
    )
    assert(!r.reuse.footnotes.includes('obsolete'))
    assert.deepEqual(r.reuse.reopened.notes, [
      ['footnote', '1', 'Foot B'],
      ['endnote', '1', 'End A'],
    ])
    assert.equal(r.empty.before.notes[0][2], 'Foot A\n\nlast')
  }
  // Local save preserves the unchanged sibling, whereas GenOffice adds an XML declaration.
  const originalEnd = await (await JSZip.loadAsync(fixture))
    .file('word/endnotes.xml')
    .async('string')
  const normalized = structuredClone(upstream)
  for (const key of ['repeated', 'reuse']) {
    assert.equal(local[key].endnotes, originalEnd)
    assert.equal(
      upstream[key].endnotes,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' + originalEnd,
    )
    normalized[key].endnotes = originalEnd
  }
  assert.deepEqual(local, normalized)
  console.log('All paired note checks passed.')
}
module.exports = { makeFixture, variants }
if (require.main === module)
  main().catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
