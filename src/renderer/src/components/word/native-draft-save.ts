import { canLeaveWriting, getWritingGrant, getWritingRef, isWritingReadOnly, saveWriting } from './file-actions'
import type { FileActionContext } from './file-actions'
import type { DocRequest } from '@shared/docxWriting'
import { sameVersion } from './editor/story-revisions'

type DraftHost = {
  context: () => FileActionContext
  capture: (workspaceId: string, sessionId: string) => (() => boolean) | null
  settled: () => Promise<void>
  unknown: (request: DocRequest) => void
}

/** A single main-process-authorized command against the newly created, visible document.
 * Keep the editor's binding, history and selection. Never open, rebind or save-as here. */
export function createNativeDraftSave(host: DraftHost) {
  let active: { hash: string; owner: () => boolean; valid: () => boolean; stop: () => void } | undefined
  const endDraft = () => {
    active?.stop()
    active = undefined
  }
  const beginDraft = (sessionId: string, expectedHash: string) => {
    const ctx = host.context()
    const editor = ctx.editor
    const path = ctx.doc?.filePath
    const ref = getWritingRef(ctx)
    const owner = ref && host.capture(ref.workspaceId, sessionId)
    const grant = getWritingGrant(ctx)
    if (active || !owner || !owner() || !path || !ref || !grant || !sessionId ||
        ref.sessionId !== sessionId || !expectedHash || ref.diskHash !== expectedHash ||
        !editor || editor.isDestroyed || !editor.isEditable || !editor.view.dom.isConnected ||
        ctx.writingReadOnly || isWritingReadOnly(ctx) || !canLeaveWriting(ctx, ref)) return false
    const root = editor.view.dom.closest('.app')
    if (!root) return false
    // Editing remains available. A competing input invalidates this automatic save.
    let interrupted = false
    const interrupt = () => { interrupted = true }
    const events = ['beforeinput', 'compositionstart', 'keydown', 'paste', 'cut', 'drop', 'pointerdown']
    for (const type of events) root.addEventListener(type, interrupt, true)
    const valid = () => {
      const current = host.context()
      const now = getWritingRef(current)
      return !interrupted && owner() && current.editor === editor && !editor.isDestroyed &&
        editor.isEditable && editor.view.dom.isConnected && !current.writingReadOnly &&
        !current.pendingInput?.() && !isWritingReadOnly(current) && current.doc?.filePath === path &&
        !!now && now.docId === ref.docId && now.workspaceId === ref.workspaceId &&
        now.generation === ref.generation && now.sessionId === sessionId &&
        now.diskHash === expectedHash && getWritingGrant(current) === grant
    }
    active = {
      hash: expectedHash, owner, valid,
      stop() { for (const type of events) root.removeEventListener(type, interrupt, true) },
    }
    return true
  }
  const saveDraft = async (expectedHash: string): Promise<string> => {
    const ticket = active
    if (!ticket || ticket.hash !== expectedHash) throw new Error('GRANT_DENIED')
    // Let the editor's React mirrors (e.g. headers and section changes) commit first.
    await host.settled()
    const ctx = host.context()
    const ref = getWritingRef(ctx)
    const grantId = getWritingGrant(ctx)
    if (active !== ticket || !ticket.valid() || !ref || !grantId ||
        ctx.saveInFlightRef.current || ctx.saveIncompleteRef.current) throw new Error('STALE_RANGE')
    const requestId = crypto.randomUUID()
    const current = () => active === ticket && ticket.valid() && sameVersion(getWritingRef(host.context()), ref)
    const result = await saveWriting(ctx, { mode: 'auto', requestId }, current)
    if (result.status === 'unknown') host.unknown({ requestId, grantId, ref })
    if (result.status === 'incomplete') ctx.saveIncompleteRef.current = true
    if (result.status !== 'saved') throw new Error('code' in result ? result.code : 'OUTCOME_UNKNOWN')
    await host.settled()
    const live = host.context()
    if (active !== ticket || !ticket.owner() || !result.commit.diskHash || result.commit.diskHash !== live.doc?.hash ||
        result.commit.path !== live.doc.filePath || result.commit.grantId !== getWritingGrant(live) ||
        !canLeaveWriting(live, result.ref)) throw new Error('OUTCOME_UNKNOWN')
    return result.commit.diskHash
  }
  return { beginDraft, saveDraft, endDraft, busy: () => !!active }
}
