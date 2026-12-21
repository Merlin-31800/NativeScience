// Offline editor and closed-file integration checks. This does not drive the desktop UI.
import { beforeAll, afterAll, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { DocxStorage } from '../../../../src/main/docx/storage'
const require = createRequire(import.meta.url)
const cases = require('./cases.cjs')
const { bundle } = require('../../paired-tools.cjs')
const digest = (x) => createHash('sha256').update(x).digest('hex')
const dir = resolve('.tmp/readesk')
mkdirSync(dir, { recursive: true })
const root = mkdtempSync(join(dir, 'run-'))
const calls = [],
  receipts = [],
  runs = [],
  editors = []
const network = vi.fn(() => {
  throw Error('offline')
})
const registry = new ToolRegistry()
const storage = new DocxStorage({
  library: root,
  recovery: root,
  scope: () => ({ workspaceId: 'synthetic', root }),
  owns: () => false,
  pick: async () => null,
  saved: (p, source) => receipts.push([p, source]),
})
const invoke = async (name, filePath, args) => {
  const toolCallId = randomUUID()
  const t = performance.now()
  const result = await registry.executeTool(
    name,
    { filePath, ...args },
    {
      sessionId: 'fixture',
      workspaceRoot: root,
      toolCallId,
    },
  )
  const ms = performance.now() - t
  expect(result.toolCallId).toBe(toolCallId)
  expect(result.error).toBeUndefined()
  expect(result.isError).not.toBe(true)
  return { output: result.output, ms }
}
let blank
beforeAll(async () => {
  vi.stubGlobal('fetch', network)
  for (const tool of [docxCreateTool, ...wordTools]) registry.registerTool(tool)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: (command, file, payload, ctx) => {
      if (ctx.sessionId !== payload.sessionId || ctx.toolCallId !== payload.requestId)
        throw Error('GRANT_DENIED')
      calls.push(command + (payload.mode ? ':' + payload.mode : ''))
      return storage.tool(command, file, payload)
    },
  })
  const seed = join(root, 'seed.docx')
  await invoke('docx_create', seed, {
    content: '<p>left</p><p><b>middle</b></p><p>right</p>',
  })
  blank = readFileSync(seed)
  for (const side of ['up', 'local']) {
    const js = await bundle(
      side === 'local',
      (r) =>
        "export {parseDocx,saveDocx} from '@genoffice/docx-engine';" +
        "export {blocksToPmDoc,pmDocOptions,pmDocToSavePlan} from './" +
        r +
        "/editor/convert';",
    )
    const api = new Function(js + '\nreturn app')()
    editors.push({ side, api, hash: digest(js) })
  }
})
afterAll(() => {
  closeHeadlessSessions()
  setDesktopCapabilities()
  vi.unstubAllGlobals()
  writeFileSync(join(root, 'report.json'), JSON.stringify({ calls, receipts, runs }, null, 2))
  console.log(root)
  expect(network).not.toHaveBeenCalled()
})
for (const test of cases)
  it(test.name, async () => {
    const before = test.seed ? await test.seed(blank) : blank
    const file = join(root, test.name + '.docx')
    writeFileSync(file, before)
    const mtime = statSync(file, { bigint: true }).mtimeNs
    const read = test.name !== 'apply_ops'
    const start = calls.length,
      saved = receipts.length
    const name = 'docx_' + (test.name === 'get_document_context' ? 'get_context' : test.name)
    const registryResult = await invoke(name, file, test.args)
    const after = readFileSync(file)
    expect(calls.slice(start)).toEqual(
      read ? ['storage.begin:read'] : ['storage.begin:write', 'storage.commit'],
    )
    expect(receipts.slice(saved)).toEqual(read ? [] : [[file, 'tool']])
    if (read) expect(statSync(file, { bigint: true }).mtimeNs).toBe(mtime)
    const result = await test.verify({
      before,
      after,
      output: registryResult.output,
      side: 'local',
    })
    if (read) expect(result.detail).toBe(false)
    const row = {
      name,
      input: digest(before),
      disk: digest(after),
      registryResult,
      result,
      editors: [],
    }
    runs.push(row)
    for (const { api, hash, side } of editors) {
      const parsed = await api.parseDocx(new Uint8Array(before))
      const ed = new api.Editor({
        extensions: api.editorExtensions,
        content: api.blocksToPmDoc(parsed.blocks, parsed.sections, api.pmDocOptions(parsed)),
      })
      ed.storage.listNumbering.defs = parsed.numbering
      const state = ed.state
      try {
        const t = performance.now()
        const res = await api.executeTool(ed, { name: test.name, input: test.args }, {})
        const ms = performance.now() - t
        expect(res.isError).not.toBe(true)
        expect(res.mutated).toBe(!read)
        if (read) {
          expect(ed.state.doc).toBe(state.doc)
          expect(ed.state.selection.eq(state.selection)).toBe(true)
        }
        const bytes = read
          ? before
          : Buffer.from(
              await api.saveDocx(
                parsed,
                api.pmDocToSavePlan(ed.getJSON(), parsed.blocks).saveBlocks,
              ),
            )
        if (!read) {
          writeFileSync(join(root, side + '-edited.docx'), bytes)
          const reopened = await api.parseDocx(new Uint8Array(bytes))
          const reopenedDoc = ed.schema.nodeFromJSON(
            api.blocksToPmDoc(reopened.blocks, reopened.sections, api.pmDocOptions(reopened)),
          )
          expect(reopenedDoc.childCount).toBe(3)
          expect([0, 1, 2].map((i) => reopenedDoc.child(i).textContent)).toEqual([
            'left',
            'middle',
            'right',
          ])
          const marks = reopenedDoc.child(1).firstChild.marks
          expect(marks.some((m) => m.type.name === 'bold')).toBe(true)
          expect(marks.some((m) => m.attrs.sizeHalfPoints === 32)).toBe(true)
        }
        const status = await test.verify({
          before,
          after: bytes,
          output: res.output,
          side,
        })
        if (read) expect(status.detail).toBe(true)
        row.editors.push({ side, hash, output: res.output, ms, status })
      } finally {
        ed.destroy()
      }
    }
    expect(row.editors[0].output).toEqual(row.editors[1].output)
    row.passed = true
  })
