// Native Science DW-001 story selection and transaction tests. Synthetic files only.
import { expect, afterEach, vi } from 'vitest'
import { join } from 'node:path'
import { readFileSync, copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'

import { openDocument, closeDocument } from '../../src/main/docx/headless/headlessDocument'
import { DocxStorage } from '../../src/main/docx/storage'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../src/main/agent/tools/wordTools'
import { setDesktopCapabilities } from '../../src/main/agent/runtime/desktopCapabilities'
import { normalizeKeyPath } from '../../src/shared/paths'
import { installMcpBridge } from '../../src/renderer/src/components/word/mcp-bridge'
import { collectStoryRevisions } from '../../src/renderer/src/components/word/editor/revisions'
import * as writing from '../../src/renderer/src/components/word/ai/writing'
import type { ChangeRequest } from '@shared/docxWriting'

const root = process.env.DW_TOOLS_DIR!
const fixture = join(root, 'story.docx')
const id = () => crypto.randomUUID()
const close: Array<() => void> = []
afterEach(() => {
  close
    .splice(0)
    .reverse()
    .forEach((f) => f())
  vi.unstubAllGlobals()
  setDesktopCapabilities()
  closeHeadlessSessions()
})
export async function model() {
  const doc = await openDocument(readFileSync(fixture))
  close.push(() => closeDocument(doc))
  const editor = doc.editor
  const stories = collectStoryRevisions(editor.state.doc, doc.parsed)
  return { editor, doc, stories }
}
export async function live(source = fixture) {
  const base = mkdtempSync(join(root, 'stories-'))
  const path = join(base, 'story.docx')
  copyFileSync(source, path)
  await model()
  // jsdom has no CSS.escape; serialize identifiers in the synthetic stylesheet.
  const { default: cssesc } = await import('cssesc')
  if (!globalThis.CSS?.escape)
    vi.stubGlobal('CSS', { escape: (text: string) => cssesc(text, { isIdentifier: true }) })
  vi.stubGlobal('Event', window.Event)
  vi.stubGlobal('CustomEvent', window.CustomEvent)
  const file = await import('../../src/renderer/src/components/word/file-actions')
  const { LayoutUndoExtension } = await import(
    '../../src/renderer/src/components/word/editor/layout-undo-extension'
  )
  const { editorExtensions } = await import('../../src/renderer/src/components/word/editor/extensions')
  const { Editor } = await import('@tiptap/core')
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: [...editorExtensions, LayoutUndoExtension],
  })
  close.push(() => editor.destroy())
  const ctx: any = new Proxy(
    {
      editor,
      dirtyRef: { current: false },
      saveIncompleteRef: { current: false },
      saveInFlightRef: { current: false },
      currentContext: () => ctx,
      writingScope: { workspaceId: 'w', sessionId: 's' },
      pendingInput: () => false,
      onWriteProtectionLoaded: () => {},
      setDoc: (v: any) => {
        ctx.doc = typeof v === 'function' ? v(ctx.doc) : v
      },
    } as any,
    {
      get(o, k) {
        if (typeof k === 'string' && k.startsWith('set') && !(k in o))
          return (v: any) => {
            o[k[3].toLowerCase() + k.slice(4)] = v
          }
        return o[k]
      },
    },
  )
  const broker = new DocxStorage({
    library: base,
    recovery: base,
    scope: () => ({ workspaceId: 'w', root: base }),
    owns: (wc) => wc === 1,
    pick: async () => null,
    saved: () => {},
  })
  close.push(() => broker.forget(1))
  let handle: any, report: any
  ;(window as any).desktop = {
    getRecentFiles: async () => [],
    docxWriting: {
      open: (q: any) => broker.open(1, q),
      activate: (q: any) => broker.activate(1, q),
      save: (q: any) => {
        writeFileSync(join(base, 'pending-' + q.requestId + '.docx'), new Uint8Array(q.data), {
          flag: 'wx',
        })
        return broker.save(1, q)
      },
      unlock: (q: any) => broker.unlock(1, q),
    },
    onMcpCommand(fn: any) {
      handle = fn
      return () => {}
    },
    reportMcpResult(r: any) {
      report(r)
    },
  }
  const loaded = await file.openWriting(ctx, {
    mode: 'path',
    path,
    requestId: id(),
    ...ctx.writingScope,
  })
  expect(loaded.ok, loaded.ok ? 'opened' : loaded.code).toBe(true)
  const current = () => file.getWritingRef(ctx)!
  const { readStories, commitBatch } = await import(
    '../../src/renderer/src/components/word/editor/story-revisions'
  )
  const stories = () => readStories(ctx)
  const context: writing.WritingContext = {
    ref: current(),
    grantId: file.getWritingGrant(ctx),
    readOnly: false,
    locked: false,
    dirty: false,
    loading: false,
    trackChanges: false,
    storyRevisions: stories,
    applyRevisionBatch: (batch, action, expected, turnId) =>
      commitBatch(
        {
          ...ctx,
          currentRef: current,
          commit: (ref, patch, tr) => file.applyWritingStory(ctx, ref, patch, tr),
        },
        batch,
        action,
        expected,
        turnId,
      ),
    prepareWritingStoryRollback: file.prepareWritingStoryRollback,
  }
  close.push(writing.bindWriting(editor, () => ({ ...context, ref: current() })))
  close.push(installMcpBridge({ getCtx: () => ctx }))
  setDesktopCapabilities({
    isDocsEditorReady: () => true,
    runDocsCommandForPath(command: string, p: string, payload: unknown) {
      return new Promise((resolve, reject) => {
        report = (r: any) => (r.ok ? resolve(r.result) : reject(new Error(r.error)))
        handle({ requestId: id(), targetPath: normalizeKeyPath(p), command, payload })
      })
    },
  } as any)
  const registry = new ToolRegistry()
  wordTools.forEach((t) => registry.registerTool(t))
  const credentials = () => ({ requestId: id(), grantId: context.grantId!, ref: current() })
  const call = (
    command: string,
    args: Record<string, unknown>,
    target: ChangeRequest['target'] = { kind: 'document' },
  ) => {
    const i: ChangeRequest = {
      ...credentials(),
      command,
      mode: command === 'read_revisions' ? 'ask' : 'execute',
      target,
      args,
    }
    writing.authorizeWriting(editor, i)
    return registry.executeTool(
      'docx_' + command,
      { filePath: path, ...args },
      { workspaceRoot: base, sessionId: 's', toolCallId: i.requestId },
    )
  }
  return { editor, context, ctx, credentials, call, file, path, current, broker, registry, base }
}
