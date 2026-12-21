// Renderer half of the hidden integration check. No React shell.
import { installMcpBridge } from '../../src/renderer/src/components/word/mcp-bridge'
import { bindWriting, authorizeWriting } from '../../src/renderer/src/components/word/ai/writing'
import { LayoutUndoExtension } from '../../src/renderer/src/components/word/editor/layout-undo-extension'
import {
  collectRevisions,
  planBodyRevisions,
} from '../../src/renderer/src/components/word/editor/revisions'
import {
  readStories,
  commitStories,
} from '../../src/renderer/src/components/word/editor/story-revisions'
import { Editor } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import { editorExtensions } from '../../src/renderer/src/components/word/editor/extensions'
import * as file from '../../src/renderer/src/components/word/file-actions'
import { isDocDirty } from '../../src/renderer/src/components/word/doc-dirty'
import { waitForFullContent } from '../../src/renderer/src/components/word/phased-content'

const dirtyRef = { current: false },
  saveIncompleteRef = { current: false },
  saveInFlightRef = { current: false }
const ed = new Editor({
  element: document.querySelector('#editor') as HTMLElement,
  extensions: [...editorExtensions, LayoutUndoExtension],
  onUpdate: () => {
    dirtyRef.current = true
  },
})
const ctx: any = new Proxy(
  {
    dirtyRef,
    saveIncompleteRef,
    saveInFlightRef,
    editor: ed,
    currentContext: () => ctx,
    writingScope: { workspaceId: 'test', sessionId: 'demo' },
    pendingInput: () => false,
    onWriteProtectionLoaded: () => {},
    setStatus: (s: string) => {
      ctx.status = s
    },
    setDoc: (v: any) => {
      ctx.doc = typeof v === 'function' ? v(ctx.doc) : v
    },
  },
  {
    get(o: any, k: string) {
      if (typeof k === 'string' && k.startsWith('set') && !(k in o)) {
        return (v: any) => {
          o[k[3].toLowerCase() + k.slice(4)] = v
        }
      }
      return o[k]
    },
  },
)
const api = window.desktop
const id = () => crypto.randomUUID()
const snap = () => ({
  dirty: isDocDirty(ctx),
  incomplete: saveIncompleteRef.current,
  undo: ed.can().undo(),
  redo: ed.can().redo(),
  sel: [ed.state.selection.from, ed.state.selection.to],
  text: ed.state.doc.textContent,
  markup:
    ed.state.doc.content.size > 19 &&
    !!ed.state.doc.nodeAt(19)?.marks.some((m) => m.type.name === 'bold'),
  status: ctx.status,
  ref: file.getWritingRef(ctx),
  canLeave: file.canLeaveWriting(ctx),
})
let pass: Promise<boolean>
const save = () => {
  pass = file.save(ctx, false)
}
document.querySelector('button')!.addEventListener('click', save)
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 's') {
    e.preventDefault()
    save()
  }
})
installMcpBridge({ getCtx: () => ctx })
bindWriting(ed, () => ({
  ref: file.getWritingRef(ctx),
  grantId: file.getWritingGrant(ctx),
  readOnly: false,
  loading: false,
  locked: false,
  dirty: isDocDirty(ctx),
  trackChanges: false,
}))
let original: typeof ed.state.doc
let applied: typeof ed.state.doc
let teardowns = 0
api.onTeardown(() => {
  teardowns++
})
api.onCloseCheck(() =>
  api.reportCloseCheck({ dirty: isDocDirty(ctx), autoSave: false, filePath: ctx.doc.filePath }),
)
api.onCloseSaveRequest(() => {
  void file.save(ctx, false).then(api.reportCloseSaveResult)
})
Object.assign(window, {
  probe: {
    async pickEncrypted(password: string) {
      const req = { ...ctx.writingScope, requestId: id(), mode: 'pick' as const }
      const first = await file.openWriting(ctx, req)
      if (first.ok || first.code !== 'NEEDS_PASSWORD' || !first.challengeId) return false
      const wrong = await file.openWriting(ctx, {
        ...req,
        challengeId: first.challengeId,
        password: id(),
      })
      if (wrong.ok || wrong.code !== 'WRONG_PASSWORD' || !wrong.challengeId) return false
      return (await file.openWriting(ctx, { ...req, challengeId: wrong.challengeId, password })).ok
    },
    unlock(password: string) {
      return file.unlockWriting(ctx, file.getWritingRef(ctx)!, 'modify', password)
    },
    count() {
      return {
        ...snap(),
        body: collectRevisions(ed.state.doc).map((r) => r.author),
        hf: readStories(ctx).map((r) => r.author),
      }
    },
    story(
      all: boolean,
      expected: ReturnType<typeof file.getWritingRef>,
      mode: 'accept' | 'reject',
    ) {
      if (!expected) return false
      const picked = readStories(ctx).filter((r) => r.author === '乙')
      const tr = all ? planBodyRevisions(ed, collectRevisions(ed.state.doc), mode) : ed.state.tr
      original = ed.state.doc
      if (!commitStories(ctx, expected, picked, mode, tr, 'turn-test')) return false
      applied = ed.state.doc
      return true
    },
    rollback(turn: string, forward = false) {
      const target = forward ? applied : original
      const tr = ed.state.tr.replaceWith(0, ed.state.doc.content.size, target.content)
      if (!file.prepareWritingStoryRollback(ed, file.getWritingRef(ctx)!, target, tr, turn))
        return false
      ed.view.dispatch(closeHistory(tr))
      return true
    },
    teardowns: () => teardowns,
    authorize(
      requestId: string,
      mode: 'ask' | 'dryRun',
      command: string,
      args: Record<string, unknown>,
    ) {
      return !!authorizeWriting(ed, {
        requestId,
        mode,
        command,
        args,
        ref: file.getWritingRef(ctx)!,
        grantId: file.getWritingGrant(ctx)!,
        target: { kind: 'document' },
      })
    },
    async title(title: string | null) {
      return file.saveWritingTitle(ctx, title)
    },
    png(size: number) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = size
      const g = canvas.getContext('2d')!
      g.fillStyle = '#b451f0'
      g.fillRect(0, 0, size, size)
      return canvas.toDataURL('image/png').split(',')[1]
    },
    async media(data: string) {
      const image = Uint8Array.from(atob(data), (v) => v.charCodeAt(0))
      return file.applyWritingMedia(ctx, file.getWritingRef(ctx)!, {
        'word/media/marker.png': image,
      })
    },
    async template(path: string) {
      return (
        await file.openWriting(ctx, {
          ...ctx.writingScope,
          path,
          mode: 'template',
          requestId: id(),
        })
      ).ok
    },
    async relocate(action: 'move' | 'rename', name?: string) {
      return file.relocateWriting(ctx, action, name)
    },
    async tryOpen(path: string) {
      return (
        await file.openWriting(ctx, { ...ctx.writingScope, path, mode: 'path', requestId: id() })
      ).ok
    },
    async view(v: boolean) {
      return file.setWritingView(ctx, v)
    },
    async legacy(path: string) {
      return file.loadFile(ctx, await api.openDocxPath(path))
    },
    async open(path?: string) {
      const r = await file.openWriting(ctx, {
        ...ctx.writingScope,
        requestId: id(),
        path,
        mode: path ? 'path' : 'new',
      })
      if (!r.ok) throw Error(r.code + ' ' + ctx.status)
      await waitForFullContent()
      api.signalMcpReady({ path: path ?? null })
      return snap()
    },
    edit() {
      ed.commands.setTextSelection({ from: 19, to: 31 })
      ed.commands.insertContent('耗时 24 ms。')
      ed.view.dispatch(closeHistory(ed.state.tr))
      ed.chain().setTextSelection({ from: 19, to: 28 }).toggleMark('bold').run()
      return snap()
    },
    async save(method: string) {
      if (method === 'button') document.querySelector('button')!.click()
      else document.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, key: 's' }))
      return { ok: await pass, ...snap() }
    },
    async commit(mode: any) {
      return { result: await file.saveWriting(ctx, { mode, requestId: id() }), ...snap() }
    },
    async race() {
      const r = file.saveWriting(ctx, { mode: 'save', requestId: id() })
      setTimeout(() => ed.commands.insertContent('并发'), 55)
      return { result: await r, ...snap() }
    },
    async history(redo: boolean) {
      if (!(redo ? ed.commands.redo() : ed.commands.undo())) throw Error('missing history')
      return snap()
    },
    recovery: () => file.writeRecoveryCopy(ctx),
    restore: () => file.restoreWriting(ctx),
    insert: () => {
      ed.commands.insertContent('本地')
      return snap()
    },
    auth: () => ({
      requestId: id(),
      ref: file.getWritingRef(ctx),
      grantId: file.getWritingGrant(ctx),
    }),
    snap,
  },
})
