// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science, 2026-12-19 DW-001: scoped authorization and atomic editing.
import path from 'node:path'
import { z } from 'zod'
import { requestsWordSelection } from '../../../shared/docxWriting'
import { parseDraftFormatting } from '../../../shared/nativeDraftFormat'
import type { AgentTool, ToolContext } from './ToolRegistry'
import {
  collectStoryRevisions,
  collectRevisions,
} from '../../../renderer/src/components/word/editor/revisions'
import { AGENT_TOOLS } from '../../../renderer/src/components/word/ai/tools'
import { isDocsEditorReady, runDocsCommandForPath } from '../runtime/desktopCapabilities'
import {
  openDocument,
  closeDocument,
  saveDocument,
  runTool,
  isSideDirty,
} from '../../docx/headless/headlessDocument'
import { assertRequest, beginWord, clearWordRequests, once } from './wordStorage'
import { workspaceImageDataUrl } from './wordImage'
import { clearWordDrafts, draftStructure, matchesDraft, ownedDraftRoute, recordDraftCommit, savedDraftStructure, updateDraftVersion } from './wordDraft'

interface WordToolSpec {
  /** AGENT_TOOLS name (single source of schema + description + semantics) */
  genoffice: string
  /** this repo's tool name (docx_ prefix, cc-registry conventions) */
  ours: string
  /** live-bridge command; defaults to the GenOffice name */
  bridge?: string
  readOnly?: boolean
}

const SPECS: WordToolSpec[] = [
  {
    genoffice: 'get_document_context',
    ours: 'docx_get_context',
    bridge: 'read_document',
    readOnly: true,
  },
  { genoffice: 'read_blocks', ours: 'docx_read_blocks', readOnly: true },
  { genoffice: 'insert_content', ours: 'docx_insert_content' },
  { genoffice: 'replace_blocks', ours: 'docx_replace_blocks' },
  { genoffice: 'replace_selection', ours: 'docx_replace_selection' },
  { genoffice: 'apply_ops', ours: 'docx_apply_ops' },
  { genoffice: 'read_revisions', ours: 'docx_read_revisions', readOnly: true },
  { genoffice: 'accept_changes', ours: 'docx_accept_changes' },
  { genoffice: 'reject_changes', ours: 'docx_reject_changes' },
  { genoffice: 'read_comments', ours: 'docx_read_comments', readOnly: true },
  { genoffice: 'reply_comment', ours: 'docx_reply_comment' },
  { genoffice: 'resolve_comment', ours: 'docx_resolve_comment' },
  { genoffice: 'add_comment', ours: 'docx_add_comment' },
  { genoffice: 'delete_comment', ours: 'docx_delete_comment' },
  { genoffice: 'insert_footnote', ours: 'docx_insert_footnote' },
  { genoffice: 'insert_endnote', ours: 'docx_insert_endnote' },
  { genoffice: 'delete_note', ours: 'docx_delete_note' },
  { genoffice: 'edit_note', ours: 'docx_edit_note' },
  { genoffice: 'read_notes', ours: 'docx_read_notes', readOnly: true },
  { genoffice: 'insert_chart', ours: 'docx_insert_chart' },
  { genoffice: 'edit_chart', ours: 'docx_edit_chart' },
  { genoffice: 'set_header_footer', ours: 'docx_set_header_footer' },
  { genoffice: 'set_page_setup', ours: 'docx_set_page_setup' },
  { genoffice: 'insert_section_break', ours: 'docx_insert_section_break' },
  { genoffice: 'define_style', ours: 'docx_define_style' },
  { genoffice: 'list_styles', ours: 'docx_list_styles', readOnly: true },
  { genoffice: 'set_watermark', ours: 'docx_set_watermark' },
  { genoffice: 'insert_text_box', ours: 'docx_insert_text_box' },
  { genoffice: 'insert_picture', ours: 'docx_insert_picture' },
  { genoffice: 'insert_image', ours: 'docx_insert_image' },
  // R8-D: docx_image_search / docx_generate_image / docx_write_document live in
  // wordCloudTools.ts (no filePath/document binding or provider-dependent);
  // create_document is folded into docx_create (content mode).
  // web_search maps to the existing WebSearch tool (no duplicate registration).
]

const FILE_PATH_DESC = 'Relative or absolute path to the Word (.docx) document this tool operates on'
const TRACK_FIELDS_DESC = {
  trackChanges:
    'record this edit as a Word tracked change (revision), so the user can accept/reject it in the Review tab',
  author: 'author name for the tracked change (default "Nexus Agent")',
}

/**
 * GenOffice input schema + the filePath first parameter (the one R8 addition)
 * and, for mutating tools, the optional trackChanges/author pair this repo's
 * live-bridge fork introduced (the in-app catalog records revisions through the
 * panel's Track Changes toggle instead; agent calls need the explicit switch).
 */
/**
 * GenOffice input schema + the filePath first parameter (the one R8 addition)
 * and, where this repo's live-bridge fork needs them, the optional
 * trackChanges/author pair. Restrictions (R8-G adversarial-audit fixes):
 * - `author` collides with three tools that own it natively (add_comment's
 *   comment author, accept/reject_changes' revision filter) — it is NOT
 *   injected there and must NOT be stripped from their payloads;
 * - trackChanges is only advertised on the four executors that consume it
 *   (insert_content / replace_blocks / replace_selection / apply_ops).
 */
export function schemaWithFilePath(
  inputSchema: Record<string, unknown>,
  withTrack: boolean,
): Record<string, unknown> {
  const src = inputSchema as { properties?: Record<string, unknown>; required?: string[] }
  const nativeAuthor = (src.properties ?? {}).author !== undefined
  const extra: Record<string, unknown> = withTrack
    ? {
        trackChanges: { type: 'boolean', description: TRACK_FIELDS_DESC.trackChanges },
        ...(!nativeAuthor ? { author: { type: 'string', description: TRACK_FIELDS_DESC.author } } : {}),
      }
    : {}
  return {
    type: 'object',
    properties: {
      filePath: { type: 'string', description: FILE_PATH_DESC },
      ...extra,
      ...(src.properties ?? {}),
    },
    ...(src.required && src.required.length > 0
      ? { required: ['filePath', ...src.required] }
      : { required: ['filePath'] }),
  }
}

/** tools whose AGENT_TOOLS schema owns `author` natively — never strip/inject it */
const NATIVE_AUTHOR_TOOLS = new Set(['add_comment', 'accept_changes', 'reject_changes'])
/** executors that actually consume the track option (tools.ts executeTool/executeOps) */
const TRACK_CONSUMING_TOOLS = new Set([
  'insert_content',
  'replace_blocks',
  'replace_selection',
  'apply_ops',
])

export function resolveDocxPath(filePath: string, workspaceRoot: string): string {
  return path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.normalize(path.join(workspaceRoot, filePath))
}

// Storage decides whether a lease may be issued. Never let a stale adapter
// authorize an editor that actually opened a restricted package. A recommended
// read-only flag is advisory, and alone does not indicate a modify password.
function checkClosedWrite(doc: Awaited<ReturnType<typeof openDocument>>) {
  if (doc.parsed.protection?.enforced || doc.parsed.writeProtection?.hash) throw new Error('PROTECTED')
}
export function closeHeadlessSessions() {
  clearWordRequests()
  clearWordDrafts()
}
// Compatibility for existing constructors. No unbound two-argument lease.
export async function openHeadlessSessionForTool(
  fullPath: string,
  _workspaceRoot: string,
  ctx?: ToolContext,
) {
  if (!ctx) throw new Error('GRANT_DENIED')
  const lease = await beginWord(ctx, fullPath, 'write')
  const doc = await openDocument(lease.data!)
  try {
    checkClosedWrite(doc)
  } catch (err) {
    closeDocument(doc)
    throw err
  }
  return {
    doc,
    save: async () => {
      try {
        await lease.commit(await saveDocument(doc))
      } finally {
        closeDocument(doc)
      }
    },
  }
}

// Closed reads never expose text. In particular, running a character
// offset against the serialized range would reveal its length through errors.
function validateClosedRead(name: string, args: Record<string, unknown>) {
  if (name !== 'read_blocks') {
    if (Object.keys(args).length) throw new Error('INVALID_INPUT')
    return
  }
  const { startBlockIndex, endBlockIndex, offset = 0 } = args
  if (
    Object.keys(args).some(
      (k) => !['startBlockIndex', 'endBlockIndex', 'includeFormatting', 'offset'].includes(k),
    ) ||
    !Number.isSafeInteger(startBlockIndex) ||
    !Number.isSafeInteger(endBlockIndex) ||
    Number(startBlockIndex) < 0 ||
    Number(endBlockIndex) < Number(startBlockIndex) ||
    !Number.isSafeInteger(offset) ||
    Number(offset) < 0
  )
    throw new Error('INVALID_INPUT')
  if (offset !== 0) throw new Error('NO_ANCHOR')
}

// executeOps reports zero-based validation positions, but its diagnostics can
// quote private values (including embedded newlines). Only inspect the leading
// failure. Runtime errors without a validated position keep the generic code.
function draftBatchFailure(ops: unknown, output: string): string | undefined {
  if (!Array.isArray(ops)) return
  let index: number
  let kind: string
  if (output === 'updateFields TOC must be the only op in its batch') {
    index = ops.findIndex(op => op?.op === 'updateFields' && op.scope === 'TOC')
    if (index < 0) return
    kind = 'TOC_REQUIRES_SEPARATE_BATCH'
  } else {
    if (!output.endsWith('\nNothing was applied (atomic): fix the op(s) and resend the whole batch.')) return
    const match = /^op #(\d{1,10})(?: ([A-Za-z]+))?: /.exec(output)
    if (!match) return
    index = Number(match[1])
    if (index >= ops.length || (match[2] && match[2] !== ops[index]?.op)) return
    const reason = output.slice(match[0].length, match[0].length + 64)
    if (reason.startsWith('unknown op "')) kind = 'UNKNOWN_OP'
    else if (reason.startsWith('must be an object')) kind = 'INVALID_OP_SHAPE'
    else if (reason.startsWith('unknown field(s)')) kind = 'UNKNOWN_FIELD'
    else if (/^(missing target|does not take a target|target requires|unknown nodeType|headingLevel |blockIndexes |range |only selection)/.test(reason))
      kind = 'INVALID_TARGET'
    else if (reason.startsWith('lineSpacing ')) kind = 'INVALID_LINE_SPACING'
    else if (reason.startsWith('fontSize ')) kind = 'INVALID_FONT_SIZE'
    else if (reason.startsWith('baseline ')) kind = 'INVALID_BASELINE'
    else kind = 'INVALID_ARGUMENT'
  }
  return `INVALID_OP_BATCH (op ${index + 1} of ${ops.length}, ${kind}). Nothing was applied.`
}

// Draft responses describe structure and requested formatting. Keep the Host's disk hash and any
// additional editor fields out of model history, including idempotent replays.
const liveReceipt = z.object({
  status: z.enum(['applied', 'read', 'planned', 'unchanged']),
  blocks: z.number().int().nonnegative().safe(),
  structure: z.array(z.tuple([
    z.number().int().nonnegative().safe(),
    z.string().regex(/^(?:P|H[1-9]|heading|list|table|image|protected)$/),
  ])).max(256),
  nextBlockIndex: z.number().int().nonnegative().safe().nullable().optional(),
  deltaBlocks: z.number().int().safe().optional(),
})

function draftReceipt(output: unknown, mutated: boolean, read: boolean, dry: boolean, formats: boolean) {
  const fail = () => new Error('OUTCOME_UNKNOWN')
  if (typeof output !== 'string' || Buffer.byteLength(output) > (formats ? 131072 : 16384)) throw fail()
  let value: unknown
  try { value = JSON.parse(output) } catch { throw fail() }
  const parsed = liveReceipt.safeParse(value)
  if (!parsed.success) throw fail()
  const { status, blocks, structure } = parsed.data
  if ((status === 'applied') !== mutated || (status === 'read') !== read ||
      (status === 'planned') !== dry || structure.some(([i]) => i >= blocks)) throw fail()
  if (formats) {
    try {
      const formatting = parseDraftFormatting((value as { formatting: unknown }).formatting, blocks)
      return { ...parsed.data, formatting }
    } catch { throw fail() }
  }
  return parsed.data
}

export function runRegistered(name: string, raw: Record<string, unknown>, ctx: ToolContext) {
  const spec = SPECS.find((t) => t.genoffice === name)
  const { filePath, ...args } = raw
  if (typeof filePath !== 'string' || !filePath) throw new Error('INVALID_INPUT')
  const fullPath = resolveDocxPath(filePath, ctx.workspaceRoot)
  // Leave the idempotency cache with only the generic error. A replay does not
  // acquire a new storage lease or verify that the bytes still match the draft.
  let batchFailure: string | undefined
  return once(ctx, fullPath, [name, args], async (setReplayReceipt) => {
    if (
      [
        'approvalId',
        'grantId',
        'sendGrantId',
        'requestId',
        'sessionId',
        'gestureId',
        'mode',
        'ref',
        'target',
      ].some((k) => k in args)
    )
      throw new Error('GRANT_DENIED')
    if (
      [
        'password',
        'modifyUnlocked',
        'protection',
        'writeProtection',
        'editRestriction',
        'commentsAllowed',
        'trackChangesForced',
        'removePersonalInfo',
        'unlock',
        'readOnly',
      ].some((k) => k in args)
    )
      throw new Error('PROTECTED')
    if (args.dryRun !== undefined && (name !== 'apply_ops' || typeof args.dryRun !== 'boolean'))
      throw new Error('INVALID_INPUT')
    if (
      name === 'write_document' &&
      args.afterBlockIndex === undefined &&
      args.replaceDocument !== true
    )
      throw new Error('NO_ANCHOR')
    if (
      name === 'write_document' &&
      args.afterBlockIndex !== undefined &&
      (!Number.isSafeInteger(args.afterBlockIndex) || Number(args.afterBlockIndex) < -1)
    )
      throw new Error('NO_ANCHOR')
    if (args.trackChanges === true && !TRACK_CONSUMING_TOOLS.has(name) && name !== 'write_document')
      throw new Error('UNSUPPORTED_RANGE')
    if (
      name === 'write_document' &&
      (typeof args.plan !== 'string' ||
        !args.plan.trim() ||
        'context' in args ||
        'html' in args ||
        'instruction' in args)
    )
      throw new Error('INVALID_INPUT')
    const dry = args.dryRun === true
    const read = spec?.readOnly === true
    // Validate the exact field consumed by the executor before either route.
    if (
      name === 'insert_image' ||
      name === 'insert_picture' ||
      (name === 'set_watermark' && args.image != null)
    ) {
      if (name !== 'set_watermark' && typeof args.url === 'string' && !/^data:/i.test(args.url)) {
        args.url = await workspaceImageDataUrl(args.url, ctx)
        assertRequest(ctx, fullPath)
      }
      const source = name === 'set_watermark' ? args.image : args.url
      if (
        typeof source !== 'string' ||
        !/^data:image\/(png|jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$/i.test(source)
      )
        throw new Error('GRANT_DENIED')
    }
    if (
      name === 'read_blocks' &&
      args.includeFormatting !== undefined &&
      typeof args.includeFormatting !== 'boolean'
    )
      throw new Error('INVALID_INPUT')
    const draftRoute = spec && ownedDraftRoute(ctx, fullPath)
    const formats = name === 'read_blocks' && args.includeFormatting === true
    const needsAnchor =
      (formats && draftRoute !== 'openingOrOpen') ||
      ['replace_selection', 'write_document'].includes(name) ||
      (name === 'insert_content' && args.afterBlockIndex === undefined) ||
      requestsWordSelection(args)
    // The path-specific follow acknowledgement precedes the global ready
    // snapshot. Let main wait for the owner instead of racing its open lease.
    const route = !needsAnchor ? draftRoute : undefined
    if (route === 'openingOrOpen' || isDocsEditorReady()) {
      const native = !!route
      const payload = { sessionId: ctx.sessionId, requestId: ctx.toolCallId, args }
      try {
        const res = (await runDocsCommandForPath(
          native ? 'draft_tool' : spec?.bridge ?? name,
          fullPath,
          native ? { ...payload, tool: name } : payload,
          ctx,
        )) as { output?: string; mutated?: boolean; diskHash?: string }
        assertRequest(ctx, fullPath)
        if (!res || (res.mutated && (read || dry))) throw new Error('OUTCOME_UNKNOWN')
        if (!native) return res.output ?? (res.mutated ? 'applied' : 'planned')
        if (typeof res.mutated !== 'boolean') throw new Error('OUTCOME_UNKNOWN')
        const receipt = draftReceipt(res.output, res.mutated, read, dry, formats)
        if (res.mutated) updateDraftVersion(ctx, fullPath, res.diskHash)
        setReplayReceipt(receipt.status)
        return JSON.stringify(receipt)
      } catch (error) {
        // A different tab (including a blank document) may be ready. Only
        // main's explicit pre-dispatch NO_EDITOR permits a fresh disk lease.
        // Never retry a selection, denial, timeout or unknown write outcome.
        if (needsAnchor || formats || !(error instanceof Error) || !('code' in error) ||
            error.code !== 'NO_EDITOR' ||
            (error.message !== 'NO_EDITOR' && error.message !== 'NO_LIVE_EDITOR_FOR_PATH')) throw error
        assertRequest(ctx, fullPath)
      }
    }
    if (needsAnchor) throw new Error('NO_ANCHOR')
    if (!spec) throw new Error('INVALID_INPUT')
    if (read) validateClosedRead(name, args)
    const lease = await beginWord(ctx, fullPath, read || dry ? 'read' : 'write')
    const draft = matchesDraft(ctx, fullPath, lease.data!)
    const doc = await openDocument(lease.data!)
    try {
      assertRequest(ctx, fullPath)
      if (!dry && !read) checkClosedWrite(doc)
      // A disk lease is not a live selection or a grant to disclose an author's identity.
      // Return counts only. Never reinterpret a live ID or an area as a body ordinal.
      if (name === 'read_revisions' || name === 'accept_changes' || name === 'reject_changes') {
        const stories = collectStoryRevisions(doc.editor.state.doc, doc.parsed)
        if (read)
          return JSON.stringify({
            body: collectRevisions(doc.editor.state.doc).length,
            stories: stories.length,
          })
        if ('ids' in args || ('area' in args && args.area !== 'body')) throw new Error('STALE_RANGE')
        if (stories.length && args.area !== 'body' && !('blockIndex' in args || 'blockRange' in args))
          throw new Error('UNSUPPORTED_RANGE')
        if (
          Object.keys(args).some(
            (k) => !['area', 'all', 'author', 'type', 'before', 'blockIndex', 'blockRange'].includes(k),
          ) ||
          (args.all === true && Object.keys(args).some((k) => k !== 'all' && k !== 'area'))
        )
          throw new Error('INVALID_INPUT')
      }
      const { trackChanges, ...payload } = args
      const author =
        !NATIVE_AUTHOR_TOOLS.has(name) && typeof payload.author === 'string'
          ? payload.author
          : 'Nexus Agent'
      if (!NATIVE_AUTHOR_TOOLS.has(name)) delete payload.author
      let deletedPictures = 0
      const originalBlocks = doc.editor.state.doc.childCount
      const result = await runTool(doc, name, payload, {
        onPicturesRemoved: count => { deletedPictures = count },
        trackAuthor: trackChanges === true ? author : undefined,
        commentAuthor: author,
      })
      if (result.isError) {
        if (draft && name === 'read_blocks') throw new Error('INVALID_BLOCK_RANGE')
        if (draft && name === 'apply_ops') {
          batchFailure = draftBatchFailure(payload.ops, result.output)
          throw new Error('INVALID_OP_BATCH')
        }
        if (draft && name === 'insert_content') throw new Error('INVALID_INSERT')
        if (draft && name === 'replace_blocks') throw new Error('INVALID_REPLACEMENT')
        throw new Error('INVALID_INPUT')
      }
      assertRequest(ctx, fullPath)
      const changed = result.mutated || isSideDirty(doc)
      if (read && changed) throw new Error('OUTCOME_UNKNOWN')
      if (!read && !dry && changed) {
        const saved = await saveDocument(doc)
        const structure = draft ? await savedDraftStructure(saved) : undefined
        const followed = await lease.commit(saved, draft)
        recordDraftCommit(ctx, fullPath, saved, draft, followed)
        if (structure) {
          const removed = deletedPictures > 0 ? { deletedPictures } : {}
          setReplayReceipt(deletedPictures > 0 ? JSON.stringify({ status: 'applied', ...removed }) : 'applied')
          return JSON.stringify({
            status: 'applied',
            ...removed,
            ...structure,
            deltaBlocks: structure.blocks - originalBlocks,
          })
        }
      }
      // Disk access alone does not authorize sending paragraph text to a model.
      if (draft && read && (name === 'get_document_context' || name === 'read_blocks')) {
        const range = name === 'read_blocks'
          ? draftStructure(doc, Number(args.startBlockIndex), Number(args.endBlockIndex))
          : draftStructure(doc)
        return JSON.stringify({ status: 'read', ...range })
      }
      if (read) return JSON.stringify({ blocks: doc.editor.state.doc.childCount, status: 'read' })
      if (!dry && changed && deletedPictures > 0)
        return JSON.stringify({ status: 'applied', deletedPictures })
      return dry ? 'planned' : changed ? 'applied' : 'unchanged'
    } finally {
      closeDocument(doc)
    }
  }).catch((error: unknown) => {
    if (batchFailure && error instanceof Error && error.message === 'INVALID_OP_BATCH')
      throw new Error(batchFailure)
    throw error
  })
}

// ---- tool construction (schema/description from the AGENT_TOOLS catalog) ----

function makeWordTool(spec: WordToolSpec): AgentTool {
  const def = AGENT_TOOLS.find((t) => t.name === spec.genoffice)
  if (!def) throw new Error(`wordTools: no AGENT_TOOLS entry named ${spec.genoffice}`)
  const schema = schemaWithFilePath(def.inputSchema, TRACK_CONSUMING_TOOLS.has(spec.genoffice))
  let description = def.description
  if (spec.genoffice === 'read_blocks') {
    description = 'For a draft created and opened in this turn, read an indexed range directly. includeFormatting=true returns formatting.rows by block without document text or a manual selection. For other files: ' + description
    const properties = schema.properties as Record<string, unknown>
    properties.includeFormatting = { type: 'boolean', description: 'Read formatting in this turn’s open draft or in an approved live selection.' }
    properties.limit = { type: 'integer', minimum: 1, maximum: 64, description: 'Optional page size. In this turn’s draft the default is up to 256 blocks. In a selected range the default is 32 fragments.' }
  }
  if (spec.genoffice === 'insert_picture' || spec.genoffice === 'insert_image') {
    const source = 'Use a PNG or JPEG file (up to 5 MiB and 40 MP) with a workspace-relative path (e.g. figures/chart.png) or a canonical absolute path inside the workspace. A base64 PNG/JPEG/GIF data URL is also supported. No web links.'
    const properties = schema.properties as Record<string, unknown>
    properties.url = { type: 'string', description: source }
    description = (spec.genoffice === 'insert_picture'
      ? 'Insert a picture at a block position. Omit float for inline. For floating pictures supply float.x/y, anchor and wrap. '
      : 'Insert an image at the cursor or end of the document. ') + source
  }
  return {
    name: spec.ours,
    description:
      description +
      (spec.readOnly
        ? ' [Requires explicit document authorization. Closed files return counts only, without text or IDs.' +
          (spec.genoffice === 'get_document_context' || spec.genoffice === 'read_blocks'
            ? ' For unchanged same-session drafts created with draft:true, also returns up to 256 [index, type] pairs. Use docx_read_blocks with inclusive indices for more.'
            : '') + ']'
        : ' [Requires explicit document authorization. Edits to the current multi-step draft are saved on success. Other live edits remain unsaved.]'),
    maxResultSizeChars: Infinity,
    parameters: z.object({ filePath: z.string() }).passthrough(),
    parametersJsonSchema: schema,
    isReadOnly: () => spec.readOnly === true,
    isConcurrencySafe: () => spec.readOnly === true,
    execute: (args, context) => runRegistered(spec.genoffice, args as Record<string, unknown>, context),
  } as AgentTool
}

/** The R8-C catalog: sync tools generated from the renderer's AGENT_TOOLS. */
export const wordTools: AgentTool[] = SPECS.map(makeWordTool)

/** read-only names, for the permission engine's allow list */
export const WORD_READ_ONLY_TOOLS = SPECS.filter((s) => s.readOnly).map((s) => s.ours)
/** mutating names, for the permission engine's edit list */
export const WORD_EDIT_TOOLS = SPECS.filter((s) => !s.readOnly).map((s) => s.ours)
