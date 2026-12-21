// Invoke the shipping closed-file registry and DocxStorage with a private synthetic document.
import { it, expect, vi } from 'vitest'
import { readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'

const { edits, test } = createRequire(import.meta.url)('./cases.cjs')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

it('rejects the same ID across kinds, then changes just the endnote', async () => {
  const base = realpathSync(process.env.XNOTE_DIR)
  expect(dirname(base)).toBe(realpathSync(resolve('.tmp/vtable')))
  const filePath = join(base, 'result.docx')
  const registry = new ToolRegistry()
  const receipts = [], events = [], rows = []
  const network = vi.fn(() => { throw Error('offline') })
  vi.stubGlobal('fetch', network)
  const storage = new DocxStorage({
    library: base, recovery: base,
    scope: () => ({ workspaceId: 'fixture', root: base }),
    owns: () => false, pick: async () => null,
    saved: (p, source) => receipts.push([p, source]),
  })
  for (const t of [...wordTools, docxCreateTool]) registry.registerTool(t)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: async (cmd, file, payload, ctx) => {
      if (ctx.sessionId !== payload.sessionId || ctx.toolCallId !== payload.requestId)
        throw Error('GRANT_DENIED')
      events.push(cmd)
      return storage.tool(cmd, file, payload)
    },
  })
  const execute = (tool, args) => registry.executeTool(tool, args, {
    workspaceRoot: base, sessionId: 'fixture', toolCallId: randomUUID(),
  })
  try {
    const seed = join(base, 'seed.docx')
    const created = await execute('docx_create', {
      filePath: seed, content: '<p>left</p><p><b>middle</b></p><p>right</p>',
    })
    expect(created.error).toBeUndefined()
    const before = await test.seed(readFileSync(seed))
    writeFileSync(filePath, before, { flag: 'wx' })
    writeFileSync(join(base, 'input.docx'), before, { flag: 'wx' })
    for (const { key, args, reject } of edits) {
      const count = receipts.length
      events.length = 0
      const t = performance.now()
      const result = await execute('docx_edit_note', { ...args, filePath })
      const ms = performance.now() - t
      const after = readFileSync(filePath)
      rows.push({ key, args, ms, error: result.error, isError: !!result.isError, output: result.output,
        before: sha(before), after: sha(after), events: [...events], writes: receipts.length - count })
      expect(!!result.isError).toBe(reject)
      expect(receipts.length - count).toBe(reject ? 0 : 1)
      expect(events.filter(e => e === 'storage.commit')).toHaveLength(reject ? 0 : 1)
      if (reject) expect(after.equals(before)).toBe(true)
      else await test.verify({ before, after, output: result.output, side: 'local' })
    }
    expect(network).not.toHaveBeenCalled()
  } finally {
    setDesktopCapabilities()
    closeHeadlessSessions()
    vi.unstubAllGlobals()
    writeFileSync(join(base, 'registry.json'), JSON.stringify(rows, null, 2))
  }
})
