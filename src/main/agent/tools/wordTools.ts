import fs from 'fs/promises'
import path from 'path'
import { z } from 'zod'
import type { AgentTool, ToolContext } from './ToolRegistry'
import { AGENT_TOOLS } from '../../../renderer/src/components/word/ai/tools'
import {
  isDocsEditorReady,
  runDocsCommandForPath,
  notifyWordFileChanged,
  withDocumentExecution,
  canFallbackToHeadless,
} from '../runtime/desktopCapabilities'
import {
  blankDocument,
  closeDocument,
  isSideDirty,
  openDocument,
  runTool as runHeadlessTool,
  saveDocument,
  type OpenDocument,
} from '../../docx/headless/headlessDocument'
import { atomicWriteFile } from '../../docx/atomic-write'
import { canonicalizePath } from '../../../shared/paths'

/**
 * R8-C: the GenOffice Word tool catalog as first-class Agent runtime
 * tools. Schemas, descriptions, error texts and semantics are the renderer's
 * AGENT_TOOLS verbatim (single source of truth — the catalog is imported, not
 * copied), with one structural addition: a required `filePath` first parameter,
 * because this agent addresses documents on disk while the in-app catalog
 * binds to the currently open document.
 *
 * Execution routing per call:
 * - live: the file is open in the Word canvas → the MCP bridge drives the
 *   visible editor (same executors, user can watch); a mutated live call is
 *   flushed to disk immediately via save_document so reads stay consistent;
 * - headless: otherwise the file opens in the jsdom engine (R8-B), the same
 *   executeTool runs against it, and a mutated call saves back byte-preserving.
 */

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
  { genoffice: 'get_document_context', ours: 'docx_get_context', bridge: 'read_document', readOnly: true },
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

const FILE_PATH_DESC =
  'Relative or absolute path to the Word (.docx) document this tool operates on'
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
    ...(src.required && src.required.length > 0 ? { required: ['filePath', ...src.required] } : { required: ['filePath'] }),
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

// ---- headless session cache: one editor per file, reused across calls ----

interface HeadlessSession {
  doc: OpenDocument
  mtimeMs: number
  size: number
}
const sessions = new Map<string, HeadlessSession>()

async function headlessSession(fullPath: string, workspaceRoot: string): Promise<HeadlessSession> {
  // canonical key: case / 8.3 short-name / symlink variants of one file must
  // share one session, or two editors cross-save over each other (R8-G fix)
  const key = await canonicalizePath(fullPath, workspaceRoot, {
    realpath: (p) => fs.realpath(p),
    join: (...s) => path.join(...s),
    isAbsolute: (p) => path.isAbsolute(p),
  })
  const stat = await fs.stat(fullPath)
  const existing = sessions.get(key)
  // mtime + size: a same-instant external write or a timestamp-preserving copy
  // must not silently reuse a stale editor
  if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) return existing
  if (existing) closeDocument(existing.doc)
  const bytes = await fs.readFile(fullPath)
  const doc = bytes.byteLength === 0 ? await blankDocument() : await openDocument(new Uint8Array(bytes))
  // a fresh blank document's "file" is born now: mark it as of this open
  const session: HeadlessSession = {
    doc,
    mtimeMs: bytes.byteLength === 0 ? Date.now() : stat.mtimeMs,
    size: bytes.byteLength,
  }
  sessions.set(key, session)
  return session
}

async function headlessSave(fullPath: string, session: HeadlessSession): Promise<void> {
  const bytes = await saveDocument(session.doc)
  await atomicWriteFile(fullPath, Buffer.from(bytes))
  const stat = await fs.stat(fullPath)
  session.mtimeMs = stat.mtimeMs
  session.size = stat.size
  notifyWordFileChanged(fullPath)
}

// ---- routing ----

interface BridgeResult {
  summary?: string
  output?: string
  text?: string
  mutated?: boolean
}

async function runWordTool(spec: WordToolSpec, args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const filePath = typeof args.filePath === 'string' ? args.filePath : ''
  if (!filePath) throw new Error(`${spec.ours}: filePath is required`)
  const fullPath = resolveDocxPath(filePath, ctx.workspaceRoot)
  return withDocumentExecution(fullPath, () => runWordToolUnlocked(spec, args, ctx, fullPath), ctx.signal)
}

async function runWordToolUnlocked(spec: WordToolSpec, args: Record<string, unknown>, ctx: ToolContext, fullPath: string): Promise<string> {

  const nativeAuthor = NATIVE_AUTHOR_TOOLS.has(spec.genoffice)
  const payload: Record<string, unknown> = { ...args }
  delete payload.filePath
  // per-call revision recording (this repo's extension; see schemaWithFilePath)
  const track = payload.trackChanges === true
  const trackAuthor =
    typeof payload.author === 'string' && payload.author && !nativeAuthor
      ? payload.author
      : 'Nexus Agent'

  // live: drive the visible editor when this file is open in the canvas
  // (trackChanges/author stay in the payload — the bridge fork consumes them)
  if (isDocsEditorReady()) {
    try {
      const res = (await runDocsCommandForPath(spec.bridge ?? spec.genoffice, fullPath, payload, ctx)) as BridgeResult
      // durability: a live mutation flushes to disk at once, so a following
      // read (live or headless) sees the same bytes the user sees. Side-state
      // tools (header/footer, watermark, styles…) report mutated:false by
      // in-app semantics, but still require an explicit save here.
      if (res?.mutated || spec.readOnly !== true) {
        try {
          await runDocsCommandForPath('save_document', fullPath, { path: fullPath, overwrite: true })
        } catch (error) {
          throw new Error(`Document was modified but saving could not be confirmed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const text = res?.output ?? res?.text ?? res?.summary ?? ''
      return typeof text === 'string' && text.length > 0 ? text : JSON.stringify(res)
    } catch (error) {
      // not open in the canvas (or the instance just switched documents and
      // its path registration is catching up) → headless; anything else is the
      // tool's own error (validation, stale index…) and must surface as-is
      if (!canFallbackToHeadless(error)) {
        throw error
      }
    }
  }

  // headless: same executors under jsdom, then save back byte-preserving.
  // trackChanges moves into the run options; `author` is stripped only where
  // it is not the tool's own native field (comment author / revision filter).
  const session = await headlessSession(fullPath, ctx.workspaceRoot)
  delete payload.trackChanges
  if (!nativeAuthor) delete payload.author
  const result = await runHeadlessTool(session.doc, spec.genoffice, payload, {
    baseDir: path.dirname(fullPath),
    ...(track ? { trackAuthor } : {}),
    commentAuthor: trackAuthor,
  })
  if (result.isError) throw new Error(result.output)
  // five executors report mutated:false for side-state edits ("written on
  // save" in-app); headless has no autosave, so dirty side state saves too
  if (result.mutated || isSideDirty(session.doc)) await headlessSave(fullPath, session)
  return result.output
}

/** Drop-in teardown for tests / app shutdown. */
export function closeHeadlessSessions(): void {
  for (const session of sessions.values()) closeDocument(session.doc)
  sessions.clear()
}

/** Headless session plumbing for the cloud tools (write_document), sharing this module's cache. */
export async function openHeadlessSessionForTool(
  fullPath: string,
  workspaceRoot = '',
): Promise<{ doc: OpenDocument; save: () => Promise<void> }> {
  const session = await headlessSession(fullPath, workspaceRoot)
  return { doc: session.doc, save: () => headlessSave(fullPath, session) }
}

// ---- tool construction (schema/description from the AGENT_TOOLS catalog) ----

function makeWordTool(spec: WordToolSpec): AgentTool {
  const def = AGENT_TOOLS.find((t) => t.name === spec.genoffice)
  if (!def) throw new Error(`wordTools: no AGENT_TOOLS entry named ${spec.genoffice}`)
  return {
    name: spec.ours,
    description:
      `${def.description} ` +
      '[Routes to the live Word canvas when this file is open in it (edits are visible and flushed to disk), ' +
      'otherwise runs headless against the file and saves it back.]',
    parameters: z.object({ filePath: z.string() }).passthrough(),
    parametersJsonSchema: schemaWithFilePath(def.inputSchema, spec.readOnly !== true),
    isReadOnly: () => spec.readOnly === true,
    isConcurrencySafe: () => spec.readOnly === true,
    execute: (args, context) => runWordTool(spec, args as Record<string, unknown>, context),
  } as AgentTool
}

/** The R8-C catalog: 29 sync tools generated from the renderer's AGENT_TOOLS. */
export const wordTools: AgentTool[] = SPECS.map(makeWordTool)

/** read-only names, for the permission engine's allow list */
export const WORD_READ_ONLY_TOOLS = SPECS.filter((s) => s.readOnly).map((s) => s.ours)
/** mutating names, for the permission engine's edit list */
export const WORD_EDIT_TOOLS = SPECS.filter((s) => !s.readOnly).map((s) => s.ours)
