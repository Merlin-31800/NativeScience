import { z } from 'zod'
import type { AgentTool, ToolContext } from '../agent/tools/ToolRegistry'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'
import { CatsItemsError, type CatsItemsService } from './CatsItemsService'
import {
  ITEM_ASSIGNEE_KINDS,
  ITEM_LINK_KINDS,
  ITEM_STATES,
  type AddItemInput,
  type ItemListQuery,
  type ItemListResponse,
  type ItemLinkKind,
} from '../../shared/catsItems'

/**
 * Batch O3-E G3: Cats-internal collaboration tools.
 *
 * These tools reuse the sidecar `items` ledger (Cat Mail, explicit handoff,
 * Cat todos) and are structurally Cats-only: Native chat must never register
 * or allow them (PermissionEngine explicitly denies even under bypass).
 *
 * P2-D (B-ITEMS-UI):
 * - `list_my_handoff_items` / `complete_handoff_item` are preserved by name
 *   and delegate to the canonical Items service (`CatsItemsService.forCat`)
 *   when an Items provider is supplied. `complete_handoff_item` requires
 *   `expected_version`; missing version is rejected without any write (no
 *   last-write-wins).
 * - 14 Orca Items tools (`items_list` .. `items_reopen`) expose canonical
 *   parameters/returns and pass through the 8 canonical error codes unchanged.
 * - These tools never build sidecar paths or inject internal identity headers;
 *   identity is carried exclusively by `CatsItemsService.forCat(catId, runId)`.
 */

export const CATS_COLLAB_TOOL_NAMES = [
  'list_cat_mail',
  'list_my_handoff_items',
  'complete_handoff_item',
  'cat_todo_write',
] as const
export type CatsCollabToolName = (typeof CATS_COLLAB_TOOL_NAMES)[number]

export const CATS_ITEMS_TOOL_NAMES = [
  'items_list',
  'items_show',
  'items_add',
  'items_set',
  'items_comment',
  'items_done',
  'items_cancel',
  'items_link',
  'items_unlink',
  'items_reassign',
  'items_snooze',
  'items_unsnooze',
  'items_decide',
  'items_reopen',
] as const
export type CatsItemsToolName = (typeof CATS_ITEMS_TOOL_NAMES)[number]

export const CATS_COLLAB_ALL_TOOL_NAMES = [
  ...CATS_COLLAB_TOOL_NAMES,
  ...CATS_ITEMS_TOOL_NAMES,
] as const

export type CatsItemsToolAction =
  | 'items_list'
  | 'items_show'
  | 'items_add'
  | 'items_set'
  | 'items_comment'
  | 'items_done'
  | 'items_cancel'
  | 'items_link'
  | 'items_unlink'
  | 'items_reassign'
  | 'items_snooze'
  | 'items_unsnooze'
  | 'items_decide'
  | 'items_reopen'

export type CatsCollabAction =
  | 'list_cat_mail'
  | 'list_my_handoff_items'
  | 'complete_handoff_item'
  | 'todo_get'
  | 'cat_todo_write'
  | CatsItemsToolAction

export interface CatsCollabContext {
  catId: string
  runId?: string
}

export type CatsCollabCaller = (
  action: CatsCollabAction,
  payload: Record<string, unknown>,
  context: CatsCollabContext
) => Promise<unknown>

/** Canonical Items provider (a `CatsItemsService` instance satisfies it). */
export interface CatsCollabItemsProvider {
  forCat(catId: string, runId?: string): CatsItemsService
}

export interface CatsCollabToolsOptions {
  /**
   * Main-process canonical Items service. When supplied, handoff tools and the
   * `items_*` tools run through `forCat(catId, runId)` and therefore through
   * the canonical `/api/cats/items*` endpoints. The caller is only used for
   * legacy actions (Cat Mail / Cat todos) and as a fallback when no Items
   * provider has been wired yet.
   */
  items?: CatsCollabItemsProvider
}

const emptySchema = z.object({})

const itemUidSchema = z
  .string()
  .min(1)
  .max(200)
  .describe('The Orca item_uid (e.g. from items_list / list_my_handoff_items)')

const expectedVersionSchema = z
  .number()
  .int()
  .positive()
  .describe(
    'Required optimistic concurrency version from items_show / list_my_handoff_items; ' +
      'stale versions are rejected with item_changed (no last-write-wins)'
  )

const checkedLinksSchema = z
  .array(
    z.object({
      kind: z.string().min(1).max(64).describe('Link kind (dispatch | pr | url | file | automation)'),
      ref: z.string().min(1).max(2048).describe('Link reference'),
    })
  )
  .max(1000)
  .optional()
  .describe('Optional links snapshot for double optimistic concurrency checks')

const itemWriteBaseShape = {
  item_uid: itemUidSchema,
  expected_version: expectedVersionSchema,
  checked_links: checkedLinksSchema,
}

const completeHandoffItemSchema = z.object({
  item_uid: itemUidSchema.describe('The handoff item_uid assigned to this Cat'),
  expected_version: expectedVersionSchema.describe(
    'Required optimistic concurrency version from list_my_handoff_items (LWW is not allowed)'
  ),
  checked_links: checkedLinksSchema,
  reason: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe('Optional short completion note'),
})

const itemsListSchema = z.object({
  status: z.enum(ITEM_STATES).optional().describe('Filter by item state'),
  include_closed: z.boolean().optional().describe('Include done/canceled items'),
  include_snoozed: z.boolean().optional().describe('Include currently snoozed items'),
  stale_days: z.number().int().min(1).max(365).optional().describe('Stale threshold in days'),
  limit: z.number().int().min(1).max(100).optional().describe('Page size (1..100)'),
  cursor: z.string().min(1).max(1024).optional().describe('Opaque cursor from a previous page'),
})

const itemsShowSchema = z.object({
  item_uid: itemUidSchema,
  events_limit: z.number().int().min(1).max(50).optional().describe('Events per page (1..50)'),
  events_cursor: z.string().min(1).max(64).optional().describe('Event cursor from a previous page'),
})

const addLinkSchema = z.object({
  kind: z.enum(ITEM_LINK_KINDS),
  ref: z.string().min(1).max(2048),
})

const itemsAddSchema = z.object({
  title: z.string().min(1).max(200).describe('Item title'),
  description: z.string().max(20000).optional().describe('Optional full description'),
  done_means: z.string().max(2000).optional().describe('Optional definition of done'),
  cat_id: z.string().min(1).max(200).optional().describe('Optional assigned Cat id'),
  chat_id: z.string().min(1).max(200).optional().describe('Optional chat context id'),
  assignee_kind: z.enum(ITEM_ASSIGNEE_KINDS).optional().describe('bot | group | owner'),
  links: z.array(addLinkSchema).max(1000).optional().describe('Optional initial links'),
  idempotency_key: z
    .string()
    .min(1)
    .max(300)
    .optional()
    .describe('Optional idempotency key for safe retries'),
})

const itemsSetSchema = z.object({
  ...itemWriteBaseShape,
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(20000).optional(),
  done_means: z.string().max(2000).optional(),
  status: z.enum(ITEM_STATES).optional().describe('Target state (comment requires status)'),
  comment: z.string().max(8000).optional().describe('Comment to append with explicit status'),
  reason: z.string().max(8000).optional(),
  wait_note: z.string().max(200).optional(),
  wait_until: z.string().min(1).max(64).optional().describe('ISO-8601 UTC wake time'),
  question: z.string().max(8000).optional().describe('Question for needs_you state'),
  approval_event_id: z.string().min(1).max(64).optional().describe('Approved question event id'),
  force: z.boolean().optional(),
})

const itemsCommentSchema = z.object({
  ...itemWriteBaseShape,
  text: z.string().min(1).max(8000).describe('Comment text'),
})

const itemsDoneSchema = z.object({
  ...itemWriteBaseShape,
  force: z.boolean().optional().describe('Force done despite active work (requires reason)'),
  reason: z.string().max(8000).optional().describe('Completion note / required with force'),
})

const itemsCancelSchema = z.object({
  ...itemWriteBaseShape,
  reason: z.string().min(1).max(8000).describe('Required cancellation reason'),
})

const itemsLinkSchema = z.object({
  ...itemWriteBaseShape,
  kind: z.enum(ITEM_LINK_KINDS).describe('dispatch | pr | url | file | automation'),
  ref: z.string().min(1).max(2048).describe('Link reference'),
})

const itemsUnlinkSchema = z.object({
  ...itemWriteBaseShape,
  kind: z.enum(ITEM_LINK_KINDS).describe('dispatch | pr | url | file | automation'),
  ref: z.string().min(1).max(2048).describe('Link reference to remove'),
})

const itemsReassignSchema = z.object({
  ...itemWriteBaseShape,
  assignee_kind: z.enum(ITEM_ASSIGNEE_KINDS).describe('bot | group | owner'),
  assignee_id: z.string().min(1).max(200).nullable().describe('Target assignee id, or null'),
})

const itemsSnoozeSchema = z.object({
  ...itemWriteBaseShape,
  until: z.string().min(1).max(64).optional().describe('ISO-8601 snooze-until timestamp'),
  days: z.number().int().min(1).max(365).optional().describe('Snooze for N days (1..365)'),
})

const itemsUnsnoozeSchema = z.object({
  ...itemWriteBaseShape,
})

const itemsDecideSchema = z.object({
  ...itemWriteBaseShape,
  decision: z.enum(['approve', 'reject']).describe('Owner decision for a needs_you question'),
  reason: z.string().max(8000).optional(),
})

const itemsReopenSchema = z.object({
  ...itemWriteBaseShape,
  status: z.enum(['planned', 'working']).optional().describe('Target state after reopen'),
  reason: z.string().max(8000).optional(),
})

const collabTodoItemSchema = z.object({
  content: z
    .string()
    .min(1)
    .max(500)
    .describe('Imperative task description, e.g. "Run tests"'),
  status: z
    .enum(['pending', 'in_progress', 'completed', 'deleted'])
    .default('pending')
    .describe('Task state: pending | in_progress | completed | deleted'),
  activeForm: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional present-continuous label while in_progress'),
  active_form: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Snake_case alias of activeForm'),
})

const todoWriteSchema = z.object({
  todos: z
    .array(collabTodoItemSchema)
    .max(200)
    .describe('The full replacement Cat todo list for this Cat (cross-restart persisted)'),
})

export function resolveCatsCollabContext(context: ToolContext): CatsCollabContext {
  let catId = typeof context.catId === 'string' ? context.catId.trim() : ''
  if (!catId && typeof context.sessionId === 'string' && context.sessionId.startsWith('cats:')) {
    const rest = context.sessionId.slice('cats:'.length)
    const sep = rest.indexOf(':')
    const candidate = sep >= 0 ? rest.slice(0, sep) : rest
    if (candidate) catId = candidate
  }
  if (!catId) {
    throw new Error('Cat collaboration tools are only available in an active Cat session')
  }
  const runId =
    typeof context.runId === 'string' && context.runId.trim() ? context.runId.trim() : undefined
  return { catId, runId }
}

function formatToolResult(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return String(value)
  }
}

function compactObject(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

type StructuredErrorLike = {
  code?: unknown
  message?: unknown
  status?: unknown
  details?: unknown
}

function structuredErrorResult(
  code: string,
  message: string,
  status?: number,
  details?: unknown
): string {
  return formatToolResult({
    ok: false,
    error: {
      code,
      message,
      ...(status !== undefined ? { status } : {}),
      ...(details !== undefined ? { details } : {}),
    },
  })
}

function errorToResult(error: unknown): string | null {
  if (error instanceof CatsItemsError) {
    return structuredErrorResult(error.code, error.message, error.status, error.details)
  }
  if (error && typeof error === 'object') {
    const e = error as StructuredErrorLike
    if (typeof e.code === 'string' && e.code.length > 0) {
      const status = typeof e.status === 'number' && Number.isFinite(e.status) ? e.status : undefined
      return structuredErrorResult(
        e.code,
        typeof e.message === 'string' && e.message ? e.message : e.code,
        status,
        e.details
      )
    }
  }
  return null
}

/**
 * Preserve the sidecar/domain response shape while guaranteeing that mutation
 * results always expose a top-level `version` (from `item.version` when the
 * payload only carries it on the item), alongside `action` / `item` / `event(s)`.
 */
function normalizeMutationResult(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  if (record.version !== undefined) return record
  const item = record.item
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const itemVersion = (item as Record<string, unknown>).version
    if (typeof itemVersion === 'number') {
      return { ...record, version: itemVersion }
    }
  }
  return record
}

function requireExpectedVersion(
  args: { item_uid?: unknown; expected_version?: unknown },
  toolName: string
): string | null {
  if (typeof args.item_uid !== 'string' || args.item_uid.trim().length === 0) {
    return structuredErrorResult('invalid_request', `item_uid is required for ${toolName}`, 400)
  }
  if (
    typeof args.expected_version !== 'number' ||
    !Number.isSafeInteger(args.expected_version) ||
    args.expected_version < 1
  ) {
    return structuredErrorResult(
      'invalid_request',
      `expected_version is required for ${toolName} (positive integer; last-write-wins is not allowed)`,
      400
    )
  }
  return null
}

function getItemsService(
  options: CatsCollabToolsOptions | undefined,
  context: CatsCollabContext
): CatsItemsService | null {
  if (!options?.items || typeof options.items.forCat !== 'function') return null
  return options.items.forCat(context.catId, context.runId)
}

async function runItemsCall(
  fn: () => Promise<unknown>,
  transform?: (value: unknown) => unknown
): Promise<string> {
  try {
    const result = await fn()
    return formatToolResult(transform ? transform(result) : result)
  } catch (error) {
    const mapped = errorToResult(error)
    if (mapped !== null) return mapped
    throw error
  }
}

/**
 * Canonical handoff view: list this Cat's items via the canonical Items
 * service, keep legacy `source='explicit_handoff'` rows only, and include
 * closed items so completed handoffs stay visible to the Cat.
 */
async function listHandoffItemsViaService(
  service: CatsItemsService,
  catId: string
): Promise<Record<string, unknown>> {
  const first = await service.list({
    assignee: catId,
    include_closed: true,
    limit: 100,
  })
  const collected = [...(first.items ?? [])]
  let cursor = first.next_cursor ?? null
  let guard = 0
  while (cursor && guard < 20) {
    guard += 1
    const page: ItemListResponse = await service.list({
      assignee: catId,
      include_closed: true,
      limit: 100,
      cursor,
    })
    collected.push(...(page.items ?? []))
    cursor = page.next_cursor ?? null
  }
  const items = collected.filter(item => (item.source ?? null) === 'explicit_handoff')
  return {
    items,
    count: items.length,
    counts: first.counts,
    next_cursor: null,
    read_only: first.read_only === true,
    ...(first.read_only_reason !== undefined ? { read_only_reason: first.read_only_reason } : {}),
  }
}

const itemsToolResultTransform = (value: unknown): unknown => normalizeMutationResult(value)

export function createCatsCollabTools(
  call: CatsCollabCaller,
  options?: CatsCollabToolsOptions
): AgentTool[] {
  return [
    {
      name: 'list_cat_mail',
      description:
        'List Cat Mail messages sent by or addressed to this Cat (pending and replied), ' +
        'using the sidecar Cat Mail ledger. Read-only.',
      parameters: emptySchema,
      searchHint: 'list cat mail inbox messages teammates',
      execute: async (_args: unknown, context: ToolContext) => {
        const result = await call('list_cat_mail', {}, resolveCatsCollabContext(context))
        return formatToolResult(result)
      },
    },
    {
      name: 'list_my_handoff_items',
      description:
        'List explicit handoff items assigned to this Cat, including state/version and summary. Read-only.',
      parameters: emptySchema,
      searchHint: 'list my handoff items assigned tasks',
      execute: async (_args: unknown, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(() => listHandoffItemsViaService(service, ctx.catId))
        }
        const result = await call('list_my_handoff_items', {}, ctx)
        return formatToolResult(result)
      },
    },
    {
      name: 'complete_handoff_item',
      description:
        'Mark a handoff item as done. Only the Cat currently assigned to that item may complete it. ' +
        'expected_version is required (optimistic concurrency; no last-write-wins).',
      parameters: completeHandoffItemSchema,
      searchHint: 'complete handoff item mark done',
      execute: async (
        args: z.infer<typeof completeHandoffItemSchema>,
        context: ToolContext
      ) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'complete_handoff_item')
        if (guardError !== null) return guardError
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () =>
              service.done(args.item_uid, {
                expected_version: args.expected_version,
                ...(args.checked_links !== undefined ? { checked_links: args.checked_links } : {}),
                ...(args.reason !== undefined ? { reason: args.reason } : {}),
              }),
            itemsToolResultTransform
          )
        }
        const payload: Record<string, unknown> = {
          item_uid: args.item_uid,
          expected_version: args.expected_version,
        }
        if (args.checked_links !== undefined) payload.checked_links = args.checked_links
        if (args.reason !== undefined) payload.reason = args.reason
        const result = await call('complete_handoff_item', payload, ctx)
        return formatToolResult(result)
      },
    },
    {
      name: 'cat_todo_write',
      description:
        'Replace this Cat\'s persistent todo list (stored per Cat in the sidecar items ledger, survives restart). ' +
        'Each call replaces the full list; use status "deleted" or omit a task to remove it.',
      parameters: todoWriteSchema,
      searchHint: 'todo list task planning progress cat persistent',
      execute: async (args: z.infer<typeof todoWriteSchema>, context: ToolContext) => {
        const todos = args.todos
          .filter(todo => todo.status !== 'deleted')
          .map(todo => ({
            content: todo.content,
            status: todo.status,
            ...(todo.activeForm || todo.active_form
              ? { activeForm: todo.activeForm ?? todo.active_form }
              : {}),
          }))
        const result = await call(
          'cat_todo_write',
          { todos },
          resolveCatsCollabContext(context)
        )
        return formatToolResult(result)
      },
    },
    {
      name: 'items_list',
      description:
        'List Orca Items visible to this Cat, with counts (open / needs_you / stale), ' +
        'read_only flag and optional state/closed/snooze filters. Read-only.',
      parameters: itemsListSchema,
      searchHint: 'list orca items tasks inbox counts stale snoozed',
      execute: async (args: z.infer<typeof itemsListSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const service = getItemsService(options, ctx)
        const query = compactObject({
          status: args.status,
          include_closed: args.include_closed,
          include_snoozed: args.include_snoozed,
          stale_days: args.stale_days,
          limit: args.limit,
          cursor: args.cursor,
        }) as ItemListQuery
        if (service) {
          return runItemsCall(() => service.list(query))
        }
        return runItemsCall(() => call('items_list', { query }, ctx))
      },
    },
    {
      name: 'items_show',
      description:
        'Show one Orca Item with links, links_fingerprint, mail_summary, wait and recent events. Read-only.',
      parameters: itemsShowSchema,
      searchHint: 'show item detail events links fingerprint',
      execute: async (args: z.infer<typeof itemsShowSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const service = getItemsService(options, ctx)
        const page = compactObject({ limit: args.events_limit, cursor: args.events_cursor })
        if (service) {
          return runItemsCall(() => service.show(args.item_uid, page))
        }
        return runItemsCall(() =>
          call('items_show', { item_uid: args.item_uid, page }, ctx)
        )
      },
    },
    {
      name: 'items_add',
      description:
        'Create a new Orca Item (state planned) and optionally assign it. Returns item/action/version/links.',
      parameters: itemsAddSchema,
      searchHint: 'create add orca item task assign',
      execute: async (args: z.infer<typeof itemsAddSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const service = getItemsService(options, ctx)
        const input = compactObject({
          title: args.title,
          description: args.description,
          done_means: args.done_means,
          cat_id: args.cat_id,
          chat_id: args.chat_id,
          assignee_kind: args.assignee_kind,
          links: args.links,
        }) as unknown as AddItemInput
        if (service) {
          return runItemsCall(() => service.add(input, args.idempotency_key), itemsToolResultTransform)
        }
        return runItemsCall(
          () =>
            call(
              'items_add',
              { input, ...(args.idempotency_key !== undefined ? { idempotency_key: args.idempotency_key } : {}) },
              ctx
            ),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_set',
      description:
        'Update an Orca Item title/description/done_means/status/question/wait fields. ' +
        'Requires item_uid + expected_version (+ optional checked_links); comment requires status.',
      parameters: itemsSetSchema,
      searchHint: 'update set item status edit waiting needs_you',
      execute: async (args: z.infer<typeof itemsSetSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_set')
        if (guardError !== null) return guardError
        const input = compactObject({
          expected_version: args.expected_version,
          checked_links: args.checked_links,
          title: args.title,
          description: args.description,
          done_means: args.done_means,
          status: args.status,
          comment: args.comment,
          reason: args.reason,
          wait_note: args.wait_note,
          wait_until: args.wait_until,
          question: args.question,
          approval_event_id: args.approval_event_id,
          force: args.force,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.set(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_set', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_comment',
      description: 'Append a comment event to an Orca Item with optimistic concurrency.',
      parameters: itemsCommentSchema,
      searchHint: 'comment append note item event',
      execute: async (args: z.infer<typeof itemsCommentSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_comment')
        if (guardError !== null) return guardError
        const input = compactObject({
          text: args.text,
          expected_version: args.expected_version,
          checked_links: args.checked_links,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.comment(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_comment', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_done',
      description:
        'Mark an Orca Item done. Fails with item_has_open_work when active work exists unless force=true with reason.',
      parameters: itemsDoneSchema,
      searchHint: 'done complete finish item force reason',
      execute: async (args: z.infer<typeof itemsDoneSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_done')
        if (guardError !== null) return guardError
        const input = compactObject({
          expected_version: args.expected_version,
          checked_links: args.checked_links,
          force: args.force,
          reason: args.reason,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.done(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_done', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_cancel',
      description: 'Cancel an Orca Item. A non-empty reason is required.',
      parameters: itemsCancelSchema,
      searchHint: 'cancel item reason abort',
      execute: async (args: z.infer<typeof itemsCancelSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_cancel')
        if (guardError !== null) return guardError
        const input = compactObject({
          reason: args.reason,
          expected_version: args.expected_version,
          checked_links: args.checked_links,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.cancel(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_cancel', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_link',
      description: 'Link an Orca Item to dispatch/pr/url/file/automation with checked_links support.',
      parameters: itemsLinkSchema,
      searchHint: 'link item dispatch pr url file automation',
      execute: async (args: z.infer<typeof itemsLinkSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_link')
        if (guardError !== null) return guardError
        const input = compactObject({
          kind: args.kind as ItemLinkKind,
          ref: args.ref,
          expected_version: args.expected_version,
          checked_links: args.checked_links,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.link(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_link', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_unlink',
      description: 'Remove an active link from an Orca Item with optimistic concurrency.',
      parameters: itemsUnlinkSchema,
      searchHint: 'unlink remove link item',
      execute: async (args: z.infer<typeof itemsUnlinkSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_unlink')
        if (guardError !== null) return guardError
        const input = compactObject({
          kind: args.kind as ItemLinkKind,
          ref: args.ref,
          expected_version: args.expected_version,
          checked_links: args.checked_links,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.unlink(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_unlink', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_reassign',
      description: 'Reassign an Orca Item (owner only) to bot/group/owner with optimistic concurrency.',
      parameters: itemsReassignSchema,
      searchHint: 'reassign owner assignee item',
      execute: async (args: z.infer<typeof itemsReassignSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_reassign')
        if (guardError !== null) return guardError
        const input = compactObject({
          assignee_kind: args.assignee_kind,
          assignee_id: args.assignee_id,
          expected_version: args.expected_version,
          checked_links: args.checked_links,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.reassign(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_reassign', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_snooze',
      description: 'Snooze an Orca Item until an ISO timestamp or for N days (owner only).',
      parameters: itemsSnoozeSchema,
      searchHint: 'snooze defer item until days',
      execute: async (args: z.infer<typeof itemsSnoozeSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_snooze')
        if (guardError !== null) return guardError
        const input = compactObject({
          expected_version: args.expected_version,
          checked_links: args.checked_links,
          until: args.until,
          days: args.days,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.snooze(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_snooze', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_unsnooze',
      description: 'Clear the snooze on an Orca Item (owner only).',
      parameters: itemsUnsnoozeSchema,
      searchHint: 'unsnooze wake item clear snooze',
      execute: async (args: z.infer<typeof itemsUnsnoozeSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_unsnooze')
        if (guardError !== null) return guardError
        const input = compactObject({
          expected_version: args.expected_version,
          checked_links: args.checked_links,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.unsnooze(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_unsnooze', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_decide',
      description: 'Approve or reject a needs_you question on an Orca Item (owner only).',
      parameters: itemsDecideSchema,
      searchHint: 'decide approve reject question needs_you item',
      execute: async (args: z.infer<typeof itemsDecideSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_decide')
        if (guardError !== null) return guardError
        const input = compactObject({
          decision: args.decision,
          reason: args.reason,
          expected_version: args.expected_version,
          checked_links: args.checked_links,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.decide(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_decide', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
    {
      name: 'items_reopen',
      description: 'Reopen a done/canceled Orca Item to planned or working (owner only).',
      parameters: itemsReopenSchema,
      searchHint: 'reopen item done canceled planned working',
      execute: async (args: z.infer<typeof itemsReopenSchema>, context: ToolContext) => {
        const ctx = resolveCatsCollabContext(context)
        const guardError = requireExpectedVersion(args, 'items_reopen')
        if (guardError !== null) return guardError
        const input = compactObject({
          status: args.status,
          reason: args.reason,
          expected_version: args.expected_version,
          checked_links: args.checked_links,
        })
        const service = getItemsService(options, ctx)
        if (service) {
          return runItemsCall(
            () => service.reopen(args.item_uid, input as any),
            itemsToolResultTransform
          )
        }
        return runItemsCall(
          () => call('items_reopen', { item_uid: args.item_uid, input }, ctx),
          itemsToolResultTransform
        )
      },
    },
  ]
}

export function registerCatsCollabTools(
  registry: ToolRegistry,
  call: CatsCollabCaller,
  options?: CatsCollabToolsOptions
): void {
  for (const tool of createCatsCollabTools(call, options)) {
    registry.registerTool(tool)
  }
}