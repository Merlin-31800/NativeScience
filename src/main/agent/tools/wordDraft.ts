import { createHash } from 'node:crypto'
import type { ToolContext } from './ToolRegistry'
import { closeDocument, openDocument, type OpenDocument } from '../../docx/headless/headlessDocument'

// Process-local provenance only. A lease or live Host verification is still required.
const drafts = new Map<string, { owner: string; version: string; followed: boolean }>()
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const owner = (ctx: ToolContext) =>
  digest(JSON.stringify([ctx.workspaceRoot, ctx.sessionId, ctx.agentId, ctx.agentPath]))

export function clearWordDrafts() {
  drafts.clear()
}

// Routing hint only: main verifies turn, owner, window and disk hash independently.
export function ownedDraftRoute(ctx: ToolContext, path: string) {
  const draft = drafts.get(digest(path))
  if (draft?.owner !== owner(ctx)) return
  return draft.followed ? 'openingOrOpen' : 'closed'
}

// Only accept the verified post-save disk hash returned by main, never a tool argument.
export function updateDraftVersion(ctx: ToolContext, path: string, version: unknown) {
  if (typeof version !== 'string' || !/^[0-9a-f]{64}$/.test(version)) throw new Error('OUTCOME_UNKNOWN')
  const draft = drafts.get(digest(path))
  if (draft && draft.owner === owner(ctx)) draft.version = version
}

export function matchesDraft(ctx: ToolContext, path: string, bytes: Uint8Array) {
  const key = digest(path)
  const draft = drafts.get(key)
  if (!draft) return false
  if (draft.version !== digest(bytes)) {
    drafts.delete(key)
    return false
  }
  return draft.owner === owner(ctx)
}

// Called after atomic storage success. Ordinary creates and other writers revoke provenance.
export function recordDraftCommit(ctx: ToolContext, path: string, bytes: Uint8Array, draft: boolean, followed: boolean) {
  const key = digest(path)
  drafts.delete(key)
  if (!draft || ctx.signal?.aborted) return
  drafts.set(key, { owner: owner(ctx), version: digest(bytes), followed })
  if (drafts.size > 128) drafts.delete(drafts.keys().next().value!)
}

// Only fixed labels and numeric indices. Never echo node attributes, IDs or serialized text.
export function draftStructure(doc: OpenDocument, start = 0, end?: number) {
  const body = doc.editor.state.doc
  const blocks = body.childCount
  const stop = Math.min(blocks, start + 256, end === undefined ? blocks : end + 1)
  const structure: [number, string][] = []
  for (let i = start; i < stop; i++) {
    const node = body.child(i)
    let kind = 'protected'
    switch (node.type.name) {
      case 'docHeading': {
        const level = node.attrs.level
        kind = Number.isInteger(level) && level >= 1 && level <= 9 ? 'H' + level : 'heading'
        break
      }
      case 'docParagraph': kind = 'P'; break
      case 'docTable': kind = 'table'; break
      case 'docListItem': kind = 'list'; break
      case 'docProtected':
        if (node.attrs.blockType === 'image') kind = 'image'
    }
    structure.push([i, kind])
  }
  return { blocks, structure, nextBlockIndex: stop < blocks ? stop : null }
}

// The save plan can coalesce or expand nodes. Use the next tool's actual index space.
export async function savedDraftStructure(bytes: Uint8Array) {
  const doc = await openDocument(bytes)
  try {
    return draftStructure(doc)
  } finally {
    closeDocument(doc)
  }
}
