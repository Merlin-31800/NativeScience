// DW-001 synthetic protection matrix. Only per-run fixture copies enter the broker.
import { expect, it } from 'vitest'
import JSZip from 'jszip'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { parseDocx, saveDocx, hashProtectionPassword } from '@genoffice/docx-engine'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { wordTools } from '../../src/main/agent/tools/wordTools'
import { setDesktopCapabilities } from '../../src/main/agent/runtime/desktopCapabilities'
import { DocxStorage } from '../../src/main/docx/storage'
import { encryptDocx } from '../../src/main/docx/docx-encryption'
import { captureAnchor } from '../../src/renderer/src/components/word/ai/writing'
import { live } from './live-story'
const id = () => crypto.randomUUID()
const root = process.env.DW_TOOLS_DIR!
const original = readFileSync(join(root, 'qa/shared/repeat.docx'))
const ops = [{ op: 'setFont', target: { blockIndexes: [0] }, bold: true }]
async function settings(options: Parameters<typeof saveDocx>[2], source: Uint8Array = original) {
  const parsed = await parseDocx(source)
  return saveDocx(
    parsed,
    parsed.blocks.filter((b) => !b.hidden).map((b) => ({ kind: 'original', docxIndex: b.docxIndex! })),
    options,
  )
}
function disk(bytes: Uint8Array) {
  const base = mkdtempSync(join(root, 'matrix-')),
    path = join(base, 'input.docx')
  writeFileSync(path, bytes, { flag: 'wx' })
  const registry = new ToolRegistry()
  wordTools.forEach((t) => registry.registerTool(t))
  const calls: string[] = []
  const broker = new DocxStorage({
    library: base,
    recovery: base,
    scope: () => ({ workspaceId: 'w', root: base }),
    owns: (wc) => wc === 5,
    pick: async () => null,
    saved: () => {},
  })
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    runDocsCommandForPath: (name: string, p: string, q: any) => {
      calls.push(name)
      return broker.tool(name, p, q)
    },
  } as any)
  const run = (name = 'apply_ops', args: Record<string, unknown> = { ops }) =>
    registry.executeTool(
      'docx_' + name,
      { filePath: path, ...args },
      { workspaceRoot: base, sessionId: 's', toolCallId: id() },
    )
  return { path, broker, run, calls }
}
it.each(['trackedChanges', 'comments', 'readOnly', 'forms'])(
  'CMD-135 PRO-03/04/05/06 headless %s is immutable, even for a tracked edit',
  async (edit) => {
    const data = await settings({ protection: { edit, enforced: true } })
    const { run, path, calls } = disk(data)
    for (const [name, args] of [
      ['apply_ops', { ops, trackChanges: true }],
      ['add_comment', { blockIndex: 0, comment: 'note' }],
      ['accept_changes', { all: true }],
    ] as const) {
      expect((await run(name, args)).error).toBe('PROTECTED')
    }
    expect((await run('apply_ops', { ops, modifyUnlocked: true })).error).toBe('PROTECTED')
    expect(calls).not.toContain('storage.commit')
    expect(readFileSync(path)).toEqual(Buffer.from(data))
  },
)
it('PRO-01 encrypted object requires explicit host challenge; tools cannot pass a secret', async () => {
  const secret = id(),
    bytes = encryptDocx(original, secret)
  const { broker, run, path } = disk(bytes)
  expect((await run()).error).toBe('ENCRYPTION_REQUIRED')
  const q = { workspaceId: 'w', sessionId: 's', mode: 'path' as const, path, requestId: id() }
  try {
    const no = await broker.open(5, q)
    expect(no).toMatchObject({ ok: false, code: 'NEEDS_PASSWORD' })
    expect(no).not.toHaveProperty('data')
    if (no.ok) throw Error('missing challenge')
    const bad = await broker.open(5, { ...q, challengeId: no.challengeId, password: id() })
    expect(bad).toMatchObject({ ok: false, code: 'WRONG_PASSWORD' })
    if (bad.ok) throw Error('unexpected grant')
    const ok = await broker.open(5, { ...q, challengeId: bad.challengeId, password: secret })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(Buffer.from(ok.data)).toEqual(original)
    expect(readFileSync(path).equals(bytes)).toBe(true)
  } finally {
    broker.forget(5)
  }
})
it('CMD-342 advisory flag survives ordinary R8 edits and can be cleared on an authorized save', async () => {
  const { path, run } = disk(await settings({ writeProtection: { recommended: true } }))
  expect((await run()).error).toBeUndefined()
  const data = readFileSync(path)
  expect((await parseDocx(data)).writeProtection?.recommended).toBe(true)
  expect((await parseDocx(await settings({ writeProtection: null }, data))).writeProtection).toBeNull()
})
it('PRO-02 modify password blocks disk edits; live lease requires successful unlock to edit', async () => {
  const secret = id(),
    writeProtection = await hashProtectionPassword(secret)
  const { path, run } = disk(await settings({ writeProtection }))
  expect((await run()).error).toBe('PROTECTED')
  const x = await live(path)
  const target = pick(x)
  x.context.modifyUnlocked = false
  const edit = () => x.call('replace_selection', { html: '耗时 24 ms。' }, target)
  expect((await edit()).isError).toBe(true)
  expect(await x.file.unlockWriting(x.ctx, x.current(), 'modify', id())).toBe(false)
  expect(await x.file.unlockWriting(x.ctx, x.current(), 'modify', secret)).toBe(true)
  x.context.modifyUnlocked = true
  expect((await edit()).error).toBeUndefined()
  await save(x)
  expect((await parseDocx(readFileSync(x.path))).writeProtection?.hash === writeProtection.hash).toBe(
    true,
  )
})
it('PRO-08 wrong credential keeps restriction, verified removal persists', async () => {
  const secret = id()
  const { path } = disk(
    await settings({
      protection: { edit: 'readOnly', enforced: true, ...(await hashProtectionPassword(secret)) },
    }),
  )
  const x = await live(path)
  expect(await x.file.unlockWriting(x.ctx, x.current(), 'restriction', id())).toBe(false)
  expect(x.ctx.protection.enforced).toBe(true)
  expect(await x.file.unlockWriting(x.ctx, x.current(), 'restriction', secret)).toBe(true)
  x.ctx.protection = null
  x.ctx.protectionDirty = true
  await save(x)
  expect((await parseDocx(readFileSync(x.path))).protection?.enforced).toBeFalsy()
})
type Live = Awaited<ReturnType<typeof live>>
function pick(x: Live) {
  x.editor.commands.setTextSelection({ from: 31, to: 19 })
  const anchor = captureAnchor(x.editor, x.current())
  if (!anchor) throw Error('no anchor')
  return { kind: 'anchor' as const, anchor }
}
async function save(x: Live) {
  const result = await x.file.saveWriting(x.ctx, { mode: 'save', requestId: id() })
  expect(result.status, 'code' in result ? result.code : 'save').toBe('saved')
}
it.each(['trackedChanges', 'comments', 'forms', 'readOnly'])(
  'PRO-03/04/05/06 live %s: denies ordinary replacement; only verified operations may run',
  async (edit) => {
    const { path } = disk(await settings({ protection: { edit, enforced: true } }))
    const x = await live(path)
    const { editor, context, ctx, call } = x
    const target = pick(x),
      doc = editor.state.doc
    Object.assign(context, {
      editRestriction: ctx.protection.edit,
      modifyUnlocked: true,
      locked: true,
      trackChangesForced: edit === 'trackedChanges',
      commentsAllowed: edit === 'comments',
    })
    expect(
      (await call('replace_selection', { html: '耗时 24 ms。', trackChanges: false }, target)).isError,
    ).toBe(true)
    expect((await call('apply_ops', { ops })).isError).toBe(true)
    expect(editor.state.doc).toBe(doc)
    if (edit === 'trackedChanges') {
      context.trackChanges = true
      expect((await call('replace_selection', { html: '耗时 24 ms。' }, target)).error).toBeUndefined()
      expect(editor.state.doc.rangeHasMark(19, 31, editor.schema.marks.del)).toBe(true)
      await save(x)
      const after = await parseDocx(readFileSync(x.path))
      expect(after.protection?.enforced).toBe(true)
      expect(after.blocks[0].runs.some((r) => r.ins)).toBe(true)
    } else if (edit === 'comments') {
      editor.setEditable(false, false)
      context.readOnly = true
      const { addCommentAt } = await import('../../src/renderer/src/components/word/review-actions')
      ctx.commentsAllowed = true
      ctx.setComments = (action: any) => {
        ctx.comments = typeof action === 'function' ? action(ctx.comments) : action
      }
      context.applyWritingComment = (range, comment) => !!addCommentAt(ctx, range, comment, '本地')
      const annotate = (occurrence: number) =>
        call(
          'add_comment',
          { blockIndex: 0, text: '反应时间为 24 ms。', occurrence, comment: 'note' },
          target,
        )
      expect((await annotate(1)).isError).toBe(true)
      expect(ctx.comments).toHaveLength(0)
      expect((await annotate(2)).error).toBeUndefined()
      expect(ctx.comments).toHaveLength(1)
      expect(editor.state.doc.textContent).toBe(doc.textContent)
      await save(x)
      const after = await parseDocx(readFileSync(x.path))
      expect(after.comments).toHaveLength(1)
      expect(after.protection?.edit).toBe(edit)
    } else {
      expect(
        (
          await call(
            'add_comment',
            { blockIndex: 0, text: '反应时间为 24 ms。', occurrence: 2, comment: 'note' },
            target,
          )
        ).isError,
      ).toBe(true)
      expect(readFileSync(x.path)).toEqual(readFileSync(path))
    }
  },
)
it('R8-07/08/09 refuses a closed revision broadcast when another part is pending', async () => {
  const bytes = readFileSync(join(root, 'story.docx'))
  const { path, run } = disk(bytes)
  expect(JSON.parse((await run('read_revisions', {})).output)).toEqual({ body: 1, stories: 1 })
  expect((await run('accept_changes', { all: true })).error).toBe('UNSUPPORTED_RANGE')
  expect((await run('reject_changes', { ids: ['r1'] })).error).toBe('STALE_RANGE')
  expect(readFileSync(path).equals(bytes)).toBe(true)
})
it('PRO-07 privacy flag survives R8 save, clears four identifiers without dropping custom data', async () => {
  const zip = await JSZip.loadAsync(original)
  zip.file(
    'docProps/core.xml',
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>creator-1</dc:creator><cp:lastModifiedBy>last-2</cp:lastModifiedBy></cp:coreProperties>',
  )
  zip.file(
    'docProps/app.xml',
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Manager>manager-3</Manager><Company>company-4</Company></Properties>',
  )
  zip.file(
    'docProps/custom.xml',
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"><property name="Retain">spare-5</property></Properties>',
  )
  zip.file(
    'word/settings.xml',
    '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:removePersonalInformation/></w:settings>',
  )
  const { run, path } = disk(await zip.generateAsync({ type: 'uint8array' }))
  expect((await run()).error).toBeUndefined()
  const result = await JSZip.loadAsync(readFileSync(path))
  const meta = await Promise.all(
    ['core', 'app', 'custom'].map((key) => result.file('docProps/' + key + '.xml')!.async('string')),
  )
  expect(meta.join('')).not.toMatch(/creator-1|last-2|manager-3|company-4/)
  expect(meta[2]).toContain('spare-5')
  expect((await parseDocx(readFileSync(path))).removePersonalInfo).toBe(true)
})
