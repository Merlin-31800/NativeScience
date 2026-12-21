import { it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, copyFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { wordTools, closeHeadlessSessions } from '../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../src/main/agent/tools/docxTools'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { setDesktopCapabilities } from '../../src/main/agent/runtime/desktopCapabilities'
import { DocxStorage } from '../../src/main/docx/storage'
import { openDocument, closeDocument } from '../../src/main/docx/headless/headlessDocument'

const root = process.env.DW_TOOLS_DIR!
const id = () => crypto.randomUUID()
afterEach(() => {
  setDesktopCapabilities()
  closeHeadlessSessions()
})
function setup() {
  const base = mkdtempSync(join(root, 'storage-'))
  const registry = new ToolRegistry()
  wordTools.forEach((t) => registry.registerTool(t))
  registry.registerTool(docxCreateTool)
  const focused: string[] = [],
    writes: string[] = [],
    calls: string[] = []
  const broker = new DocxStorage({
    library: base,
    recovery: base,
    scope: () => ({ workspaceId: 'w', root: base }),
    owns: (wc) => wc === 1,
    pick: async () => null,
    saved: (_p, source) => writes.push(source),
  })
  setDesktopCapabilities({
    notifyFocusWordDoc: (file: string) => focused.push(file),
    isDocsEditorReady: () => false,
    runDocsCommandForPath: async (name: string, p: string, q: any, ctx: any) => {
      calls.push(name)
      if (q.sessionId !== ctx.sessionId || q.requestId !== ctx.toolCallId) throw Error('GRANT_DENIED')
      return broker.tool(name, p, q)
    },
  } as any)
  const invoke = (
    name: string,
    filePath: string,
    args: Record<string, unknown>,
    toolCallId: string = id(),
  ) =>
    registry.executeTool(
      name,
      { filePath, ...args },
      { workspaceRoot: base, sessionId: 's', toolCallId },
    )
  const copy = (name: string) => {
    const path = join(base, name + '.docx')
    copyFileSync(join(root, 'qa/shared', name + '.docx'), path)
    return path
  }
  return { base, writes, focused, calls, copy, invoke, broker }
}
it('R8-30 creates one fresh target with bold, rejects collision and duplicate, leaves existing doc alone', async () => {
  const { base, writes, focused, invoke, copy, broker } = setup()
  const file = copy('repeat')
  const live = await broker.open(1, {
    mode: 'path',
    sessionId: 's',
    workspaceId: 'w',
    path: file,
    requestId: id(),
  })
  if (!live.ok) throw Error(live.code)
  expect(
    (
      await broker.activate(1, {
        action: 'activate',
        requestId: id(),
        ref: live.ref,
        grantId: live.grantId,
      })
    ).ok,
  ).toBe(true)
  try {
    const before = readFileSync(file)
    const path = join(base, 'new.docx')
    const create = (key: string) =>
      invoke('docx_create', path, { content: '<p>Test <b>bold</b></p>' }, key)
    expect((await invoke('docx_create', path, { content: '<p>Test</p>', dryRun: true })).isError).toBe(
      true,
    )
    expect(focused).toEqual([])
    expect(writes).toEqual([])
    const created = await create('first')
    expect(created.error).toBeUndefined()
    const bytes = readFileSync(path)
    const doc = await openDocument(bytes)
    try {
      expect(doc.editor.state.doc.textContent).toBe('Test bold')
      expect(doc.editor.state.doc.rangeHasMark(6, 10, doc.editor.schema.marks.bold)).toBe(true)
    } finally {
      closeDocument(doc)
    }
    expect(await create('first')).toEqual(created)
    expect((await create('second')).error).toBe('TARGET_EXISTS')
    expect(writes).toEqual(['tool'])
    expect(focused).toEqual([path])
    expect(readFileSync(path)).toEqual(bytes)
    expect(readFileSync(file)).toEqual(before)
    expect(broker.get(1)?.ref.docId).toBe(live.ref.docId)
  } finally {
    broker.forget(1)
  }
})
it('QA-05 stale readiness cannot replay an edit against an open file, selection cannot run headlessly', async () => {
  const { copy, calls, invoke, broker, writes } = setup()
  const path = copy('repeat')
  const original = readFileSync(path)
  const stamp = statSync(path).mtimeMs
  const args = { ops: [{ op: 'setFont', bold: true, target: { blockIndexes: [0] } }] }
  expect((await invoke('docx_replace_selection', path, { html: 'x' })).error).toBe('NO_ANCHOR')
  expect(calls).toEqual([])
  expect((await invoke('docx_apply_ops', path, { ...args, dryRun: true })).output).toBe('planned')
  const live = await broker.open(1, {
    mode: 'path',
    sessionId: 's',
    workspaceId: 'w',
    path,
    requestId: id(),
  })
  if (!live.ok) throw Error(live.code)
  try {
    expect((await invoke('docx_apply_ops', path, args)).error).toBe('LIVE_DOCUMENT')
    expect(writes.length).toBe(0)
    expect(calls).toEqual(['storage.begin', 'storage.begin'])
    expect(readFileSync(path)).toEqual(original)
    expect(statSync(path).mtimeMs).toBe(stamp)
  } finally {
    broker.forget(1)
  }
})
it('R8-20 passes native RATE through the registered executor, storage and reopen', async () => {
  const { copy, calls, invoke, writes } = setup()
  const path = copy('rate')
  const doc = await openDocument(readFileSync(path))
  let index = -1
  doc.editor.state.doc.forEach((block, _pos, i) => {
    if (block.attrs.chartDisplay) index = i
  })
  closeDocument(doc)
  expect(index).toBeGreaterThan(-1)
  const args = { blockIndex: index, series: [{ index: 0, values: [1.9, null] }] }
  expect((await invoke('docx_edit_chart', path, { ...args, blockIndex: 10000 })).isError).toBe(true)
  expect(writes.length).toBe(0)
  const result = await invoke('docx_edit_chart', path, args)
  expect(result.error).toBeUndefined()
  expect(writes).toEqual(['tool'])
  expect(calls).toEqual(['storage.begin', 'storage.begin', 'storage.commit'])
  const updated = await openDocument(readFileSync(path))
  try {
    expect(updated.editor.state.doc.child(index).attrs.chartDisplay.series[0].values).toEqual([
      1.9, 2.4,
    ])
  } finally {
    closeDocument(updated)
  }
  writeFileSync(join(root, 'rate-result-' + id() + '.docx'), readFileSync(path), { flag: 'wx' })
})
