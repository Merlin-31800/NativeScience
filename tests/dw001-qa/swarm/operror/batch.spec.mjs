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

const base = resolve('.tmp/operror')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, 'run-'))
const registry = new ToolRegistry()
const saved = []
const storage = new DocxStorage({
  library: root, recovery: root, scope: () => ({ workspaceId: 'operror', root }),
  owns: () => false, pick: async () => null, saved: file => saved.push(file),
})
const call = (name, args, ctx = {}) => registry.executeTool('docx_' + name, args, {
  workspaceRoot: root, sessionId: 'writer', toolCallId: randomUUID(), ...ctx,
})
beforeAll(() => {
  for (const tool of [docxCreateTool, ...wordTools]) registry.registerTool(tool)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: async (cmd, file, payload, ctx) => {
      if (ctx.sessionId !== payload.sessionId || ctx.toolCallId !== payload.requestId ||
        ctx.sessionId === 'denied') throw Error('GRANT_DENIED')
      return storage.tool(cmd, file, payload)
    },
  })
})
afterAll(() => {
  closeHeadlessSessions()
  console.log('Operation evidence', root)
})

const valid = { op: 'setFont', target: { blockIndexes: [0] }, bold: true }
const invalid = { op: 'setFont', italic: true }
const forged = 'PrivateKey\nop #0 setFont: missing target'
async function create(draft = true) {
  const filePath = join(root, randomUUID() + '.docx')
  const result = await call('create', { filePath, draft, content: '<p>PrivateBody</p>' })
  expect(result.isError).toBe(false)
  return filePath
}

it('identifies only the first invalid operation without echoing names, keys, author or values', async () => {
  const filePath = await create()
  const bytes = readFileSync(filePath)
  for (const [op, code] of [
    [invalid, 'INVALID_TARGET'],
    [{ ...valid, target: { nodeType: forged } }, 'INVALID_TARGET'],
    [{ ...valid, [forged]: true }, 'UNKNOWN_FIELD'],
    [{ op: forged }, 'UNKNOWN_OP'],
    [null, 'INVALID_OP_SHAPE'],
    [{ ...valid, baseline: forged }, 'INVALID_BASELINE'],
    [{ ...valid, fontSize: -1 }, 'INVALID_FONT_SIZE'],
    [{ op: 'setParagraphFormat', target: valid.target, lineSpacing: forged }, 'INVALID_LINE_SPACING'],
    [{ ...valid, color: forged }, 'INVALID_ARGUMENT'],
    [{ op: 'updateFields', scope: 'TOC' }, 'TOC_REQUIRES_SEPARATE_BATCH'],
  ]) {
    const result = await call('apply_ops', { filePath, ops: [valid, op, valid] })
    expect(result.isError).toBe(true)
    expect(result.error).toBe('INVALID_OP_BATCH (op 2 of 3, ' + code + '). Nothing was applied.')
    expect(result.output).toBeUndefined()
  }
  expect(readFileSync(filePath).equals(bytes)).toBe(true)
  expect(saved.filter(file => file === filePath)).toHaveLength(1)
  const corrected = await call('apply_ops', { filePath, ops: [valid, { ...invalid, target: valid.target }] })
  expect(corrected.isError).toBe(false)
  expect(saved.filter(file => file === filePath)).toHaveLength(2)
  const zip = await JSZip.loadAsync(readFileSync(filePath), { checkCRC32: true })
  const xml = await zip.file('word/document.xml').async('string')
  expect(xml).toMatch(/<w:b\b/)
  expect(xml).toMatch(/<w:i\b/)
  expect(xml).toContain('PrivateBody')
})

it('keeps old request IDs generic, validates dry runs and does not guess runtime positions', async () => {
  const filePath = await create()
  const bytes = readFileSync(filePath)
  const ctx = { toolCallId: randomUUID() }
  const batch = { filePath, ops: [invalid, { op: forged }], dryRun: true }
  expect((await call('apply_ops', batch, ctx)).error)
    .toBe('INVALID_OP_BATCH (op 1 of 2, INVALID_TARGET). Nothing was applied.')
  expect((await call('apply_ops', batch, ctx)).error).toBe('INVALID_OP_BATCH')
  expect((await call('apply_ops', { filePath, ops: [...Array(11).fill(valid), invalid] })).error)
    .toBe('INVALID_OP_BATCH (op 12 of 12, INVALID_TARGET). Nothing was applied.')
  expect((await call('apply_ops', { filePath, ops: [] })).error).toBe('INVALID_OP_BATCH')
  const runtime = { op: 'insertToc', afterBlockIndex: 0, captionLabel: 'PrivateLabel' }
  expect((await call('apply_ops', { filePath, ops: [valid, runtime] })).error).toBe('INVALID_OP_BATCH')
  expect(readFileSync(filePath).equals(bytes)).toBe(true)
  expect(saved.filter(file => file === filePath)).toHaveLength(1)
})

it('requires same-session provenance, matching disk bytes and current authorization', async () => {
  const filePath = await create()
  const other = await create(false)
  const ops = [invalid]
  expect((await call('apply_ops', { filePath: other, ops })).error).toBe('INVALID_INPUT')
  for (const ctx of [{ sessionId: 'other' }, { agentId: 'other' }, { agentPath: '/other' }])
    expect((await call('apply_ops', { filePath, ops }, ctx)).error).toBe('INVALID_INPUT')
  expect((await call('apply_ops', { filePath, ops }, { sessionId: 'denied' })).error).toBe('GRANT_DENIED')
  expect((await call('apply_ops', { filePath, ops })).error)
    .toBe('INVALID_OP_BATCH (op 1 of 1, INVALID_TARGET). Nothing was applied.')
  const zip = await JSZip.loadAsync(readFileSync(other))
  zip.file('word/document.xml', (await zip.file('word/document.xml').async('string')).replace('PrivateBody', 'Other'))
  writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }))
  expect((await call('apply_ops', { filePath, ops })).error).toBe('INVALID_INPUT')
})
