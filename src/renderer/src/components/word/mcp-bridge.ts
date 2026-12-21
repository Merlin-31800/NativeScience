// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science, 2026-12-19 DW-001: scoped authorization and atomic editing.

import { normalizeKeyPath } from '@shared/paths'
import type { McpCommandMessage } from '../shared/ipc'
import { cancelSessionRequest, runWritingCommand } from './ai/writing'
import { runNativeDraft } from './native-draft'
import { WritingError } from './ai/writing-range'
import {
  canLeaveWriting,
  getWritingGrant,
  getWritingRef,
  type FileActionContext,
} from './file-actions'
import type { AiCommentsAccess, AiDocExtras, AiHeaderFooterAccess } from './ai/tools'
import type { AiNotesAccess } from './ai/note-ops'
import type { AiPageSetupAccess } from './ai/page-setup'
export interface McpBridgeDeps {
  /** live file-action context (refreshed every render by App) */
  getCtx: () => FileActionContext
  /** document-level stores the R8 tool surface needs; wired by App, read lazily per command */
  getComments?: () => AiCommentsAccess | undefined
  getNotes?: () => AiNotesAccess | undefined
  getHf?: () => AiHeaderFooterAccess | undefined
  getPageSetup?: () => AiPageSetupAccess | undefined
  beginDraft?: (sessionId: string, expectedHash: string) => boolean
  saveDraft?: (expectedHash: string) => Promise<string>
  endDraft?: () => void
  getExtras?: () => AiDocExtras | undefined
}

// Opening, binding a chat and saving can each replace the grant without
// changing filePath. The generic window-ready bit doesn't identify that tab.
const READY_POLL_MS = 50
const READY_SLOW_POLL_MS = 1_000
const READY_FAST_WINDOW_MS = 20_000

/** Subscribe the live editor to MCP commands. Returns the unsubscribe function. */
export function installMcpBridge(deps: McpBridgeDeps): () => void {
  const desktop = window.desktop
  if (!desktop?.onMcpCommand || !desktop.reportMcpResult) return () => {}
  let cancelled = false
  let queue: Promise<void> = Promise.resolve()
  const drafts = new Map<string, AbortController>()
  const currentOwnPath = () => normalizeKeyPath(deps.getCtx()?.doc?.filePath ?? '')
  let announcedPath: string | null | undefined
  let announcedGrant: string | null = null
  const announce = () => {
    if (cancelled) return
    const ctx = deps.getCtx()
    if (!ctx?.editor || !ctx.doc || ctx.editor.isDestroyed) return
    const path = currentOwnPath() || null
    const grant = path && deps.beginDraft && getWritingGrant(ctx)
    if (path === announcedPath && (grant ?? null) === announcedGrant) return
    let draftGrant: string | null = null
    if (
      grant &&
      ctx.editor.isEditable &&
      ctx.editor.view.dom.isConnected &&
      !ctx.writingReadOnly &&
      ctx.doc.hash &&
      canLeaveWriting(ctx)
    ) {
      const ref = getWritingRef(ctx)
      if (ref?.sessionId && ref.diskHash === ctx.doc.hash) draftGrant = grant
    }
    if (path === announcedPath && draftGrant === announcedGrant) return
    const info = draftGrant ? { path, draftGrant } : { path }
    desktop.signalMcpReady?.(info)
    announcedPath = path
    announcedGrant = draftGrant
  }
  const unsubscribe = desktop.onMcpCommand(
    (message: McpCommandMessage & { targetPath?: string }) => {
      if (!message || typeof message.requestId !== 'string') return
      // R11 实例端过滤:命令带 targetPath 且与自身文档不一致 → 立即回错误,不执行
      // 所有权不明确时禁止重放。
      if (typeof message.targetPath === 'string') {
        const own = currentOwnPath()
        if (own !== message.targetPath) {
          desktop.reportMcpResult?.({
            requestId: message.requestId,
            ok: false,
            error: '__path_mismatch__',
          })
          return
        }
      }
      // Cancellation cannot wait for the operation it is meant to stop.
      if (String(message.command) === 'cancel_writing') {
        const { sessionId, requestId } = (message.payload ?? {}) as {
          sessionId: string
          requestId: string
        }
        const editor = deps.getCtx()?.editor
        try {
          if (
            !editor ||
            cancelled ||
            !message.targetPath ||
            currentOwnPath() !== message.targetPath
          )
            throw new Error()
          const draft = drafts.get(JSON.stringify([sessionId, requestId]))
          if (draft) draft.abort()
          else cancelSessionRequest(editor, sessionId, requestId)
          desktop.reportMcpResult?.({
            requestId: message.requestId,
            ok: true,
            result: { ok: true },
          })
        } catch {
          desktop.reportMcpResult?.({
            requestId: message.requestId,
            ok: false,
            error: 'GRANT_DENIED',
          })
        }
        return
      }
      const deadline = Date.now() + 55000
      // Register before enqueue so cancellation can stop a pending operation.
      const draft = String(message.command) === 'native_draft' ? new AbortController() : null
      let key = ''
      let timer: ReturnType<typeof setTimeout> | undefined
      if (draft) {
        const { sessionId, requestId } = (message.payload ?? {}) as Record<string, unknown>
        key = JSON.stringify([sessionId, requestId])
        if (drafts.has(key)) {
          desktop.reportMcpResult?.({
            requestId: message.requestId,
            ok: false,
            error: 'GRANT_DENIED',
          })
          return
        }
        drafts.set(key, draft)
        timer = setTimeout(() => draft.abort(), 55000)
      }
      queue = queue.then(async () => {
        try {
          // Other commands may have been running while the editor changed documents.
          if (typeof message.targetPath === 'string' && currentOwnPath() !== message.targetPath) {
            throw new Error('__path_mismatch__')
          }
          const ctx = deps.getCtx()
          if (cancelled || !message.targetPath || !ctx.editor || !ctx.doc)
            throw new WritingError('WRONG_DOCUMENT')
          const name =
            message.command === 'read_document' ? 'get_document_context' : message.command
          const result = draft
            ? await runNativeDraft(
                deps,
                message.payload,
                draft.signal,
                () =>
                  !cancelled && currentOwnPath() === message.targetPath && Date.now() < deadline,
              )
            : await runWritingCommand(ctx.editor, name, message.payload, deadline)
          if (draft) announce()
          desktop.reportMcpResult?.({ requestId: message.requestId, ok: true, result })
        } catch (error) {
          desktop.reportMcpResult?.({
            requestId: message.requestId,
            ok: false,
            error: error instanceof WritingError ? error.message : 'GRANT_DENIED',
          })
        } finally {
          if (draft) {
            clearTimeout(timer)
            drafts.delete(key)
          }
        }
      })
    },
  )
  const startedAt = Date.now()
  let poll: ReturnType<typeof setTimeout>
  const watch = () => {
    if (cancelled) return
    announce()
    const slow = Date.now() - startedAt > READY_FAST_WINDOW_MS
    poll = setTimeout(watch, slow ? READY_SLOW_POLL_MS : READY_POLL_MS)
  }
  watch()
  return () => {
    cancelled = true
    clearTimeout(poll)
    for (const draft of drafts.values()) draft.abort()
    unsubscribe()
  }
}
