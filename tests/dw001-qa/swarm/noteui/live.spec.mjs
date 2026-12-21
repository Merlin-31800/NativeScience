// Exercise the production App notes adapter, live editor, file actions and disk broker.
// React state setters and Electron transport use the existing live-story test host.
import { expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { transformSync } from 'esbuild'
import JSZip from 'jszip'
import { undoDepth } from '@tiptap/pm/history'
import { live } from '../../../dw001-tools/live-story'
import { executeTool } from '../../../../src/renderer/src/components/word/ai/tools'
import { protectedNoteMarkBlock } from '../../../../src/renderer/src/components/word/ai/note-ops'
import { nextNoteId, parseDocx } from '@genoffice/docx-engine'

import { DocxStorage } from '../../../../src/main/docx/storage'
// The test host calls the broker directly. Forward its verified expiry exactly
// as the production docxIpc.activate handler does when returning across IPC.
async function activateLive(path) {
  const activate = DocxStorage.prototype.activate
  const shim = vi
    .spyOn(DocxStorage.prototype, 'activate')
    .mockImplementation(async function (wc, q) {
      const result = await activate.call(this, wc, q)
      if (result.ok && q.action === 'activate') {
        const lease = this.get(wc)
        if (!lease || lease.grantId !== q.grantId) return { ok: false, code: 'WRONG_DOCUMENT' }
        return { ok: true, expiresAt: lease.expires }
      }
      return result
    })
  try {
    const x = await live(path)
    expect(x.file.isWritingReadOnly(x.ctx)).toBe(false)
    return x
  } finally {
    shim.mockRestore()
  }
}
const root = process.env.DW_TOOLS_DIR
const cold = process.env.NOTE_REOPEN

const save = (name, value) =>
  writeFileSync(join(root, name), JSON.stringify(value, null, 2), {
    flag: 'wx',
  })

function adapter(x) {
  const app = readFileSync('src/renderer/src/components/word/App.tsx', 'utf8')
  const key = 'const aiNotesAccess = useMemo<AiNotesAccess>(() => {'
  expect(app).toContain(key)
  const body = app.split(key)[1].split('}, [])')[0]
  const env = {
    reviewCtxRef: { current: x.ctx },
    fileCtxRef: { current: x.ctx },
    terminal: { current: false },
    releasing: { current: false },
    liveFlags: { current: { trackChanges: false } },
    aiNotesMirror: { current: { footnote: null, endnote: null } },
    nextNoteId,
    protectedNoteMarkBlock,
    applyWritingStory: x.file.applyWritingStory,
    getWritingRef: x.file.getWritingRef,
    isWritingReadOnly: x.file.isWritingReadOnly,
  }
  const fn = 'function access(' + Object.keys(env).join(',') + '){' + body + '}'
  const { code } = transformSync(fn, { loader: 'ts' })
  const notes = new Function(code + '\nreturn access')()(...Object.values(env))
  return { notes, env }
}
function noteState(x) {
  return [x.ctx.footnotes, x.ctx.endnotes].map((ns) => ns.map((n) => [n.id, n.text]))
}
const initial = [[['1', 'Foot A']], [['1', 'End A']]]
const final = [[['1', 'Foot B']], [['1', 'End A']]]
if (cold) {
  it('new process opens the saved file through DocxStorage', async () => {
    const x = await activateLive(cold)
    expect(noteState(x)).toEqual(final)
    expect(x.ctx.dirtyRef.current).toBe(false)
    expect(undoDepth(x.editor.state)).toBe(0)
    const refs = []
    x.editor.state.doc.descendants((n) => {
      if (n.type.name === 'docNoteRef') refs.push([n.attrs.kind, String(n.attrs.id)])
    })
    expect(refs).toEqual([
      ['footnote', '1'],
      ['endnote', '1'],
    ])
    save('cold.json', { pid: process.pid, refs, notes: noteState(x) })
  })
} else {
  it('edit_note isolates sibling and supports undo, redo, save and history across the save point', async () => {
    const x = await activateLive()
    const { editor, ctx } = x
    const { notes, env } = adapter(x)
    const steps = []
    const run = (name, input) => {
      const start = performance.now()
      const r = executeTool(
        editor,
        { id: crypto.randomUUID(), name, input },
        {},
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        notes,
      )
      steps.push({ name, input, r, ms: performance.now() - start })

      return r
    }
    const original = editor.state.doc
    const depth = () => undoDepth(editor.state)
    const before = readFileSync(x.path)
    const edit = { kind: 'footnote', id: '1', find: 'A', replace: 'B' }
    expect(noteState(x)).toEqual(initial)
    expect(run('read_notes', {}).output).toContain('Foot A')
    expect(run('edit_note', { id: '1', find: 'A', replace: 'B' }).isError).toBe(true)
    expect(run('edit_note', { ...edit, find: 'missing' }).isError).toBe(true)
    env.liveFlags.current.trackChanges = true
    expect(run('edit_note', edit).isError).toBe(true)
    env.liveFlags.current.trackChanges = false
    ctx.revisionsLocked = true
    expect(run('edit_note', edit).isError).toBe(true)
    ctx.revisionsLocked = false
    ctx.saveInFlightRef.current = true
    expect(run('edit_note', edit).isError).toBe(true)
    ctx.saveInFlightRef.current = false
    expect(depth()).toBe(0)
    expect(ctx.dirtyRef.current).toBe(false)
    expect(editor.state.doc).toBe(original)
    expect(noteState(x)).toEqual(initial)
    expect(run('edit_note', edit).mutated).toBe(true)
    expect(run('read_notes', {}).output).toContain('Foot B')
    expect(noteState(x)).toEqual(final)
    expect(depth()).toBe(1)
    expect(editor.state.doc.content.eq(original.content)).toBe(true)
    expect(ctx.dirtyRef.current).toBe(true)
    expect(editor.commands.undo()).toBe(true)
    expect(noteState(x)).toEqual(initial)
    expect(ctx.dirtyRef.current).toBe(false)
    expect(editor.commands.redo()).toBe(true)
    expect(noteState(x)).toEqual(final)
    expect(ctx.dirtyRef.current).toBe(true)
    expect(readFileSync(x.path)).toEqual(before)
    const start = performance.now()
    const saved = await x.file.saveWriting(ctx, {
      mode: 'save',
      requestId: crypto.randomUUID(),
    })
    const saveMs = performance.now() - start
    expect(saved.status).toBe('saved')
    expect(readdirSync(x.base).filter((s) => s.startsWith('pending-'))).toHaveLength(1)
    expect(ctx.dirtyRef.current).toBe(false)
    const bytes = readFileSync(x.path)
    const [a, b] = await Promise.all(
      [before, bytes].map((d) => JSZip.loadAsync(d, { checkCRC32: true })),
    )
    const parts = (z) =>
      Object.keys(z.files)
        .filter((k) => !z.files[k].dir)
        .sort()
    expect(parts(a)).toEqual(parts(b))
    const changed = []
    for (const f of parts(a)) {
      const left = await a.file(f).async('nodebuffer')
      const right = await b.file(f).async('nodebuffer')
      if (!left.equals(right)) changed.push(f)
    }
    expect(changed).toEqual(['word/footnotes.xml'])
    const parsed = await parseDocx(bytes)
    expect(parsed.footnotes[0].text).toBe('Foot B')
    expect(parsed.endnotes[0].text).toBe('End A')
    expect(editor.commands.undo()).toBe(true)
    expect(noteState(x)).toEqual(initial)
    expect(ctx.dirtyRef.current).toBe(true)
    expect(editor.commands.redo()).toBe(true)
    expect(noteState(x)).toEqual(final)
    expect(ctx.dirtyRef.current).toBe(false)
    expect(readFileSync(x.path)).toEqual(bytes)
    save('live.json', {
      pid: process.pid,
      path: x.path,
      steps,
      changed,
      saveMs,
    })
  })
}
