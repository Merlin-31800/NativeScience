// DW-001: registered closed-file tools, unique leased copies only.
import { it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import JSZip from 'jszip'
import { parseDocx, readSections } from '@genoffice/docx-engine'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { setDesktopCapabilities } from '../../src/main/agent/runtime/desktopCapabilities'
import { wordTools, closeHeadlessSessions } from '../../src/main/agent/tools/wordTools'
import { docxGenerateImageTool, docxImageSearchTool } from '../../src/main/agent/tools/wordCloudTools'
import { DocxStorage } from '../../src/main/docx/storage'

const root = process.env.DW_TOOLS_DIR!,
  id = () => crypto.randomUUID()
afterEach(() => {
  vi.unstubAllGlobals()
  setDesktopCapabilities()
  closeHeadlessSessions()
})
function setup() {
  const base = mkdtempSync(join(root, 'r8-'))
  const filePath = join(base, 'sample.docx')
  copyFileSync(join(root, 'qa/shared/cross.docx'), filePath)
  const registry = new ToolRegistry()
  for (const tool of [...wordTools, docxImageSearchTool, docxGenerateImageTool])
    registry.registerTool(tool)
  const saved: string[] = []
  const broker = new DocxStorage({
    library: base,
    recovery: base,
    scope: () => ({ workspaceId: 'w', root: base }),
    owns: () => false,
    pick: async () => null,
    saved: (_p, s) => saved.push(s),
  })
  const remote = vi.fn(() => {
    throw Error('network prohibited')
  })
  vi.stubGlobal('fetch', remote)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    runDocsCommandForPath: (name: string, p: string, q: any) => broker.tool(name, p, q),
  } as any)
  const run = (name: string, args: Record<string, unknown> = {}, toolCallId: string = id()) =>
    registry.executeTool(
      'docx_' + name,
      { filePath, ...args },
      { toolCallId, workspaceRoot: base, sessionId: 'closed' },
    )
  const ok = async (name: string, args: Record<string, unknown> = {}, key?: string) => {
    const r = await run(name, args, key)
    expect(r.error, name).toBeUndefined()
    if (typeof r.output !== 'string') throw new Error(name + ' returned no output')
    return r.output
  }
  const bytes = () => readFileSync(filePath)
  const parsed = () => parseDocx(bytes())
  const xml = async (key: string) => (await JSZip.loadAsync(bytes())).file(key)!.async('string')
  const paragraphTexts = async () =>
    (await parsed()).blocks.filter((b) => !b.hidden).map((b) => b.runs?.map((r) => r.text).join(''))
  return { saved, remote, run, ok, bytes, xml, parsed, paragraphTexts }
}
it('R8-01/02/03/04 closed readers return counts only, position required, edits preserve neighbours', async () => {
  const { ok, run, saved, paragraphTexts } = setup()
  const start = await paragraphTexts()
  for (const name of ['get_context', 'read_blocks']) {
    const result = await ok(
      name,
      name === 'read_blocks' ? { startBlockIndex: 1, endBlockIndex: 1 } : {},
    )
    expect(JSON.parse(result)).toEqual({ blocks: 2, status: 'read' })
  }
  expect((await run('insert_content', { html: '<p>B</p>' })).error).toBe('NO_ANCHOR')
  expect(saved).toHaveLength(0)
  await ok('insert_content', { html: '<p>B</p>', afterBlockIndex: 0 })
  expect(await paragraphTexts()).toEqual([start[0], 'B', start[1]])
  await ok('replace_blocks', { startBlockIndex: 1, endBlockIndex: 1, html: '<p>New</p>' })
  expect(await paragraphTexts()).toEqual([start[0], 'New', start[1]])
})
it('R8-10/11/12/13/14 comment root, replay, resolve and scoped delete', async () => {
  const { ok, parsed, run, bytes } = setup()
  await ok('add_comment', { blockIndex: 1, text: '差异', comment: 'one', author: 'Demo' })
  await ok('add_comment', { blockIndex: 0, text: 'Control', comment: 'other', author: 'Tester' })
  const [first, other] = (await parsed()).comments
  expect(first.author).toBe('Demo')
  await ok('reply_comment', { parentId: first.id, text: 'reply' })
  const second = (await parsed()).comments.find((c) => c.parentId === first.id)!
  const key = id()
  for (let i = 0; i < 2; i++) await ok('reply_comment', { parentId: second.id, text: 'third' }, key)
  expect((await parsed()).comments.filter((c) => c.parentId === first.id)).toHaveLength(2)
  await ok('resolve_comment', { id: second.id })
  expect((await parsed()).comments.find((c) => c.id === first.id)?.done).toBe(true)
  expect(await ok('read_comments')).not.toContain('reply')
  const before = bytes()
  expect((await run('delete_comment', { id: 'unknown' })).isError).toBe(true)
  expect(bytes().equals(before)).toBe(true)
  await ok('delete_comment', { id: first.id, withReplies: true })
  expect((await parsed()).comments.map((c) => c.id)).toEqual([other.id])
})
it('R8-15/16/17/18 equal note IDs in different parts are isolated', async () => {
  const { ok, parsed, xml } = setup()
  await ok('insert_footnote', { blockIndex: 1, afterText: '差异', text: 'foot-tag' })
  const foot = await xml('word/footnotes.xml')
  await ok('insert_endnote', { blockIndex: 0, afterText: 'Control', text: 'end-tag' })
  expect(await xml('word/footnotes.xml')).toBe(foot)
  const p = await parsed()
  expect(p.footnotes[0].id).toBe(p.endnotes[0].id)
  expect(await ok('read_notes')).not.toContain('foot-tag')
  await ok('delete_note', { id: p.footnotes[0].id, kind: 'footnote' })
  const after = await parsed()
  expect(after.footnotes).toHaveLength(0)
  expect(after.endnotes[0].text).toBe('end-tag')
  const body = await xml('word/document.xml')
  expect(body).toContain('w:endnoteReference')
  expect(body).not.toContain('w:footnoteReference')
})
it('edit_note edits only the requested part, leaves marks intact and rejects ambiguous ids without writes', async () => {
  const { ok, run, saved, bytes, xml, parsed, remote } = setup()
  const tool = wordTools.find((t) => t.name === 'docx_edit_note')!
  expect(tool.isReadOnly?.()).toBe(false)
  const schema = tool.parametersJsonSchema as {
    required: string[]
    properties: Record<string, unknown>
  }
  expect(schema.required).toEqual(['filePath', 'id', 'find', 'replace'])
  expect(Object.keys(schema.properties).sort()).toEqual([
    'filePath',
    'find',
    'id',
    'kind',
    'matchCase',
    'replace',
  ])
  await ok('insert_footnote', { blockIndex: 1, afterText: '差异', text: 'Alpha alpha Alpha' })
  const id = (await parsed()).footnotes[0].id
  await ok('edit_note', { id, find: 'Alpha', replace: 'New' })
  expect((await parsed()).footnotes[0].text).toBe('New alpha New')
  await ok('insert_endnote', { blockIndex: 0, afterText: 'Control', text: 'End end' })
  expect((await parsed()).endnotes[0].id).toBe(id)
  const body = await xml('word/document.xml')
  const foot = await xml('word/footnotes.xml')
  const end = await xml('word/endnotes.xml')
  const before = bytes()
  const beforeWrites = saved.length
  const args = { id, kind: 'footnote', find: 'New', replace: 'X' }
  for (const change of [
    { kind: undefined },
    { kind: 'unknown' },
    { id: ' ' },
    { id: '9999' },
    { find: '' },
    { find: 'absent' },
    { trackChanges: true },
    { dryRun: true },
    { grantId: 'fake' },
  ]) {
    expect((await run('edit_note', { ...args, ...change })).isError, JSON.stringify(change)).toBe(
      true,
    )
    expect(bytes().equals(before)).toBe(true)
    expect(saved).toHaveLength(beforeWrites)
  }
  const key = crypto.randomUUID()
  for (let i = 0; i < 2; i++) await ok('edit_note', { ...args, replace: '' }, key)
  expect(saved).toHaveLength(beforeWrites + 1)
  expect((await parsed()).footnotes[0].text).toContain('alpha')
  expect((await parsed()).footnotes[0].text).not.toContain('New')
  expect(await xml('word/endnotes.xml')).toBe(end)
  expect(await xml('word/document.xml')).toBe(body)
  const footAfter = await xml('word/footnotes.xml')
  expect(footAfter).not.toBe(foot)
  await ok('edit_note', { kind: 'endnote', id, find: 'end', replace: '尾<&>', matchCase: false })
  expect((await parsed()).endnotes[0]).toMatchObject({ id, text: '尾<&> 尾<&>' })
  expect(await xml('word/footnotes.xml')).toBe(footAfter)
  expect(await xml('word/document.xml')).toBe(body)
  expect(remote).not.toHaveBeenCalled()
})

it('edit_note retains first-run formatting across boundaries without mutating the input', async () => {
  const { editNoteText } = await import('../../src/renderer/src/components/word/ai/note-ops')
  const note = {
    id: '7',
    text: 'Abc Abc\nTail',
    richParas: [
      [{ text: 'A', bold: true }, { text: 'bc A', italic: true }, { text: 'bc' }],
      [{ text: 'Tail' }],
    ],
  }
  const input = structuredClone(note)
  const result = editNoteText(note, 'abc', 'X', false)
  expect(result).toMatchObject({
    count: 2,
    note: {
      id: '7',
      text: 'X X\nTail',
      richParas: [
        [{ text: 'X', bold: true }, { text: ' X', italic: true }, { text: '' }],
        [{ text: 'Tail' }],
      ],
    },
  })
  expect(editNoteText(note, 'abc', 'X').count).toBe(0)
  expect(editNoteText(note, '', 'X').count).toBe(0)
  expect(editNoteText(note, 'c\nT', 'Y').note).toEqual({ id: '7', text: 'Abc AbYail' })
  expect(note).toEqual(input)
})

it('DOCX schemas advertise tracking only for executors which support it', () => {
  const tracks = new Set([
    'docx_insert_content',
    'docx_replace_blocks',
    'docx_replace_selection',
    'docx_apply_ops',
  ])
  const nativeAuthor = new Set(['docx_add_comment', 'docx_accept_changes', 'docx_reject_changes'])
  for (const tool of wordTools) {
    const { properties } = tool.parametersJsonSchema as { properties: Record<string, unknown> }
    expect('trackChanges' in properties, tool.name).toBe(tracks.has(tool.name))
    expect('author' in properties, tool.name).toBe(
      tracks.has(tool.name) || nativeAuthor.has(tool.name),
    )
  }
})

it('eligible DOCX writes still emit tracked text and native author after reopening', async () => {
  const { ok, xml, bytes } = setup()
  await ok('replace_blocks', {
    startBlockIndex: 1,
    endBlockIndex: 1,
    html: '<p>Tracked update</p>',
    trackChanges: true,
    author: 'DW Note Tester',
  })
  const body = await xml('word/document.xml')
  expect(body).toContain('w:author="DW Note Tester"')
  expect(body).toContain('<w:ins ')
  const { openDocument, listRevisions, closeDocument } = await import(
    '../../src/main/docx/headless/headlessDocument'
  )
  const reopened = await openDocument(bytes())
  try {
    expect(listRevisions(reopened).some((rev) => rev.author === 'DW Note Tester')).toBe(true)
  } finally {
    closeDocument(reopened)
  }
})

it('edit_note reopens with the upstream XML result for a match across bold and italic runs', async () => {
  const { openDocument, runTool, closeDocument, saveDocument } = await import(
    '../../src/main/docx/headless/headlessDocument'
  )
  const { ok, bytes, parsed } = setup()
  await ok('insert_footnote', { blockIndex: 1, text: 'Before ref after' })
  const id = (await parsed()).footnotes[0].id
  const zip = await JSZip.loadAsync(bytes())
  const part = 'word/footnotes.xml'
  const original = await zip.file(part)!.async('string')
  const rich = original.replace(
    '<w:r><w:t xml:space="preserve">Before ref after</w:t></w:r>',
    '<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Before r</w:t></w:r>' +
      '<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">ef after</w:t></w:r>',
  )
  expect(rich).not.toBe(original)
  zip.file(part, rich)
  const doc = await openDocument(await zip.generateAsync({ type: 'uint8array' }))
  try {
    const failed = await runTool(doc, 'edit_note', { id, find: 'absent', replace: 'X' })
    expect(failed).toMatchObject({ isError: true, mutated: false })
    expect(failed.output).toContain('does not contain')
    expect(doc.side.notesDirty).toBe(false)
    const result = await runTool(doc, 'edit_note', { id, find: 'ref', replace: 'X' })
    expect(result.mutated).toBe(true)
    expect(result.output).toContain('1 occurrence')
    expect(doc.side.notesDirty).toBe(true)
    const saved = await saveDocument(doc)
    const after = await (await JSZip.loadAsync(saved)).file(part)!.async('string')
    // GenOffice 0688a850 text-patch moves the last run's suffix to the first.
    // See tests/dw001-qa/paired-notes.cjs. This is parity, not formatting fidelity.
    expect(after).toBe(rich.replace('Before r</', 'Before X after</').replace('>ef after<', '><'))
    const reopened = await openDocument(saved)
    try {
      expect(reopened.side.footnotes[0]).toMatchObject({ id, text: 'Before X after' })
      expect(reopened.side.notesDirty).toBe(false)
      expect((await runTool(reopened, 'read_notes', {})).output).toContain('Before X after')
    } finally {
      closeDocument(reopened)
    }
  } finally {
    closeDocument(doc)
  }
})
it('R8-19 create a native chart, verify relationship and four values', async () => {
  const { ok, xml } = setup()
  await ok('insert_chart', {
    kind: 'bar',
    categories: ['a', 'b'],
    series: [
      { name: 'x', values: [17, 23] },
      { name: 'y', values: [31, 43] },
    ],
    afterBlockIndex: 1,
  })
  expect(await xml('word/_rels/document.xml.rels')).toContain('charts/chart')
  const chart = await xml('word/charts/chart1.xml')
  for (const n of [17, 23, 31, 43]) expect(chart).toContain('>' + n + '<')
})
it('R8-21/26 preserve default footer and existing header while adding first-page PAGE and watermark', async () => {
  const { ok, parsed } = setup()
  await ok('set_header_footer', { kind: 'header', text: 'head' })
  await ok('set_header_footer', { kind: 'footer', text: 'default' })
  await ok('set_header_footer', { kind: 'footer', view: 'first', text: 'page {PAGE}' })
  const p = await parsed()
  expect(p.footerText).toContain('default')
  expect(p.titlePg).toBeTruthy()
  expect(p.footerFirst?.paras?.length).toBeGreaterThan(0)
  await ok('set_watermark', { text: 'DRAFT' })
  const next = await parsed()
  expect(next.watermarkText).toBe('DRAFT')
  expect(next.headerText).toContain('head')
})
it('R8-22/23 reject invalid breaks, set only the second section landscape', async () => {
  const { ok, run, parsed, bytes } = setup()
  const before = bytes()
  expect((await run('insert_section_break', { afterBlockIndex: 9000, type: 'evenPage' })).isError).toBe(
    true,
  )
  expect(bytes().equals(before)).toBe(true)
  await ok('insert_section_break', { afterBlockIndex: 0, type: 'evenPage' })
  const sections = readSections(await parsed())
  expect(sections).toHaveLength(2)
  expect(sections[1].startType).toBe('evenPage')
  await ok('set_page_setup', { section: 1, orientation: 'landscape', margins: { top: '20mm' } })
  const after = readSections(await parsed())
  expect(after[0].sectPrXml).toBe(sections[0].sectPrXml)
  expect(after[1].sectPrXml).toContain('landscape')
})
it('R8-24/25 style applied by stable ID and retained on reopen', async () => {
  const { ok, xml } = setup()
  await ok('define_style', {
    styleId: 'LocalCode',
    name: 'Normal',
    type: 'paragraph',
    paragraph: { align: 'center' },
  })
  expect(await ok('list_styles')).not.toContain('LocalCode')
  await ok('apply_ops', {
    ops: [{ op: 'applyStyle', styleId: 'LocalCode', target: { blockIndexes: [1] } }],
  })
  expect((await xml('word/styles.xml')).match(/w:styleId="LocalCode"/g)).toHaveLength(1)
  expect(await xml('word/document.xml')).toContain('w:val="LocalCode"')
})
it('R8-27 text box retains the underlying paragraphs', async () => {
  const { ok, run, bytes, paragraphTexts, xml } = setup()
  const before = await paragraphTexts()
  const unchanged = bytes()
  expect(
    (
      await run('insert_text_box', {
        afterBlockIndex: 1,
        text: 'caption-box',
        width: '140px',
        height: '70px',
      })
    ).error,
  ).toBe('INVALID_INPUT')
  expect(bytes()).toEqual(unchanged)
  await ok('insert_text_box', {
    afterBlockIndex: 1,
    x: '12pt',
    y: '12pt',
    text: 'caption-box',
    width: '140px',
    height: '70px',
  })
  expect(await xml('word/document.xml')).toContain('caption-box')
  expect(await xml('word/document.xml')).toContain('wp:anchor')
  expect((await paragraphTexts()).slice(0, 2)).toEqual(before)
})
it.each(['insert_image', 'insert_picture'])(
  'R8-28/29 %s local PNG only, no URL fallback',
  async (name) => {
    const { ok, run, remote, xml, bytes } = setup()
    const url = 'data:image/png;base64,' + readFileSync(join(root, 'synthetic.png')).toString('base64')
    const before = bytes()
    expect((await run(name, { url: 'https://invalid.invalid/a.png' })).error).toBe('GRANT_DENIED')
    expect((await run('set_watermark', { url, image: 'https://invalid.invalid/a.png' })).error).toBe(
      'GRANT_DENIED',
    )
    expect(remote).not.toHaveBeenCalled()
    expect(bytes().equals(before)).toBe(true)
    await ok(
      name,
      name === 'insert_image'
        ? { url, maxWidthPx: 320 }
        : { url, width: '320px', altText: 'label', afterBlockIndex: 1, float: { x: '5px', y: '5px' } },
    )
    const body = await xml('word/document.xml')
    expect(body).toContain(String(320 * 9525))
    if (name === 'insert_picture') {
      expect(body).toContain('wp:anchor')
      expect(body).toContain('label')
    }
    expect(remote).not.toHaveBeenCalled()
  },
)
it('R8-31/32 unauthorised search and unavailable generation do not invoke network', async () => {
  const { run, remote, saved } = setup()
  for (const query of ['', 'local demo'])
    expect((await run('image_search', { query })).isError).toBe(true)
  expect((await run('generate_image', { prompt: 'demo' })).isError).toBe(true)
  expect(remote).not.toHaveBeenCalled()
  expect(saved).toHaveLength(0)
})
