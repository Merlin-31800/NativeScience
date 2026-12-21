// Executes a real model turn against the registered file tools. No user workspace or remote I/O.
// The model supplies JSON, never JS. File targets and image payloads are bound by this harness.
import { it, expect, vi } from 'vitest'
import { resolve, join, basename } from 'node:path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { closeDocument, openDocument } from '../../../../src/main/docx/headless/headlessDocument'
import JSZip from 'jszip'
const sha = (b) => createHash('sha256').update(b).digest('hex')
const fixture = resolve('tests/dw001-qa/swarm/aidata')
const turnFile = resolve(process.env.DW_AI_TURN)
const raw = readFileSync(turnFile, 'utf8')
  .replace(/^\uFEFF/, '')
  .trim()
const turn = JSON.parse(raw.replace(/^```(?:json)?/, '').replace(/```$/, ''))
const calls = Array.isArray(turn) ? turn : (turn.calls ?? [turn])
const out = resolve('.tmp/airun')
mkdirSync(out, { recursive: true })
const root = mkdtempSync(join(out, 'turn-'))
const filePath = join(root, 'size.docx')
const reports = [],
  registry = new ToolRegistry(),
  sessionId = randomUUID()
const snapshot = () => (existsSync(filePath) ? readFileSync(filePath) : Buffer.alloc(0))
const record = (file, x) => writeFileSync(join(root, file), JSON.stringify(x, null, 2))
const storage = new DocxStorage({
  library: root,
  recovery: root,
  scope: () => ({ workspaceId: 'synthetic', root }),
  owns: () => false,
  pick: async () => null,
  saved: () => {},
})
it('executes the supplied Word tool choices on a new, isolated copy', async () => {
  const blocked = vi.fn(() => {
    throw Error('Network forbidden in DOCX executor')
  })
  vi.stubGlobal('fetch', blocked)
  console.log('TURN', root)
  const source = process.env.DW_AI_INPUT
  const before = source ? readFileSync(source) : null
  if (before) writeFileSync(filePath, before, { flag: 'wx' })
  const tools = [...wordTools, docxCreateTool]
  for (const tool of tools) registry.registerTool(tool)
  record(
    'catalog.json',
    tools.map((t) => ({
      name: t.name,
      description: t.description,
      schema: t.parametersJsonSchema,
    })),
  )
  record('commands.json', turn)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: (cmd, f, p, ctx) => {
      if (
        ctx.sessionId !== sessionId ||
        ctx.sessionId !== p.sessionId ||
        ctx.toolCallId !== p.requestId ||
        resolve(f) !== filePath
      )
        throw Error('GRANT_DENIED')
      return storage.tool(cmd, f, p)
    },
  })
  try {
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.length).toBeLessThanOrEqual(120)
    for (const [index, { name, args }] of calls.entries()) {
      expect(
        tools.some((t) => t.name === name),
        name,
      ).toBe(true)
      const bound = { ...args, filePath }
      if (['docx_insert_picture', 'docx_insert_image'].includes(name)) {
        const img = args.url
        expect(['texture-a.png', 'texture-b.png', 'apparatus.png']).toContain(img)
        bound.url = 'data:image/png;base64,' + readFileSync(join(fixture, img)).toString('base64')
      }
      const start = performance.now(),
        beforeHash = sha(snapshot())
      const result = await registry.executeTool(name, bound, {
        workspaceRoot: root,
        sessionId,
        toolCallId: randomUUID(),
      })
      const bytes = snapshot()
      const row = {
        index,
        name,
        output: result.output,
        error: result.error,
        ms: performance.now() - start,
        beforeHash,
        afterHash: sha(bytes),
      }
      reports.push(row)
      record('receipts.json', reports)
      console.log(index, name, JSON.stringify(result.error || result.output)?.slice(0, 130))
      if (result.error) {
        expect(row.afterHash).toBe(beforeHash)
        break
      }
      if (row.afterHash !== row.beforeHash) {
        await JSZip.loadAsync(bytes, { checkCRC32: true })
        writeFileSync(join(root, 'step-' + index + '.docx'), bytes)
      }
    }
    if (snapshot().length) {
      const doc = await openDocument(snapshot())
      try {
        const blocks = []
        doc.editor.state.doc.forEach((n, pos, i) =>
          blocks.push({
            i,
            type: n.attrs.blockType || n.type.name,
            level: n.attrs.level,
            text: n.textContent,
            wrap: n.attrs.imageWrap ?? undefined,
          }),
        )
        record('blocks.json', blocks)
        record('reopen.json', {
          parts: Object.keys((await JSZip.loadAsync(snapshot())).files),
          text: doc.editor.getText(),
          hash: sha(snapshot()),
          input: source ? basename(source) : null,
        })
      } finally {
        closeDocument(doc)
      }
    }
    if (source) expect(sha(readFileSync(source))).toBe(sha(before))
    expect(blocked).not.toHaveBeenCalled()
    expect(reports.at(-1)?.error).toBeFalsy()
    expect(reports.length).toBe(calls.length)
  } finally {
    closeHeadlessSessions()
    setDesktopCapabilities()
    vi.unstubAllGlobals()
  }
})
