import { disk, assertVersion, key, fail } from '../docx/atomic-write'
import { ownerForPath } from '../docx/storage'
import { parseDraftFormatting } from '../../shared/nativeDraftFormat'
import * as documents from '../docx/docsBridge'

export type NativeDraft = {
  wc: number
  sessionId: string
  runId: string
  version: string
  used: Set<string>
}

const allowed = new Set([
  'get_document_context', 'read_document', 'read_blocks', 'read_revisions', 'read_comments',
  'read_notes', 'list_styles', 'insert_content', 'replace_blocks', 'apply_ops', 'accept_changes',
  'reject_changes', 'reply_comment', 'resolve_comment', 'add_comment', 'delete_comment',
  'insert_footnote', 'insert_endnote', 'delete_note', 'edit_note', 'insert_chart', 'edit_chart',
  'set_header_footer', 'set_page_setup', 'insert_section_break', 'define_style', 'set_watermark',
  'insert_text_box', 'insert_picture', 'insert_image',
])

type Invocation = {
  sessionId: string
  requestId: string
  tool: string
  args: Record<string, unknown>
}

// A tab can be pending, replaced or editing another path in the same window.
// Only a currently active lease may receive any manuscript command.
export function draftOwner(path: string, draft: NativeDraft) {
  const owner = ownerForPath(path)
  if (!owner || owner.wc !== draft.wc || owner.ref.sessionId !== draft.sessionId ||
      owner.unknown || owner.paused || owner.view || owner.readOnly || owner.copyOnly ||
      owner.encrypted || owner.expires <= Date.now() || !owner.path || key(owner.path) !== key(path) ||
      !documents.isActiveDraftOwner(path, owner.wc)) return
  return owner
}

// Project results before crossing back to the agent. In particular, never forward
// editor markup, user text, document identifiers, exception detail or grants.
function receipt(reply: { output?: string; mutated?: boolean }, q: Invocation) {
  const formats = q.tool === 'read_blocks' && q.args.includeFormatting === true
  if (typeof reply.output !== 'string' || Buffer.byteLength(reply.output) > (formats ? 131072 : 32768) ||
      typeof reply.mutated !== 'boolean') fail('OUTCOME_UNKNOWN')
  let data
  try { data = JSON.parse(reply.output) } catch { fail('OUTCOME_UNKNOWN') }
  const { status, blocks, structure } = data ?? {}
  if (!['applied', 'planned', 'unchanged', 'read'].includes(status) || reply.mutated !== (status === 'applied') ||
      !Number.isSafeInteger(blocks) || blocks < 0 || !Array.isArray(structure) || structure.length > 256)
    fail('OUTCOME_UNKNOWN')
  let prior = -1
  for (const row of structure) {
    if (!Array.isArray(row) || row.length !== 2 || !Number.isSafeInteger(row[0]) ||
        row[0] <= prior || row[0] >= blocks || typeof row[1] !== 'string' ||
        !/^(?:H[1-9]|P|heading|list|table|protected|image)$/.test(row[1])) fail('OUTCOME_UNKNOWN')
    prior = row[0]
  }
  let formatting
  if (formats) {
    if (status !== 'read') fail('OUTCOME_UNKNOWN')
    try { formatting = parseDraftFormatting(data.formatting, blocks) } catch { fail('OUTCOME_UNKNOWN') }
    const indices = new Set(structure.map(([i]: [number, string]) => i))
    if (formatting.rows.some(row => !indices.has(row.blockIndex))) fail('OUTCOME_UNKNOWN')
  }
  return JSON.stringify({ status, blocks, structure, formatting, nextBlockIndex: prior >= 0 && prior + 1 < blocks ? prior + 1 : null,
    ...(reply.mutated && Number.isSafeInteger(data.deltaBlocks) ? { deltaBlocks: data.deltaBlocks } : {}) })
}

export async function runNativeDraft(path: string, draft: NativeDraft, q: Invocation, active: () => boolean) {
  if (q.sessionId !== draft.sessionId || !q.requestId || !allowed.has(q.tool) ||
      !q.args || typeof q.args !== 'object' || Array.isArray(q.args) ||
      Object.keys(q).some(k => !['sessionId', 'requestId', 'tool', 'args'].includes(k)) ||
      draft.used.has(q.requestId) || draft.used.size >= 2048) fail('GRANT_DENIED')
  const current = () => {
    if (!active() || documents.wordDraftTarget() !== draft.wc) fail('GRANT_DENIED')
  }
  // Opening is asynchronous. A negative acknowledgement is safe only BEFORE dispatch.
  const deadline = Date.now() + 5000
  current()
  let owner = ownerForPath(path)
  while ((!owner || !documents.isDraftEditorReady(path, owner.wc, owner.grantId)) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
    current()
    owner = ownerForPath(path)
  }
  if (!owner) fail('NO_EDITOR')
  if (!documents.isDraftEditorReady(path, owner.wc, owner.grantId) ||
      draftOwner(path, draft) !== owner || owner.ref.diskHash !== draft.version) fail('GRANT_DENIED')
  const prior = owner.grantId
  const currentDisk = await disk(path).catch(() => fail('EXTERNAL_MODIFIED'))
  current()
  assertVersion(owner.base, currentDisk)
  if (!documents.isDraftEditorReady(path, owner.wc, prior) ||
      draftOwner(path, draft) !== owner || owner.grantId !== prior || owner.ref.diskHash !== draft.version ||
      currentDisk?.hash !== draft.version || currentDisk.readOnly) fail('EXTERNAL_MODIFIED')
  draft.used.add(q.requestId)
  const reply = await documents.runDocsCommandForPath('native_draft', path, {
    sessionId: q.sessionId, requestId: q.requestId, tool: q.tool, args: q.args, expectedHash: draft.version,
  }).catch((error: unknown) => {
    const msg = error instanceof Error ? error.message : ''
    fail(['GRANT_DENIED','STALE_REVISION','EXTERNAL_MODIFIED','INVALID_INPUT','INVALID_OP_BATCH',
      'INVALID_INSERT','PROTECTED','CANCELED','UNSAFE_ROUNDTRIP','DIRTY_DOCUMENT','UNSUPPORTED_RANGE'].includes(msg)
      ? msg : 'OUTCOME_UNKNOWN')
  }) as { savedHash?: string; output?: string; mutated?: boolean }
  current()
  if (draftOwner(path, draft) !== owner || !reply) fail('OUTCOME_UNKNOWN')
  const output = receipt(reply, q)
  const hash = owner.ref.diskHash
  if (!hash || (reply.mutated ? reply.savedHash !== hash || owner.grantId === prior :
      hash !== draft.version || owner.grantId !== prior || (reply.savedHash !== undefined && reply.savedHash !== hash)))
    fail('OUTCOME_UNKNOWN')
  if (reply.mutated) {
    const saved = await disk(path).catch(() => fail('OUTCOME_UNKNOWN'))
    current()
    assertVersion(owner.base, saved)
    if (draftOwner(path, draft) !== owner || owner.ref.diskHash !== hash || saved?.hash !== hash) fail('OUTCOME_UNKNOWN')
    draft.version = hash
  }
  return { output, mutated: reply.mutated, diskHash: hash }
}
