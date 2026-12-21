/**
 * Orca Items — shared contracts for the typed host bridge (P2-C / B-ITEMS-HOST).
 *
 * Single source of truth for renderer / preload / main:
 *  - item domain types (states, event kinds, link kinds, 8+error codes)
 *  - the 18 `cats-items:*` IPC channel names and their argument/result shapes
 *  - runtime-free input parsers used at the IPC boundary and inside
 *    `CatsItemsService` (invalid ids / missing fields are rejected with
 *    `invalid_request`; unknown transport/identity fields such as `headers`
 *    are dropped and never forwarded to the sidecar)
 *  - sidecar error-code normalization (8 canonical codes + `invalid_request`)
 *
 * This module must stay free of Electron / Node imports so preload, main and
 * (later) renderer can share it.
 */

// ---------------------------------------------------------------------------
// Domain constants / types
// ---------------------------------------------------------------------------

export const ITEM_STATES = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled'] as const
export type ItemState = (typeof ITEM_STATES)[number]

export const ITEM_KINDS = [
  'made',
  'edited',
  'status',
  'commented',
  'linked',
  'reassigned',
  'snoozed',
  'unsnoozed',
  'wait_ended',
] as const
export type ItemKind = (typeof ITEM_KINDS)[number]

export const ITEM_ERROR_CODES = [
  'not_found',
  'item_closed',
  'not_owner',
  'items_read_only',
  'items_unavailable',
  'item_changed',
  'item_has_open_work',
  'question_closed',
] as const
export type ItemErrorCode = (typeof ITEM_ERROR_CODES)[number]

/** Field/limit errors live outside the 8 domain codes (HTTP 400, no side effects). */
export const ITEM_REQUEST_ERROR_CODE = 'invalid_request' as const
export type CatsItemsErrorCode = ItemErrorCode | typeof ITEM_REQUEST_ERROR_CODE

export const ITEM_ERROR_STATUS: Record<CatsItemsErrorCode, number> = {
  not_found: 404,
  item_closed: 409,
  not_owner: 403,
  items_read_only: 409,
  items_unavailable: 503,
  item_changed: 409,
  item_has_open_work: 409,
  question_closed: 409,
  invalid_request: 400,
}

export const ITEM_LINK_KINDS = ['dispatch', 'pr', 'url', 'file', 'automation'] as const
export type ItemLinkKind = (typeof ITEM_LINK_KINDS)[number]

export const ITEM_ASSIGNEE_KINDS = ['bot', 'group', 'owner'] as const
export type ItemAssigneeKind = (typeof ITEM_ASSIGNEE_KINDS)[number]

export const ITEM_LIMITS = {
  title: 200,
  description: 20000,
  done_means: 2000,
  text: 8000,
  question: 8000,
  reason: 8000,
  wait_note: 200,
  links: 1000,
  list_limit_default: 10,
  list_limit_max: 100,
  events_limit_default: 50,
  events_limit_max: 50,
  owed_mail_limit_default: 50,
  owed_mail_limit_max: 100,
  id_max: 200,
  ref_max: 2048,
  cursor_max: 1024,
  idempotency_key_max: 300,
} as const

export interface ItemActor {
  kind: 'owner' | 'cat' | 'orca'
  id: string
  chat_id?: string | null
}

export interface ItemLink {
  kind: ItemLinkKind
  ref: string
  legacy?: boolean
  added_event?: string | null
}

export interface ItemMailSummary {
  owed: number
  sent: number
  last_owed_event?: string | null
}

export interface ItemRecord {
  item_uid: string
  cat_id: string
  title: string
  state: ItemState
  status: ItemState
  version: number
  last_event_id?: number | string | null
  pending_question_uid?: string | null
  source?: string | null
  external_id?: string | null
  created_at?: string | null
  updated_at?: string | null
  terminal_at?: string | null
  closed_at?: string | null
  number?: number | null
  assignee_kind?: ItemAssigneeKind | string
  description?: string
  done_means?: string | null
  chat_id?: string | null
  made_by?: ItemActor | null
  close_note?: string | null
  snoozed_until?: string | null
  snoozed?: boolean
  stale?: boolean
  last_activity_at?: string | null
  others_last_event_id?: number | string | null
  owner_opened_at?: string | null
  question_event?: number | string | null
  wait_event?: number | string | null
  links?: ItemLink[]
  links_fingerprint?: string
  mail_summary?: ItemMailSummary
  read_only?: boolean
  read_only_reason?: string | null
}

export interface ItemEvent {
  id: string
  kind: ItemKind
  action: string | null
  actor: ItemActor
  data: unknown
  mail: 'owed' | 'sent' | null
  created_at: string
  legacy_event_type?: string
  version?: number | null
  seq?: number | null
  from_state?: ItemState | null
  to_state?: ItemState | null
  reason?: string | null
}

export interface ItemWaitRecord {
  wait_id?: string | null
  item_uid?: string | null
  expected_version?: number | null
  wake_at?: string | null
  lease_owner?: string | null
  lease_expires_at?: string | null
  fencing_token?: number | null
  attempt_count?: number | null
  created_at?: string | null
  note?: string | null
}

export interface ItemListQuery {
  status?: ItemState
  /** Legacy alias accepted by the sidecar; must agree with `status` when both are given. */
  state?: ItemState
  cat_id?: string
  assignee?: string
  /** Legacy alias accepted by the sidecar. */
  assignee_id?: string
  chat_id?: string
  include_closed?: boolean
  include_snoozed?: boolean
  stale_days?: number
  limit?: number
  cursor?: string
}

export interface ItemListCounts {
  open: number
  needs_you: number
  stale: number
}

export interface ItemListResponse {
  items: ItemRecord[]
  count: number
  next_cursor?: string | null
  counts: ItemListCounts
  read_only?: boolean
  read_only_reason?: string | null
}

export interface ItemShowPage {
  limit?: number
  cursor?: string
}

export interface ItemShowResponse {
  item: ItemRecord
  links?: ItemLink[]
  links_fingerprint?: string
  mail_summary?: ItemMailSummary
  events?: ItemEvent[]
  next_cursor?: string | null
  events_next_cursor?: string | null
  wait?: ItemWaitRecord | null
  read_only?: boolean
  read_only_reason?: string | null
}

export interface ItemEventsPage {
  limit?: number
  cursor?: string
}

export interface ItemEventsResponse {
  events: ItemEvent[]
  next_cursor?: string | null
  read_only?: boolean
  read_only_reason?: string | null
}

export interface ItemMailSentResponse {
  event_id: string
  mail: 'sent'
  action?: string | null
  chat_id?: string | null
  sent_at?: string | null
  read_only?: boolean
}

export interface CheckedLink {
  kind: string
  ref: string
}

export interface AddItemLinkInput {
  kind: ItemLinkKind
  ref: string
}

export interface AddItemInput {
  title: string
  description?: string
  done_means?: string
  cat_id?: string
  chat_id?: string
  assignee_kind?: ItemAssigneeKind
  links?: AddItemLinkInput[]
}

export interface SetItemInput {
  expected_version: number
  checked_links?: CheckedLink[]
  title?: string
  description?: string
  done_means?: string
  status?: ItemState
  comment?: string
  reason?: string
  wait_note?: string
  wait_until?: string
  question?: string
  approval_event_id?: string
  force?: boolean
}

export interface CommentItemInput {
  text: string
  expected_version: number
  checked_links?: CheckedLink[]
}

export interface DoneItemInput {
  expected_version: number
  checked_links?: CheckedLink[]
  force?: boolean
  reason?: string
}

export interface CancelItemInput {
  reason: string
  expected_version: number
  checked_links?: CheckedLink[]
}

export interface LinkItemInput {
  kind: ItemLinkKind
  ref: string
  expected_version: number
  checked_links?: CheckedLink[]
}

export interface UnlinkItemInput {
  kind: ItemLinkKind
  ref: string
  expected_version: number
  checked_links?: CheckedLink[]
}

export interface ReassignItemInput {
  assignee_kind: ItemAssigneeKind
  assignee_id: string | null
  expected_version: number
  checked_links?: CheckedLink[]
}

export interface SnoozeItemInput {
  expected_version: number
  checked_links?: CheckedLink[]
  until?: string
  days?: number
}

export interface UnsnoozeItemInput {
  expected_version: number
  checked_links?: CheckedLink[]
}

export interface DecideItemInput {
  decision: 'approve' | 'reject'
  reason?: string
  expected_version: number
  checked_links?: CheckedLink[]
}

export interface ReopenItemInput {
  status?: 'planned' | 'working'
  reason?: string
  expected_version: number
  checked_links?: CheckedLink[]
}

export interface OpenedItemInput {
  expected_version?: number
}

export interface ItemMutationResponse {
  item: ItemRecord
  events?: ItemEvent[]
  event?: ItemEvent | null
  action?: string | null
  version?: number
  links?: ItemLink[]
  links_fingerprint?: string
  noop?: boolean
  decision?: 'approve' | 'reject'
  approval_event_id?: string | null
  owed_mail?: unknown
  read_only?: boolean
  read_only_reason?: string | null
}

export interface OwedMailEntry {
  mail_id: string
  action: string
  item_uid: string
  owner_bot_id: string
  chat_id: string
  event_id: string
  kind: ItemKind
  created_at: string
}

export interface OwedMailQuery {
  owner_bot_id?: string
  chat_id?: string
  limit?: number
}

export interface OwedMailResponse {
  mail: OwedMailEntry[]
  count: number
  read_only?: boolean
  read_only_reason?: string | null
}

// ---------------------------------------------------------------------------
// IPC channels (18) + envelope contract
// ---------------------------------------------------------------------------

export const CATS_ITEMS_CHANNELS = {
  list: 'cats-items:list',
  show: 'cats-items:show',
  add: 'cats-items:add',
  set: 'cats-items:set',
  comment: 'cats-items:comment',
  done: 'cats-items:done',
  cancel: 'cats-items:cancel',
  link: 'cats-items:link',
  unlink: 'cats-items:unlink',
  reassign: 'cats-items:reassign',
  snooze: 'cats-items:snooze',
  unsnooze: 'cats-items:unsnooze',
  decide: 'cats-items:decide',
  reopen: 'cats-items:reopen',
  opened: 'cats-items:opened',
  events: 'cats-items:events',
  mailOwed: 'cats-items:mail-owed',
  mailSent: 'cats-items:mail-sent',
} as const

export type CatsItemsChannelKey = keyof typeof CATS_ITEMS_CHANNELS
export type CatsItemsChannel = (typeof CATS_ITEMS_CHANNELS)[CatsItemsChannelKey]

export const CATS_ITEMS_CHANNEL_LIST: readonly CatsItemsChannel[] = Object.freeze([
  CATS_ITEMS_CHANNELS.list,
  CATS_ITEMS_CHANNELS.show,
  CATS_ITEMS_CHANNELS.add,
  CATS_ITEMS_CHANNELS.set,
  CATS_ITEMS_CHANNELS.comment,
  CATS_ITEMS_CHANNELS.done,
  CATS_ITEMS_CHANNELS.cancel,
  CATS_ITEMS_CHANNELS.link,
  CATS_ITEMS_CHANNELS.unlink,
  CATS_ITEMS_CHANNELS.reassign,
  CATS_ITEMS_CHANNELS.snooze,
  CATS_ITEMS_CHANNELS.unsnooze,
  CATS_ITEMS_CHANNELS.decide,
  CATS_ITEMS_CHANNELS.reopen,
  CATS_ITEMS_CHANNELS.opened,
  CATS_ITEMS_CHANNELS.events,
  CATS_ITEMS_CHANNELS.mailOwed,
  CATS_ITEMS_CHANNELS.mailSent,
])

export const CATS_ITEMS_BRIDGE_KEY = 'catsItems' as const

export interface ItemIpcSuccess<T> {
  ok: true
  data: T
}

export interface ItemIpcError {
  code: CatsItemsErrorCode
  message: string
  status: number
  details?: unknown
}

export interface ItemIpcFailure {
  ok: false
  error: ItemIpcError
}

export type ItemIpcEnvelope<T> = ItemIpcSuccess<T> | ItemIpcFailure

/** Argument shapes carried over IPC (one object per channel; unknown fields are dropped). */
export interface CatsItemsChannelArgs {
  'cats-items:list': { query?: ItemListQuery }
  'cats-items:show': { id: string; page?: ItemShowPage }
  'cats-items:add': { input: AddItemInput; idempotencyKey?: string }
  'cats-items:set': { id: string; input: SetItemInput }
  'cats-items:comment': { id: string; input: CommentItemInput }
  'cats-items:done': { id: string; input: DoneItemInput }
  'cats-items:cancel': { id: string; input: CancelItemInput }
  'cats-items:link': { id: string; input: LinkItemInput }
  'cats-items:unlink': { id: string; input: UnlinkItemInput }
  'cats-items:reassign': { id: string; input: ReassignItemInput }
  'cats-items:snooze': { id: string; input: SnoozeItemInput }
  'cats-items:unsnooze': { id: string; input: UnsnoozeItemInput }
  'cats-items:decide': { id: string; input: DecideItemInput }
  'cats-items:reopen': { id: string; input: ReopenItemInput }
  'cats-items:opened': { id: string; input?: OpenedItemInput }
  'cats-items:events': { id: string; page?: ItemEventsPage }
  'cats-items:mail-owed': { query?: OwedMailQuery }
  'cats-items:mail-sent': { eventId: string }
}

export interface CatsItemsChannelResultMap {
  'cats-items:list': ItemListResponse
  'cats-items:show': ItemShowResponse
  'cats-items:add': ItemMutationResponse
  'cats-items:set': ItemMutationResponse
  'cats-items:comment': ItemMutationResponse
  'cats-items:done': ItemMutationResponse
  'cats-items:cancel': ItemMutationResponse
  'cats-items:link': ItemMutationResponse
  'cats-items:unlink': ItemMutationResponse
  'cats-items:reassign': ItemMutationResponse
  'cats-items:snooze': ItemMutationResponse
  'cats-items:unsnooze': ItemMutationResponse
  'cats-items:decide': ItemMutationResponse
  'cats-items:reopen': ItemMutationResponse
  'cats-items:opened': ItemRecord
  'cats-items:events': ItemEventsResponse
  'cats-items:mail-owed': OwedMailResponse
  'cats-items:mail-sent': ItemMailSentResponse
}

/**
 * Typed preload bridge exposed as `window.catsItems` and `window.electronAPI.catsItems`.
 * Every method maps 1:1 to one `cats-items:*` IPC channel and resolves with the
 * `{ ok: true, data } | { ok: false, error }` envelope. No arbitrary path /
 * method / header entry is exposed.
 */
export interface CatsItemsBridge {
  list: (query?: ItemListQuery) => Promise<ItemIpcEnvelope<ItemListResponse>>
  show: (id: string, page?: ItemShowPage) => Promise<ItemIpcEnvelope<ItemShowResponse>>
  add: (input: AddItemInput, idempotencyKey?: string) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  set: (id: string, input: SetItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  comment: (id: string, input: CommentItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  done: (id: string, input: DoneItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  cancel: (id: string, input: CancelItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  link: (id: string, input: LinkItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  unlink: (id: string, input: UnlinkItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  reassign: (id: string, input: ReassignItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  snooze: (id: string, input: SnoozeItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  unsnooze: (id: string, input: UnsnoozeItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  decide: (id: string, input: DecideItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  reopen: (id: string, input: ReopenItemInput) => Promise<ItemIpcEnvelope<ItemMutationResponse>>
  opened: (id: string, input?: OpenedItemInput) => Promise<ItemIpcEnvelope<ItemRecord>>
  events: (id: string, page?: ItemEventsPage) => Promise<ItemIpcEnvelope<ItemEventsResponse>>
  listOwedMail: (query?: OwedMailQuery) => Promise<ItemIpcEnvelope<OwedMailResponse>>
  markMailSent: (eventId: string) => Promise<ItemIpcEnvelope<ItemMailSentResponse>>
}

// Surface the typed Items bridge on the single global `IElectronAPI` contract
// plus a top-level `window.catsItems` handle (spec P0A §4.6).
declare module './types' {
  interface IElectronAPI {
    catsItems?: CatsItemsBridge
  }
}

declare global {
  interface Window {
    catsItems?: CatsItemsBridge
  }
}

// ---------------------------------------------------------------------------
// Errors + normalization
// ---------------------------------------------------------------------------

export class CatsItemsValidationError extends Error {
  readonly code = ITEM_REQUEST_ERROR_CODE
  readonly status = 400
  constructor(message: string) {
    super(message)
    this.name = 'CatsItemsValidationError'
  }
}

function fail(message: string): never {
  throw new CatsItemsValidationError(message)
}

export function isItemErrorCode(value: unknown): value is ItemErrorCode {
  return typeof value === 'string' && (ITEM_ERROR_CODES as readonly string[]).includes(value)
}

export function isCatsItemsErrorCode(value: unknown): value is CatsItemsErrorCode {
  return value === ITEM_REQUEST_ERROR_CODE || isItemErrorCode(value)
}

const CODE_ALIASES: Record<string, CatsItemsErrorCode> = {
  // canonical
  not_found: 'not_found',
  item_closed: 'item_closed',
  not_owner: 'not_owner',
  items_read_only: 'items_read_only',
  items_unavailable: 'items_unavailable',
  item_changed: 'item_changed',
  item_has_open_work: 'item_has_open_work',
  question_closed: 'question_closed',
  invalid_request: 'invalid_request',
  // legacy / upstream / sidecar aliases
  item_not_found: 'not_found',
  not_handoff_item: 'not_found',
  handoff_item_not_found: 'not_found',
  closed: 'item_closed',
  already_closed: 'item_closed',
  owner_required: 'not_owner',
  forbidden: 'not_owner',
  forbidden_not_assignee: 'not_owner',
  not_allowed: 'not_owner',
  approval_owner_required: 'not_owner',
  read_only: 'items_read_only',
  db_read_only: 'items_read_only',
  dbreadonlymodeerror: 'items_read_only',
  items_readonly: 'items_read_only',
  unavailable: 'items_unavailable',
  internal_db_error: 'items_unavailable',
  storage_unavailable: 'items_unavailable',
  handoff_unavailable: 'items_unavailable',
  cats_sidecar_unavailable: 'items_unavailable',
  cats_sidecar_starting: 'items_unavailable',
  items_error: 'items_unavailable',
  version_conflict: 'item_changed',
  stale_fencing_token: 'item_changed',
  stale_version: 'item_changed',
  conflict: 'item_changed',
  approval_required: 'question_closed',
  has_open_work: 'item_has_open_work',
  validation_error: 'invalid_request',
  bad_request: 'invalid_request',
  unprocessable_entity: 'invalid_request',
  request_invalid: 'invalid_request',
}

/** Infer a canonical error code from free-form legacy `detail` / message text. */
export function inferItemsErrorCodeFromText(text: unknown): CatsItemsErrorCode | null {
  if (typeof text !== 'string' || !text.trim()) return null
  const t = text.toLowerCase()
  if (/read[\s_-]*only|write[\s_-]*floor|immutable/.test(t)) return 'items_read_only'
  if (/open[\s_-]*work|active\s+(work|dispatch|run)/.test(t)) return 'item_has_open_work'
  if (/question[\s_-]*closed|approval_event|pending question|approval required|question is not/.test(t)) {
    return 'question_closed'
  }
  if (/item\s+(is\s+)?closed|already\s+(done|cancel+ed|closed|completed)|terminal state|illegal[\s_-]*transition/.test(t)) {
    return 'item_closed'
  }
  if (/not[\s_-]*found|does not exist|no such item|missing item|unknown item/.test(t)) return 'not_found'
  if (/invalid|required|must be|must not|missing|too long|too short|at most|at least|unsupported|unknown (field|state|kind)|out of range|malformed/.test(t)) {
    return 'invalid_request'
  }
  if (/item[\s_-]*changed|version|re-?read|stale|concurrent|conflict|checked_links|links? (have |has )?changed/.test(t)) {
    return 'item_changed'
  }
  if (/not[\s_-]*owner|owner[\s_-]*required|forbidden|permission|not allowed|not[\s_-]*assignee|assignee|made_by|cat_\s*scope/.test(t)) {
    return 'not_owner'
  }
  if (/unavailable|not ready|not started|storage error|database|sqlite|sidecar|backend|closed worker|failed worker/.test(t)) {
    return 'items_unavailable'
  }
  return null
}

export function statusFallbackErrorCode(status: unknown): CatsItemsErrorCode {
  const s = typeof status === 'number' ? status : 0
  if (s === 400 || s === 422) return 'invalid_request'
  if (s === 401 || s === 403) return 'not_owner'
  if (s === 404) return 'not_found'
  if (s === 409) return 'item_changed'
  if (s === 410) return 'item_closed'
  if (s === 503 || s === 500 || s === 502 || s === 504) return 'items_unavailable'
  return 'items_unavailable'
}

/**
 * Normalize a sidecar error code / HTTP status / legacy text into one of the
 * 8 canonical codes or `invalid_request`.
 */
export function normalizeItemsErrorCode(
  rawCode: unknown,
  status?: unknown,
  message?: unknown,
  detail?: unknown
): CatsItemsErrorCode {
  let codeText = ''
  if (typeof rawCode === 'string') {
    codeText = rawCode.trim().toLowerCase()
  } else if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
    codeText = `http_${rawCode}`
  }
  const aliased = codeText ? CODE_ALIASES[codeText] : undefined
  if (aliased) return aliased

  const text = [typeof message === 'string' ? message : '', typeof detail === 'string' ? detail : '']
    .filter(Boolean)
    .join(' ')
  const inferred = inferItemsErrorCodeFromText(text)
  if (inferred) return inferred

  const httpMatch = /^http_(\d{3})$/.exec(codeText)
  if (httpMatch) {
    const httpStatus = Number(httpMatch[1])
    if (httpStatus === 409 && typeof status === 'number' && status === 409) return 'item_changed'
    return statusFallbackErrorCode(httpStatus)
  }
  return statusFallbackErrorCode(status)
}

// ---------------------------------------------------------------------------
// Pure input validation / sanitization
// ---------------------------------------------------------------------------

const ITEM_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,199}$/
const TOKEN_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const EVENT_KEY_RE = /^[eE]?[1-9]\d{0,18}$/
const EVENT_CURSOR_RE = /^[eE]?[1-9]\d{0,18}$/
const LIST_CURSOR_RE = /^[A-Za-z0-9_-]{1,1024}$/
const IDEM_KEY_RE = /^[\x21-\x7e]{1,300}$/
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/

type PlainObject = Record<string, unknown>

function isPlainObject(value: unknown): value is PlainObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function present(obj: PlainObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined
}

function requireObject(value: unknown, where: string): PlainObject {
  if (!isPlainObject(value)) fail(`${where} must be an object`)
  return value
}

function codePointLength(value: string): number {
  return [...value].length
}

function parseEnumValue<T extends string>(value: unknown, name: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail(`${name} must be one of: ${allowed.join(', ')}`)
  }
  return value as T
}

function parseBooleanField(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') fail(`${name} must be a boolean`)
  return value
}

export function parsePositiveInt(value: unknown, name: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(`${name} must be an integer`)
  if (value < min || value > max) fail(`${name} must be in ${min}..${max}`)
  return value
}

function parseStringField(
  value: unknown,
  name: string,
  opts: { min?: number; max: number; nonBlank?: boolean; allowNewlines?: boolean }
): string {
  if (typeof value !== 'string') fail(`${name} must be a string`)
  const len = codePointLength(value)
  const min = opts.min ?? 0
  if (len < min || len > opts.max) fail(`${name} must be ${min}..${opts.max} characters`)
  if (value.includes('\u0000')) fail(`${name} must not contain NUL characters`)
  if (opts.nonBlank && value.trim().length === 0) fail(`${name} must not be empty`)
  if (opts.allowNewlines === false && /[\r\n]/.test(value)) fail(`${name} must not contain newlines`)
  return value
}

/** Validate an identifier that will be interpolated into a sidecar URL path segment. */
export function parseItemId(value: unknown, field = 'item_uid'): string {
  if (typeof value !== 'string') fail(`${field} must be a string`)
  if (!ITEM_ID_RE.test(value)) fail(`${field} is not a valid item id`)
  return value
}

function parseIdValue(value: unknown, field: string): string {
  if (typeof value !== 'string') fail(`${field} must be a string`)
  if (!ITEM_ID_RE.test(value)) fail(`${field} is not a valid id`)
  return value
}

export function parseEventId(value: unknown, field = 'event_id'): string {
  if (typeof value !== 'string') fail(`${field} must be a string`)
  if (!EVENT_KEY_RE.test(value)) fail(`${field} must be an event id like "e12" or "12"`)
  return value
}

function parseEventCursor(value: unknown, field: string): string {
  if (typeof value !== 'string') fail(`${field} must be a string`)
  if (!EVENT_CURSOR_RE.test(value)) fail(`${field} must be an event id like "e12" or "12"`)
  return value
}

function parseListCursor(value: unknown, field = 'cursor'): string {
  if (typeof value !== 'string') fail(`${field} must be a string`)
  if (!LIST_CURSOR_RE.test(value)) fail(`${field} is not a valid cursor`)
  return value
}

function parseIsoTimestamp(value: unknown, name: string): string {
  if (typeof value !== 'string') fail(`${name} must be an ISO-8601 timestamp string`)
  if (!ISO_TS_RE.test(value) || !Number.isFinite(Date.parse(value))) {
    fail(`${name} must be an ISO-8601 UTC timestamp`)
  }
  return value
}

function parseRefString(value: unknown, name: string): string {
  if (typeof value !== 'string') fail(`${name} must be a string`)
  if (value.trim().length === 0) fail(`${name} must not be empty`)
  if (codePointLength(value) > ITEM_LIMITS.ref_max) fail(`${name} must be at most ${ITEM_LIMITS.ref_max} characters`)
  if (/[\x00-\x1f\x7f]/.test(value)) fail(`${name} must not contain control characters`)
  return value
}

function parseTokenString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !TOKEN_RE.test(value)) fail(`${name} is not a valid kind`)
  return value
}

export function parseCheckedLinks(value: unknown): CheckedLink[] {
  if (!Array.isArray(value)) fail('checked_links must be an array')
  if (value.length > ITEM_LIMITS.links) fail(`checked_links must contain at most ${ITEM_LIMITS.links} entries`)
  return value.map((entry, index) => {
    const obj = requireObject(entry, `checked_links[${index}]`)
    return {
      kind: parseTokenString(obj.kind, `checked_links[${index}].kind`),
      ref: parseRefString(obj.ref, `checked_links[${index}].ref`),
    }
  })
}

function parseLinkKind(value: unknown, name: string): ItemLinkKind {
  return parseEnumValue(value, name, ITEM_LINK_KINDS)
}

export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !IDEM_KEY_RE.test(value)) {
    fail(`idempotencyKey must be 1..${ITEM_LIMITS.idempotency_key_max} printable ASCII characters without spaces`)
  }
  return value
}

export function parseItemListQuery(raw: unknown): ItemListQuery {
  if (raw === undefined || raw === null) return {}
  const obj = requireObject(raw, 'query')
  const out: ItemListQuery = {}
  if (present(obj, 'status')) out.status = parseEnumValue(obj.status, 'status', ITEM_STATES)
  if (present(obj, 'state')) out.state = parseEnumValue(obj.state, 'state', ITEM_STATES)
  if (out.status !== undefined && out.state !== undefined && out.status !== out.state) {
    fail('status and state disagree')
  }
  if (present(obj, 'cat_id')) out.cat_id = parseIdValue(obj.cat_id, 'cat_id')
  if (present(obj, 'assignee')) out.assignee = parseIdValue(obj.assignee, 'assignee')
  if (present(obj, 'assignee_id')) out.assignee_id = parseIdValue(obj.assignee_id, 'assignee_id')
  if (present(obj, 'chat_id')) out.chat_id = parseIdValue(obj.chat_id, 'chat_id')
  if (present(obj, 'include_closed')) out.include_closed = parseBooleanField(obj.include_closed, 'include_closed')
  if (present(obj, 'include_snoozed')) out.include_snoozed = parseBooleanField(obj.include_snoozed, 'include_snoozed')
  if (present(obj, 'stale_days')) out.stale_days = parsePositiveInt(obj.stale_days, 'stale_days', 1, 365)
  if (present(obj, 'limit')) out.limit = parsePositiveInt(obj.limit, 'limit', 1, ITEM_LIMITS.list_limit_max)
  if (present(obj, 'cursor')) out.cursor = parseListCursor(obj.cursor)
  return out
}

export function parseItemShowPage(raw: unknown): ItemShowPage {
  const obj = requireObject(raw, 'page')
  const out: ItemShowPage = {}
  if (present(obj, 'limit')) out.limit = parsePositiveInt(obj.limit, 'limit', 1, ITEM_LIMITS.events_limit_max)
  if (present(obj, 'cursor')) out.cursor = parseEventCursor(obj.cursor, 'cursor')
  return out
}

export function parseItemEventsPage(raw: unknown): ItemEventsPage {
  const obj = requireObject(raw, 'page')
  const out: ItemEventsPage = {}
  if (present(obj, 'limit')) out.limit = parsePositiveInt(obj.limit, 'limit', 1, ITEM_LIMITS.events_limit_max)
  if (present(obj, 'cursor')) out.cursor = parseEventCursor(obj.cursor, 'cursor')
  return out
}

export function parseAddItemInput(raw: unknown): AddItemInput {
  const obj = requireObject(raw, 'input')
  if (!present(obj, 'title')) fail('title is required')
  const out: AddItemInput = {
    title: parseStringField(obj.title, 'title', { min: 1, max: ITEM_LIMITS.title, nonBlank: true }),
  }
  if (present(obj, 'description')) {
    out.description = parseStringField(obj.description, 'description', { max: ITEM_LIMITS.description })
  }
  if (present(obj, 'done_means')) {
    out.done_means = parseStringField(obj.done_means, 'done_means', { max: ITEM_LIMITS.done_means })
  }
  if (present(obj, 'cat_id')) out.cat_id = parseIdValue(obj.cat_id, 'cat_id')
  if (present(obj, 'chat_id')) out.chat_id = parseIdValue(obj.chat_id, 'chat_id')
  if (present(obj, 'assignee_kind')) {
    out.assignee_kind = parseEnumValue(obj.assignee_kind, 'assignee_kind', ITEM_ASSIGNEE_KINDS)
  }
  if (present(obj, 'links')) {
    if (!Array.isArray(obj.links)) fail('links must be an array')
    if (obj.links.length > ITEM_LIMITS.links) fail(`links must contain at most ${ITEM_LIMITS.links} entries`)
    out.links = obj.links.map((entry, index) => {
      const link = requireObject(entry, `links[${index}]`)
      return {
        kind: parseLinkKind(link.kind, `links[${index}].kind`),
        ref: parseRefString(link.ref, `links[${index}].ref`),
      }
    })
  }
  return out
}

function parseExpectedVersion(value: unknown, required: boolean): number | undefined {
  if (value === undefined) {
    if (required) fail('expected_version is required')
    return undefined
  }
  return parsePositiveInt(value, 'expected_version', 1)
}

function parseOptionalCheckedLinks(obj: PlainObject, out: { checked_links?: CheckedLink[] }): void {
  if (present(obj, 'checked_links')) out.checked_links = parseCheckedLinks(obj.checked_links)
}

function parseOptionalReason(obj: PlainObject, out: { reason?: string }): void {
  if (present(obj, 'reason')) {
    out.reason = parseStringField(obj.reason, 'reason', { max: ITEM_LIMITS.reason })
  }
}

export function parseSetItemInput(raw: unknown): SetItemInput {
  const obj = requireObject(raw, 'input')
  const version = parseExpectedVersion(obj.expected_version, true) as number
  const out: SetItemInput = { expected_version: version }
  parseOptionalCheckedLinks(obj, out)
  if (present(obj, 'title')) {
    out.title = parseStringField(obj.title, 'title', { min: 1, max: ITEM_LIMITS.title, nonBlank: true })
  }
  if (present(obj, 'description')) {
    out.description = parseStringField(obj.description, 'description', { max: ITEM_LIMITS.description })
  }
  if (present(obj, 'done_means')) {
    out.done_means = parseStringField(obj.done_means, 'done_means', { max: ITEM_LIMITS.done_means })
  }
  if (present(obj, 'status')) out.status = parseEnumValue(obj.status, 'status', ITEM_STATES)
  if (present(obj, 'comment')) {
    out.comment = parseStringField(obj.comment, 'comment', { min: 1, max: ITEM_LIMITS.text, nonBlank: true })
  }
  parseOptionalReason(obj, out)
  if (present(obj, 'wait_note')) {
    out.wait_note = parseStringField(obj.wait_note, 'wait_note', {
      min: 1,
      max: ITEM_LIMITS.wait_note,
      nonBlank: true,
      allowNewlines: false,
    })
  }
  if (present(obj, 'wait_until')) out.wait_until = parseIsoTimestamp(obj.wait_until, 'wait_until')
  if (present(obj, 'question')) {
    out.question = parseStringField(obj.question, 'question', {
      min: 1,
      max: ITEM_LIMITS.question,
      nonBlank: true,
    })
  }
  if (present(obj, 'approval_event_id')) {
    out.approval_event_id = parseEventId(obj.approval_event_id, 'approval_event_id')
  }
  if (present(obj, 'force')) out.force = parseBooleanField(obj.force, 'force')

  const hasEdit =
    out.title !== undefined ||
    out.description !== undefined ||
    out.done_means !== undefined ||
    out.status !== undefined ||
    out.comment !== undefined
  if (!hasEdit) fail('at least one of title, description, done_means, status, or comment is required')
  if (out.comment !== undefined && out.status === undefined) {
    fail('comment requires status in the same request')
  }
  if (out.status === 'waiting') {
    if (out.wait_note === undefined || out.wait_until === undefined) {
      fail('status=waiting requires wait_note and wait_until')
    }
  } else if (out.wait_note !== undefined || out.wait_until !== undefined) {
    fail('wait_note and wait_until are only allowed with status=waiting')
  }
  if (out.status === 'needs_you' && out.question === undefined) {
    fail('status=needs_you requires question')
  }
  if (out.status === 'done' && out.force === true && !(out.reason && out.reason.trim())) {
    fail('force requires a non-empty reason')
  }
  return out
}

export function parseCommentItemInput(raw: unknown): CommentItemInput {
  const obj = requireObject(raw, 'input')
  if (!present(obj, 'text')) fail('text is required')
  const out: CommentItemInput = {
    text: parseStringField(obj.text, 'text', { min: 1, max: ITEM_LIMITS.text, nonBlank: true }),
    expected_version: parseExpectedVersion(obj.expected_version, true) as number,
  }
  parseOptionalCheckedLinks(obj, out)
  return out
}

export function parseDoneItemInput(raw: unknown): DoneItemInput {
  const obj = requireObject(raw, 'input')
  const out: DoneItemInput = { expected_version: parseExpectedVersion(obj.expected_version, true) as number }
  parseOptionalCheckedLinks(obj, out)
  if (present(obj, 'force')) out.force = parseBooleanField(obj.force, 'force')
  parseOptionalReason(obj, out)
  if (out.force === true && !(out.reason && out.reason.trim())) {
    fail('force requires a non-empty reason')
  }
  return out
}

export function parseCancelItemInput(raw: unknown): CancelItemInput {
  const obj = requireObject(raw, 'input')
  if (!present(obj, 'reason')) fail('reason is required')
  const reason = parseStringField(obj.reason, 'reason', { min: 1, max: ITEM_LIMITS.reason, nonBlank: true })
  const out: CancelItemInput = {
    reason,
    expected_version: parseExpectedVersion(obj.expected_version, true) as number,
  }
  parseOptionalCheckedLinks(obj, out)
  return out
}

export function parseLinkItemInput(raw: unknown): LinkItemInput {
  const obj = requireObject(raw, 'input')
  return parseLinkLikeInput(obj)
}

export function parseUnlinkItemInput(raw: unknown): UnlinkItemInput {
  const obj = requireObject(raw, 'input')
  return parseLinkLikeInput(obj)
}

function parseLinkLikeInput(obj: PlainObject): { kind: ItemLinkKind; ref: string; expected_version: number; checked_links?: CheckedLink[] } {
  const out = {
    kind: parseLinkKind(obj.kind, 'kind'),
    ref: parseRefString(obj.ref, 'ref'),
    expected_version: parseExpectedVersion(obj.expected_version, true) as number,
  } as { kind: ItemLinkKind; ref: string; expected_version: number; checked_links?: CheckedLink[] }
  parseOptionalCheckedLinks(obj, out)
  return out
}

export function parseReassignItemInput(raw: unknown): ReassignItemInput {
  const obj = requireObject(raw, 'input')
  const assignee_kind = parseEnumValue(obj.assignee_kind, 'assignee_kind', ITEM_ASSIGNEE_KINDS)
  let assignee_id: string | null
  if (obj.assignee_id === null || obj.assignee_id === undefined) {
    if (assignee_kind === 'bot' || assignee_kind === 'group') {
      fail('assignee_id is required when assignee_kind is bot or group')
    }
    assignee_id = null
  } else {
    assignee_id = parseIdValue(obj.assignee_id, 'assignee_id')
  }
  const out: ReassignItemInput = {
    assignee_kind,
    assignee_id,
    expected_version: parseExpectedVersion(obj.expected_version, true) as number,
  }
  parseOptionalCheckedLinks(obj, out)
  return out
}

export function parseSnoozeItemInput(raw: unknown): SnoozeItemInput {
  const obj = requireObject(raw, 'input')
  const hasUntil = present(obj, 'until')
  const hasDays = present(obj, 'days')
  if (hasUntil === hasDays) fail('exactly one of until or days is required')
  const out: SnoozeItemInput = { expected_version: parseExpectedVersion(obj.expected_version, true) as number }
  parseOptionalCheckedLinks(obj, out)
  if (hasUntil) out.until = parseIsoTimestamp(obj.until, 'until')
  if (hasDays) out.days = parsePositiveInt(obj.days, 'days', 1, 365)
  return out
}

export function parseUnsnoozeItemInput(raw: unknown): UnsnoozeItemInput {
  const obj = requireObject(raw, 'input')
  const out: UnsnoozeItemInput = { expected_version: parseExpectedVersion(obj.expected_version, true) as number }
  parseOptionalCheckedLinks(obj, out)
  return out
}

export function parseDecideItemInput(raw: unknown): DecideItemInput {
  const obj = requireObject(raw, 'input')
  if (!present(obj, 'decision')) fail('decision is required')
  const out: DecideItemInput = {
    decision: parseEnumValue(obj.decision, 'decision', ['approve', 'reject'] as const),
    expected_version: parseExpectedVersion(obj.expected_version, true) as number,
  }
  parseOptionalReason(obj, out)
  parseOptionalCheckedLinks(obj, out)
  return out
}

export function parseReopenItemInput(raw: unknown): ReopenItemInput {
  const obj = requireObject(raw, 'input')
  const out: ReopenItemInput = { expected_version: parseExpectedVersion(obj.expected_version, true) as number }
  if (present(obj, 'status')) out.status = parseEnumValue(obj.status, 'status', ['planned', 'working'] as const)
  parseOptionalReason(obj, out)
  parseOptionalCheckedLinks(obj, out)
  return out
}

export function parseOpenedItemInput(raw: unknown): OpenedItemInput {
  if (raw === undefined || raw === null) return {}
  const obj = requireObject(raw, 'input')
  const out: OpenedItemInput = {}
  const version = parseExpectedVersion(obj.expected_version, false)
  if (version !== undefined) out.expected_version = version
  return out
}

export function parseOwedMailQuery(raw: unknown): OwedMailQuery {
  if (raw === undefined || raw === null) return {}
  const obj = requireObject(raw, 'query')
  const out: OwedMailQuery = {}
  if (present(obj, 'owner_bot_id')) out.owner_bot_id = parseIdValue(obj.owner_bot_id, 'owner_bot_id')
  if (present(obj, 'chat_id')) out.chat_id = parseIdValue(obj.chat_id, 'chat_id')
  if (present(obj, 'limit')) out.limit = parsePositiveInt(obj.limit, 'limit', 1, ITEM_LIMITS.owed_mail_limit_max)
  return out
}

/**
 * Parse + sanitize the IPC payload for one `cats-items:*` channel.
 * Unknown fields (including forged `headers`, `catId`, `internal`, `actor`, ...)
 * are never copied into the result; invalid known fields / missing required
 * fields raise `CatsItemsValidationError` (`invalid_request`).
 */
export function parseCatsItemsChannelArgs<C extends CatsItemsChannel>(
  channel: C,
  payload: unknown
): CatsItemsChannelArgs[C] {
  const obj = requireObject(payload, 'payload')
  switch (channel) {
    case CATS_ITEMS_CHANNELS.list: {
      const out: CatsItemsChannelArgs['cats-items:list'] = {}
      if (present(obj, 'query')) out.query = parseItemListQuery(obj.query)
      return out as CatsItemsChannelArgs[C]
    }
    case CATS_ITEMS_CHANNELS.show: {
      const out: CatsItemsChannelArgs['cats-items:show'] = { id: parseItemId(obj.id) }
      if (present(obj, 'page')) out.page = parseItemShowPage(obj.page)
      return out as CatsItemsChannelArgs[C]
    }
    case CATS_ITEMS_CHANNELS.add: {
      const out: CatsItemsChannelArgs['cats-items:add'] = { input: parseAddItemInput(obj.input) }
      if (present(obj, 'idempotencyKey')) out.idempotencyKey = parseIdempotencyKey(obj.idempotencyKey)
      return out as CatsItemsChannelArgs[C]
    }
    case CATS_ITEMS_CHANNELS.set:
      return { id: parseItemId(obj.id), input: parseSetItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.comment:
      return { id: parseItemId(obj.id), input: parseCommentItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.done:
      return { id: parseItemId(obj.id), input: parseDoneItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.cancel:
      return { id: parseItemId(obj.id), input: parseCancelItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.link:
      return { id: parseItemId(obj.id), input: parseLinkItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.unlink:
      return { id: parseItemId(obj.id), input: parseUnlinkItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.reassign:
      return { id: parseItemId(obj.id), input: parseReassignItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.snooze:
      return { id: parseItemId(obj.id), input: parseSnoozeItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.unsnooze:
      return { id: parseItemId(obj.id), input: parseUnsnoozeItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.decide:
      return { id: parseItemId(obj.id), input: parseDecideItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.reopen:
      return { id: parseItemId(obj.id), input: parseReopenItemInput(obj.input) } as CatsItemsChannelArgs[C]
    case CATS_ITEMS_CHANNELS.opened: {
      const out: CatsItemsChannelArgs['cats-items:opened'] = { id: parseItemId(obj.id) }
      if (present(obj, 'input')) out.input = parseOpenedItemInput(obj.input)
      return out as CatsItemsChannelArgs[C]
    }
    case CATS_ITEMS_CHANNELS.events: {
      const out: CatsItemsChannelArgs['cats-items:events'] = { id: parseItemId(obj.id) }
      if (present(obj, 'page')) out.page = parseItemEventsPage(obj.page)
      return out as CatsItemsChannelArgs[C]
    }
    case CATS_ITEMS_CHANNELS.mailOwed: {
      const out: CatsItemsChannelArgs['cats-items:mail-owed'] = {}
      if (present(obj, 'query')) out.query = parseOwedMailQuery(obj.query)
      return out as CatsItemsChannelArgs[C]
    }
    case CATS_ITEMS_CHANNELS.mailSent:
      return { eventId: parseEventId(obj.eventId) } as CatsItemsChannelArgs[C]
    default:
      fail(`unknown cats items channel: ${String(channel)}`)
  }
}