// Compare the fixed GenOffice note editor and OOXML writer against local code.
// From repo root: node tests/dw001-qa/paired-notes.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const esbuild = require('esbuild')
const vm = require('node:vm')
const upstream = '.tmp/dw001-upstream-0688a850/source'
const hashes = new Map(
  fs
    .readFileSync(upstream + '.sha256', 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => [upstream + '/' + line.slice(66), line.slice(0, 64)]),
)
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

function run(local) {
  const root = local ? 'src' : upstream
  const renderer = local ? 'src/renderer/src/components/word' : upstream + '/apps/docs/src/renderer'
  // Only the pure note functions are needed. The upstream renderer imports
  // layout data and hyphen dictionaries outside the frozen source subset.
  const source = renderer + '/ai/note-ops.ts'
  const raw = fs.readFileSync(source)
  if (!local) assert.equal(sha(raw), hashes.get(source))
  const code = raw.toString().replaceAll('\r\n', '\n')
  const start = code.indexOf('function occurrences(')
  const end = code.indexOf('export interface NoteAnchor')
  assert(start >= 0 && end > start)
  const alias = {}
  for (const p of fs.readdirSync(root + '/packages')) {
    alias['@genoffice/' + p] = path.resolve(root, 'packages', p, local ? '.' : 'src')
  }
  const { outputFiles, metafile } = esbuild.buildSync({
    write: false,
    alias,
    stdin: {
      loader: 'ts',
      contents:
        code.slice(start, end) + "export {buildNotesXml} from '@genoffice/docx-engine/notes';",
      resolveDir: process.cwd(),
    },
    bundle: true,
    metafile: true,
    format: 'iife',
    globalName: 'notesTest',
    platform: 'browser',
    logLevel: 'silent',
  })
  for (const file of Object.keys(metafile.inputs)) {
    if (file === '<stdin>' || file.startsWith('node_modules/')) continue
    assert(file.startsWith(root + '/'), file)
    if (!local) assert.equal(sha(fs.readFileSync(file)), hashes.get(file), file)
  }
  const vmContext = { TextEncoder, TextDecoder }
  vm.runInNewContext(outputFiles[0].text, vmContext)
  const { editNoteText, buildNotesXml } = vmContext.notesTest
  const data = []
  for (const kind of ['footnote', 'endnote']) {
    const note = {
      id: '7',
      text: 'Before ref after',
      richParas: [
        [
          { text: 'Before r', bold: true },
          { text: 'ef after', italic: true },
        ],
      ],
    }
    const part = buildNotesXml(kind, [note], null)
    assert(part.includes('Before r</w:t>') && part.includes('ef after</w:t>'))
    for (const args of [
      ['ref', 'X'],
      ['REF', 'X', false],
      ['REF', 'X'],
      ['ref', ''],
      ['r', 'longer'],
      ['after', '后\n注'],
      ['Before', 'a<&>'],
    ]) {
      const result = editNoteText(structuredClone(note), ...args)
      const xml = buildNotesXml(kind, [result.note], part)
      data.push({ kind, args, result, xml })
    }
  }
  return JSON.parse(JSON.stringify(data))
}
const original = run(false)
const native = run(true)
assert.deepEqual(native, original)
console.log(
  JSON.stringify(
    {
      commit: '0688a85052a5e9143e2f25c38c61b73fb4a9a026',
      passed: native.length,
      digest: sha(JSON.stringify(native)),
      crossing: {
        inMemory: native[0].result,
        upstreamXml: original[0].xml,
        localXml: native[0].xml,
      },
    },
    null,
    2,
  ),
)
