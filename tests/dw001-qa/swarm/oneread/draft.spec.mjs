import { beforeAll, afterAll, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import JSZip from 'jszip'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'

const base = resolve('.tmp/oneread')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, 'run-'))
const registry = new ToolRegistry()
const focus = []
const saved = []
const storage = new DocxStorage({
  library: root, recovery: root, scope: () => ({ workspaceId: 'draft', root }),
  owns: () => false, pick: async () => null, saved: (file) => saved.push(file),
})
const content = '<h1>PrivateHeading</h1><p>PrivateBody</p><h2>PrivateSection</h2>'
const fresh = () => join(root, randomUUID() + '.docx')
const create = (filePath) => ({ filePath, content, draft: true })
const call = (name, args, ctx = {}) => registry.executeTool('docx_' + name, args, {
  workspaceRoot: root, sessionId: 'writer', toolCallId: randomUUID(), ...ctx,
})
const receipt = async (...args) => {
  const result = await call(...args)
  expect(result.error).toBeUndefined()
  expect(result.output).not.toMatch(/Private|author|[Ii][Dd]|\.docx/)
  return JSON.parse(result.output)
}
const first = [[0, 'H1'], [1, 'P'], [2, 'H2']]
const count = { blocks: 3, status: 'read' }
beforeAll(() => {
  for (const tool of [docxCreateTool, ...wordTools]) registry.registerTool(tool)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: (file) => focus.push(file),
    runDocsCommandForPath: async (cmd, file, payload, ctx) => {
      if (ctx.sessionId !== payload.sessionId || ctx.toolCallId !== payload.requestId ||
        ctx.sessionId === 'denied') throw Error('GRANT_DENIED')
      return storage.tool(cmd, file, payload)
    },
  })
})
afterAll(() => {
  closeHeadlessSessions()
  console.log('Draft evidence', root)
})

it('keeps the draft closed, exposes only type/index pairs and edits disk using the returned anchor', async () => {
  const filePath = fresh()
  const made = await receipt('create', create(filePath))
  expect(made).toEqual({ status: 'created', structure: first, blocks: 3, nextBlockIndex: null })
  expect(focus).not.toContain(filePath)
  expect((await receipt('get_context', { filePath })).structure).toEqual(first)
  const input = { filePath, afterBlockIndex: made.structure[1][0], html: '<p>PrivateAddition</p>' }
  const changed = await receipt('insert_content', input)
  const structure = [[0, 'H1'], [1, 'P'], [2, 'P'], [3, 'H2']]
  expect(changed).toEqual({ status: 'applied', deltaBlocks: 1, blocks: 4, structure, nextBlockIndex: null })
  expect((await receipt('get_context', { filePath })).structure).toEqual(structure)
  const range = await receipt('read_blocks', { filePath, startBlockIndex: 1, endBlockIndex: 2 })
  expect(range).toEqual({ blocks: 4, structure: structure.slice(1, 3), status: 'read', nextBlockIndex: 3 })
  const zip = await JSZip.loadAsync(readFileSync(filePath), { checkCRC32: true })
  expect(await zip.file('word/document.xml').async('string'))
    .toMatch(/PrivateHeading.*PrivateBody.*PrivateAddition.*PrivateSection/s)
})

it('keeps ordinary creates and pre-existing files count-only, with the original focus behavior', async () => {
  const filePath = fresh()
  expect((await call('create', { filePath, content })).output).toContain('Created DOCX')
  expect(focus).toContain(filePath)
  expect(await receipt('get_context', { filePath })).toEqual(count)
  const draft = fresh()
  await receipt('create', create(draft))
  const copy = fresh()
  writeFileSync(copy, readFileSync(draft), { flag: 'wx' })
  expect(await receipt('get_context', { filePath: copy })).toEqual(count)
  expect((await call('create', create(copy))).isError).toBe(true)
  expect(await receipt('get_context', { filePath: copy })).toEqual(count)
})

it('checks each grant, sender and current hash, and cannot recover provenance after a mismatch', async () => {
  const filePath = fresh()
  await receipt('create', create(filePath))
  const before = readFileSync(filePath)
  for (const ctx of [{ sessionId: 'other' }, { agentId: 'new' }, { agentPath: '/root/new' }])
    expect(await receipt('get_context', { filePath }, ctx)).toEqual(count)
  expect((await call('get_context', { filePath }, { sessionId: 'denied' })).error).toContain('GRANT_DENIED')
  expect((await receipt('get_context', { filePath })).structure).toEqual(first)
  const replacement = fresh()
  await call('create', { filePath: replacement, content: '<p>PrivateExternal</p>' })
  writeFileSync(filePath, readFileSync(replacement))
  expect(await receipt('get_context', { filePath })).toEqual({ status: 'read', blocks: 1 })
  writeFileSync(filePath, before)
  expect(await receipt('get_context', { filePath })).toEqual(count)
})

it('does not replay stored shape or repeat a write when a tool call ID is reused', async () => {
  const filePath = fresh()
  const ctx = { toolCallId: randomUUID() }
  await receipt('create', create(filePath), ctx)
  expect((await call('create', { ...create(filePath), draft: false }, ctx)).error).toContain('IDEMPOTENCY_MISMATCH')
  const edit = { filePath, html: '<p>PrivateAdded</p>', afterBlockIndex: 1 }
  const editCtx = { toolCallId: randomUUID() }
  await receipt('insert_content', edit, editCtx)
  expect((await call('insert_content', edit, editCtx)).output).toBe('applied')
  expect((await call('create', create(filePath), ctx)).output).not.toContain('structure')
  expect(saved.filter((p) => p === filePath)).toHaveLength(2)
})

it('rejects bad ranges and offsets, preserves the draft, and forgets structure after teardown', async () => {
  const filePath = fresh()
  await receipt('create', create(filePath))
  const args = { filePath, startBlockIndex: 0, endBlockIndex: 1 }
  expect((await call('read_blocks', { ...args, offset: 1 })).error).toContain('NO_ANCHOR')
  expect((await call('read_blocks', { ...args, includeFormatting: true })).error).toContain('NO_ANCHOR')
  expect((await call('read_blocks', { ...args, endBlockIndex: 33 })).error).toContain('INVALID_BLOCK_RANGE')
  expect((await call('insert_content', { filePath, afterBlockIndex: 0, html: '' })).error).toContain('INVALID_INSERT')
  expect(await receipt('read_comments', { filePath })).toEqual(count)
  expect((await receipt('get_context', { filePath })).structure).toEqual(first)
  closeHeadlessSessions()
  expect(await receipt('get_context', { filePath })).toEqual(count)
})

it('does not grant the map to another writer or keep it after their edits', async () => {
  const filePath = fresh()
  await receipt('create', create(filePath))
  const other = { sessionId: 'otherWriter' }
  const edit = { filePath, afterBlockIndex: 1, html: '<p>PrivateForeign</p>' }
  expect((await call('insert_content', edit, other)).output).toBe('applied')
  for (const ctx of [other, {}])
    expect(await receipt('get_context', { filePath }, ctx)).toEqual({ blocks: 4, status: 'read' })
})

it('paginates the legacy draft mode using absolute indices', async () => {
  const filePath = fresh()
  const result = await receipt('create', {
    filePath, draft: true, title: 'PrivateHeading', paragraphs: Array(258).fill('PrivateBody'),
  })
  expect(result.structure).toHaveLength(256)
  expect(result.nextBlockIndex).toBe(256)
  const last = await receipt('read_blocks', { filePath, startBlockIndex: result.nextBlockIndex, endBlockIndex: 258 })
  expect(last.structure).toEqual([[256, 'P'], [257, 'P'], [258, 'P']])
  expect(last.nextBlockIndex).toBeNull()
})
