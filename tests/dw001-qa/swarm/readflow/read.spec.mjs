// Same synthetic DOCX, real headless editors and a storage-backed ToolRegistry.
// Only the fixed upstream bundle runs outside the local module graph.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import JSZip from 'jszip'
import { buildBlankDocx } from '@genoffice/docx-engine'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { DocxStorage } from '../../../../src/main/docx/storage'
import {
  openDocument,
  runTool,
  closeDocument,
  isSideDirty,
} from '../../../../src/main/docx/headless/headlessDocument'

const { bundle } = createRequire(import.meta.url)('../../paired-tools.cjs')
const dir = resolve('.tmp/readflow')
mkdirSync(dir, { recursive: true })
const base = mkdtempSync(join(dir, 'run-'))
const filePath = join(base, 'story.docx')
const registry = new ToolRegistry()
const calls = []
const network = vi.fn(() => {
  throw Error('offline')
})
const saved = vi.fn()
const hash = (b) => createHash('sha256').update(b).digest('hex')
const rows = []
const range = { startBlockIndex: 1, endBlockIndex: 1 }
const report = {
  rows,
  calls,
  node: process.version,
  upstream: '0688a85052a5e9143e2f25c38c61b73fb4a9a026',
  sources: Object.fromEntries(
    [
      'src/main/agent/tools/wordTools.ts',
      'src/main/docx/headless/headlessDocument.ts',
      'tests/dw001-qa/swarm/readflow/read.spec.mjs',
    ].map((p) => [p, hash(readFileSync(p))]),
  ),
  scope:
    'Headless jsdom. Registry times include the local storage call. Paired timings are editor calls only, upstream first, one cold then eight alternating warm samples in ms.',
}
let bytes, mtime

async function documentBytes() {
  const zip = await JSZip.loadAsync(await buildBlankDocx())
  const add = async (key, match, value) =>
    zip.file(key, (await zip.file(key).async('string')).replace(match, value))
  const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const inserted = (id, label) =>
    '<w:p><w:ins w:id="' +
    id +
    '" w:author="Private' +
    label +
    '" w:date="2026-01-01T00:00:00Z"><w:r><w:t>Secret' +
    label +
    '</w:t></w:r></w:ins></w:p>'
  await add(
    'word/document.xml',
    '<w:p/><w:sectPr>',
    inserted(1, 'Main') +
      '<w:p><w:r><w:t>Second</w:t></w:r></w:p><w:sectPr><w:headerReference xmlns:r="' +
      rel +
      '" w:type="default" r:id="rHeader"/>',
  )
  await add(
    'word/_rels/document.xml.rels',
    '</Relationships>',
    '<Relationship Id="rHeader" Type="' + rel + '/header" Target="header1.xml"/></Relationships>',
  )
  await add(
    '[Content_Types].xml',
    '</Types>',
    '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>',
  )
  zip.file('word/header1.xml', '<w:hdr xmlns:w="' + ns + '">' + inserted(2, 'Header') + '</w:hdr>')
  return zip.generateAsync({ type: 'nodebuffer' })
}

beforeAll(async () => {
  bytes = await documentBytes()
  report.docx = hash(bytes)
  writeFileSync(filePath, bytes, { flag: 'wx' })
  mtime = statSync(filePath, { bigint: true }).mtimeNs
  vi.stubGlobal('fetch', network)
  wordTools.forEach((t) => registry.registerTool(t))
  const storage = new DocxStorage({
    library: base,
    recovery: base,
    scope: () => ({ workspaceId: 'w', root: base }),
    owns: () => false,
    pick: async () => null,
    saved,
  })
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    runDocsCommandForPath: (cmd, path, payload, ctx) => {
      if (payload.requestId !== ctx.toolCallId || payload.sessionId !== ctx.sessionId)
        throw Error('GRANT_DENIED')
      calls.push([cmd, payload.mode, payload.requestId])
      return storage.tool(cmd, path, payload)
    },
  })
})

afterAll(() => {
  setDesktopCapabilities()
  closeHeadlessSessions()
  vi.unstubAllGlobals()
  writeFileSync(join(base, 'report.json'), JSON.stringify(report, null, 2))
  console.log(base)
  expect(network).not.toHaveBeenCalled()
  expect(saved).not.toHaveBeenCalled()
  expect(readFileSync(filePath).equals(bytes)).toBe(true)
  expect(statSync(filePath, { bigint: true }).mtimeNs).toBe(mtime)
})

async function invoke(name, input) {
  const toolCallId = randomUUID()
  const begin = performance.now()
  const result = await registry.executeTool(
    'docx_' + name,
    { filePath, ...input },
    { workspaceRoot: base, sessionId: 'read', toolCallId },
  )
  rows.push({
    name,
    input,
    toolCallId,
    ms: performance.now() - begin,
    output: result.output,
    error: result.error,
  })
  expect(result.toolCallId).toBe(toolCallId)
  expect(JSON.stringify(result)).not.toMatch(/Secret|Private|Second/)
  expect(readFileSync(filePath).equals(bytes)).toBe(true)
  expect(statSync(filePath, { bigint: true }).mtimeNs).toBe(mtime)
  return result
}

it('six registered closed reads expose only existing counts after individual leases', async () => {
  for (const name of [
    'get_context',
    'read_blocks',
    'read_revisions',
    'read_comments',
    'read_notes',
    'list_styles',
  ]) {
    const n = calls.length
    const r = await invoke(name, name === 'read_blocks' ? range : {})
    expect(r.error).toBeUndefined()
    expect(JSON.parse(r.output)).toEqual(
      name === 'read_revisions' ? { body: 1, stories: 1 } : { blocks: 2, status: 'read' },
    )
    expect(calls.slice(n)).toEqual([['storage.begin', 'read', r.toolCallId]])
  }
})

it.each([
  ['read_blocks', { ...range, endBlockIndex: 2 }, 'INVALID_INPUT'],
  ['read_blocks', { ...range, offset: 1 }, 'NO_ANCHOR'],
  ['read_blocks', { ...range, offset: 999 }, 'NO_ANCHOR'],
  ['read_blocks', { ...range, offset: -1 }, 'INVALID_INPUT'],
  ['read_blocks', { ...range, offset: '2' }, 'INVALID_INPUT'],
  ['read_blocks', { ...range, endBlockIndex: 0 }, 'INVALID_INPUT'],
  ['read_blocks', { ...range, includeFormatting: true }, 'NO_ANCHOR'],
  ['read_blocks', { ...range, fields: ['paragraph'] }, 'INVALID_INPUT'],
  ['read_blocks', { ...range, grantId: 'forged' }, 'GRANT_DENIED'],
  ['read_revisions', { area: 'header' }, 'INVALID_INPUT'],
  ['read_blocks', { ...range, limit: 3 }, 'INVALID_INPUT'],
  ['read_notes', { id: '1' }, 'INVALID_INPUT'],
  ['read_comments', { author: 'filtered' }, 'INVALID_INPUT'],
])('refuses unsupported closed read %s %j', async (name, input, reason) => {
  const n = calls.length
  const r = await invoke(name, input)
  expect(r.error).toBe(reason)
  if (input.endBlockIndex !== 2) expect(calls.length).toBe(n)
})

it('pinned and local editors read the same main and header revisions and block range', async () => {
  const doc = await openDocument(bytes)
  let editor
  try {
    const code = await bundle(
      false,
      (r) =>
        "export {parseDocx} from '@genoffice/docx-engine';export {blocksToPmDoc} from './" +
        r +
        "/editor/convert';export {collectHfRevisions} from './" +
        r +
        "/editor/story-revisions';",
    )
    report.bundle = hash(code)
    const api = new Function(code + '\nreturn app')()
    const parsed = await api.parseDocx(bytes)
    editor = new api.Editor({
      extensions: api.editorExtensions,
      content: api.blocksToPmDoc(parsed.blocks, parsed.sections),
    })
    const extras = {
      storyRevisions: {
        list: () =>
          api.collectHfRevisions({
            sections: [],
            links: {},
            edits: {},
            docStrips: { header: { paras: parsed.headerParas }, variants: {} },
          }),
      },
    }
    const up = (name, input) =>
      api.executeTool(
        editor,
        { name, input },
        {},
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        extras,
      )
    const local = (name, input) => runTool(doc, name, input)
    const baseline = [editor.state.doc, doc.editor.state.doc]
    report.pairs = []
    for (const [name, input] of [
      ['read_blocks', range],
      ['read_revisions', {}],
    ]) {
      const times = [[], []]
      const outputs = []
      for (let i = 0; i <= 8; i++) {
        for (const j of i % 2 ? [1, 0] : [0, 1]) {
          const fn = j ? local : up
          const start = performance.now()
          const res = await fn(name, input)
          times[j].push(performance.now() - start)
          expect(res.mutated).toBe(false)
          expect(res.isError).toBeFalsy()
          if (!i) outputs.push(res.output)
          expect(res.output).toBe(outputs[j])
        }
      }
      const medianMs = times.map((a) => {
        const sorted = a.slice(1).sort((x, y) => x - y)
        return (sorted[3] + sorted[4]) / 2
      })
      report.pairs.push({ name, input, outputs, times, medianMs })
      expect(outputs[0]).toContain(name === 'read_blocks' ? 'Second' : '2 pending')
      if (name === 'read_revisions')
        expect(outputs[0]).toMatch(/in header.*PrivateHeader.*SecretHeader/)
      expect(outputs[1]).toEqual(outputs[0])
    }
    expect(editor.state.doc).toBe(baseline[0])
    expect(doc.editor.state.doc).toBe(baseline[1])
    expect(isSideDirty(doc)).toBe(false)
  } finally {
    editor?.destroy()
    closeDocument(doc)
  }
})
