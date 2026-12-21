// Native Science DW-001. Only main can authorize a closed document or create target.
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { ToolContext } from './ToolRegistry'
import { runDocsCommandForPath, withDocumentExecution } from '../runtime/desktopCapabilities'

export function assertRequest(ctx: ToolContext, fullPath: string) {
  if (!ctx.sessionId || !ctx.toolCallId || !ctx.workspaceRoot) throw new Error('NO_SESSION')
  if (!fullPath || path.extname(fullPath).toLowerCase() !== '.docx') throw new Error('INVALID_INPUT')
  if (ctx.signal?.aborted) throw new Error('CANCELED')
}
type RequestRecord = { hash: string; result: Promise<string> | null; replayReceipt?: string }
const requests = new Map<string, RequestRecord>()
export function clearWordRequests() {
  requests.clear()
}
export function once(
  ctx: ToolContext,
  fullPath: string,
  input: unknown,
  work: (setReplayReceipt: (receipt: string) => void) => Promise<string>,
) {
  assertRequest(ctx, fullPath)
  const key = JSON.stringify([ctx.workspaceRoot, ctx.sessionId, ctx.toolCallId])
  const canonical = JSON.stringify([fullPath, input], (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  )
  const hash = createHash('sha256').update(canonical).digest('hex')
  const prev = requests.get(key)
  if (prev) {
    if (hash !== prev.hash) throw new Error('IDEMPOTENCY_MISMATCH')
    if (!prev.result) throw new Error('GRANT_DENIED')
    // A retry must not replay a draft's block map without a fresh version check.
    return prev.result.then((value) => prev.replayReceipt ?? value)
  }
  const request: RequestRecord = { hash, result: null }
  const result = withDocumentExecution(
    fullPath,
    async () => {
      assertRequest(ctx, fullPath)
      const { sessionId, toolCallId } = ctx
      const cancel = () => {
        // This travels outside the document queue. The aborted signal must not cancel its own notification.
        void runDocsCommandForPath(
          'cancel_writing',
          fullPath,
          { sessionId, requestId: toolCallId },
          { sessionId, toolCallId },
        ).catch(() => {})
      }
      ctx.signal?.addEventListener('abort', cancel, { once: true })
      try {
        return await work((receipt) => { request.replayReceipt = receipt })
      } finally {
        ctx.signal?.removeEventListener('abort', cancel)
      }
    },
    ctx.signal,
  ).catch((error: unknown) => {
    // Keep the public failure code but never send part names or engine details.
    if (!ctx.signal?.aborted && error instanceof Error && 'code' in error && error.code === 'UNSAFE_ROUNDTRIP')
      throw new Error('UNSAFE_ROUNDTRIP')
    const message = error instanceof Error ? error.message : ''
    throw new Error(
      ctx.signal?.aborted ? 'CANCELED' : /^[A-Z_]{2,48}$/.test(message) ? message : 'IO_FAILED',
    )
  })
  // A read carries the exact authorized selection. Retain only the request fingerprint,
  // never the response promise, even if the same call ID is reused after a tab switch.
  const scopedRead =
    Array.isArray(input) &&
    ['read_blocks', 'get_document_context', 'read_revisions', 'read_comments', 'read_notes', 'list_styles'].includes(input[0])
  if (!scopedRead) request.result = result
  requests.set(key, request)
  if (requests.size > 256) requests.delete(requests.keys().next().value!)
  return result
}

export async function beginWord(ctx: ToolContext, fullPath: string, mode: 'read' | 'write' | 'create') {
  assertRequest(ctx, fullPath)
  const { sessionId, workspaceRoot, toolCallId: requestId } = ctx
  const issued = (await runDocsCommandForPath(
    'storage.begin',
    fullPath,
    { workspaceRoot, sessionId, requestId, mode },
    ctx,
  )) as { token: string; data: Uint8Array | null }
  assertRequest(ctx, fullPath)
  if (
    !issued?.token ||
    (mode === 'create' ? issued.data !== null : !(issued.data instanceof Uint8Array))
  )
    throw new Error('GRANT_DENIED')
  return {
    data: issued.data,
    async commit(data: Uint8Array, draft = false) {
      if (mode === 'read') throw new Error('PROTECTED')
      assertRequest(ctx, fullPath)
      const result = (await runDocsCommandForPath(
        'storage.commit',
        fullPath,
        { sessionId, requestId, token: issued.token, data },
        { sessionId, toolCallId: requestId, signal: ctx.signal, draftPreview: draft },
      )) as { ok: boolean; path: string; followedDraft?: boolean }
      if (result?.ok !== true || !result.path) throw new Error('OUTCOME_UNKNOWN')
      // Only main knows whether it has started opening this particular draft.
      return draft && result.followedDraft === true
    },
  }
}
