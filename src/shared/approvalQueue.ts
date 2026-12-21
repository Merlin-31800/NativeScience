import type { ApprovalRequest, PermissionMode } from './types'

/** A phone can explicitly request stricter approval than the current desktop default. */
export function shouldAutoApproveOnDesktop(mode: PermissionMode | null, request: ApprovalRequest): boolean {
  return mode === 'bypass' && !request.skipDesktopAutoApproval
}

/**
 * Append-only FIFO permission queue, 1:1 with cc-haha's tool-permission model
 * (PermissionContext.ts createPermissionQueueOps, REPL.tsx renders queue[0]):
 * a second approval-requiring tool APPENDS — it never overwrites the pending
 * head, because every entry owns its own promise resolver. Answering removes
 * exactly that entry; the next card is revealed by the shift.
 */

export function appendApproval(queue: ApprovalRequest[], request: ApprovalRequest): ApprovalRequest[] {
  // Resolve-once semantics: a barrier replay or duplicate event for an id that
  // is already pending must not replace the original entry.
  if (queue.some((item) => item.id === request.id)) return queue
  return [...queue, request]
}

export function removeApproval(queue: ApprovalRequest[], requestId: string): ApprovalRequest[] {
  return queue.filter((item) => item.id !== requestId)
}
