/**
 * CatsItemsService — thin host adapter for Orca Items (P2-C / B-ITEMS-HOST).
 *
 * - The sidecar owns `cats.db`; this service only calls `/api/cats/items*`
 *   through `CatsSidecarManager.request()`. It never touches SQLite and never
 *   caches item state.
 * - Identity (`X-Cats-Call-Cat-Id` / `X-Cats-Call-Run-Id`) and the internal
 *   trust header (`X-Cats-Internal-Items`) come exclusively from the
 *   main-process `CatsItemsActorContext`. Caller/renderer supplied headers are
 *   never forwarded: every request is rebuilt from whitelisted fields only.
 * - Sidecar errors are normalized into the 8 canonical Orca codes plus
 *   `invalid_request`; `read_only` / `read_only_reason` on GET responses pass
 *   through untouched.
 * - Registers the 18 `cats-items:*` IPC channels with a strict
 *   `{ ok: true, data } | { ok: false, error }` envelope (never leaks stacks).
 */
import type { CatsBridgeRequest, CatsBridgeResponse, CatsHttpMethod } from '../../shared/catsBridgeTypes'
import {
  CATS_ITEMS_CHANNEL_LIST,
  CATS_ITEMS_CHANNELS,
  CatsItemsValidationError,
  ITEM_ERROR_STATUS,
  parseCatsItemsChannelArgs,
  parseEventId,
  normalizeItemsErrorCode,
  type AddItemInput,
  type CancelItemInput,
  type CatsItemsBridge,
  type CatsItemsChannel,
  type CatsItemsChannelArgs,
  type CatsItemsErrorCode,
  type CommentItemInput,
  type DecideItemInput,
  type DoneItemInput,
  type ItemErrorCode,
  type ItemEventsPage,
  type ItemEventsResponse,
  type ItemIpcEnvelope,
  type ItemIpcError,
  type ItemListQuery,
  type ItemListResponse,
  type ItemMailSentResponse,
  type ItemMutationResponse,
  type ItemRecord,
  type ItemShowPage,
  type ItemShowResponse,
  type LinkItemInput,
  type OpenedItemInput,
  type OwedMailQuery,
  type OwedMailResponse,
  type ReassignItemInput,
  type ReopenItemInput,
  type SetItemInput,
  type SnoozeItemInput,
  type UnlinkItemInput,
  type UnsnoozeItemInput,
} from '../../shared/catsItems'

/** Minimal sidecar surface the service depends on (`CatsSidecarManager` satisfies it). */
export interface CatsItemsSidecarClient {
  request(req: CatsBridgeRequest): Promise<CatsBridgeResponse>
}

export type CatsItemsServiceErrorCode = ItemErrorCode | 'invalid_request'

export class CatsItemsError extends Error {
  readonly code: CatsItemsServiceErrorCode
  readonly status: number
  readonly details?: unknown

  constructor(code: CatsItemsServiceErrorCode, status: number, message: string, details?: unknown) {
    super(message)
    this.name = 'CatsItemsError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }

  toEnvelopeError(): ItemIpcError {
    return {
      code: this.code as CatsItemsErrorCode,
      message: this.message,
      status: this.status,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

/**
 * Actor context injected by the main process only. `internal` requests the
 * sidecar internal trust header and is never reachable from renderer input.
 */
export interface CatsItemsActorContext {
  catId?: string
  runId?: string
  internal?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function safeContextId(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9._:-]{0,199}$/.test(value)) {
    throw new CatsItemsError('invalid_request', 400, `${field} is not a valid id`)
  }
  return value
}

function normalizeActorContext(context: CatsItemsActorContext | undefined): Readonly<CatsItemsActorContext> {
  const source = isRecord(context) ? context : {}
  const catId = safeContextId(source.catId, 'catId')
  const runId = safeContextId(source.runId, 'runId')
  const out: CatsItemsActorContext = {}
  if (catId !== undefined) out.catId = catId
  if (runId !== undefined) out.runId = runId
  if (source.internal === true) out.internal = true
  return Object.freeze(out)
}

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const usp = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    usp.set(key, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value))
  }
  const encoded = usp.toString()
  return encoded ? `?${encoded}` : ''
}

/**
 * Convert a non-2xx sidecar bridge response into a normalized `CatsItemsError`.
 * Understands canonical `{error:{code,message,details}}`, legacy `{detail:...}`
 * strings/objects and bridge-level codes (`http_404`, `cats_sidecar_unavailable`).
 */
export function normalizeSidecarFailure(res: { status?: unknown; error?: unknown; data?: unknown }): CatsItemsError {
  const rawStatus = (res as { status?: unknown } | null | undefined)?.status
  const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : 503
  const body = isRecord(res?.data) ? res.data : undefined
  const errObj = body && isRecord(body.error) ? body.error : undefined
  const legacyError = isRecord(res?.error) ? res.error : undefined
  const detail = body ? body.detail : undefined
  const detailMessage =
    typeof detail === 'string' ? detail : isRecord(detail) ? nonEmptyString(detail.message) : undefined
  const rawCode = nonEmptyString(errObj?.code) ?? nonEmptyString(legacyError?.code)
  const message =
    nonEmptyString(errObj?.message) ??
    nonEmptyString(detailMessage) ??
    nonEmptyString(legacyError?.message) ??
    `Items request failed (HTTP ${status})`
  const details =
    errObj && errObj.details !== undefined
      ? errObj.details
      : isRecord(detail) && detail.details !== undefined
        ? detail.details
        : undefined
  let code = normalizeItemsErrorCode(rawCode, status, message, detail)
  // A bridge-level 5xx without a recognizable code is always an availability error.
  if (!rawCode && (status === 500 || status === 502 || status === 504)) code = 'items_unavailable'
  const normalizedStatus = ITEM_ERROR_STATUS[code] ?? status
  return new CatsItemsError(code, normalizedStatus, message.slice(0, 1000), details)
}

export class CatsItemsService {
  readonly context: Readonly<CatsItemsActorContext>

  constructor(
    private readonly manager: CatsItemsSidecarClient,
    context: CatsItemsActorContext = {}
  ) {
    if (!manager || typeof manager.request !== 'function') {
      throw new TypeError('CatsItemsService requires a sidecar manager with request()')
    }
    this.context = normalizeActorContext(context)
  }

  /** Copy this service's context for a trusted main-process cat/run identity. */
  forCat(catId: string, runId?: string): CatsItemsService {
    const ctx: CatsItemsActorContext = { catId }
    if (runId !== undefined) ctx.runId = runId
    else if (this.context.runId !== undefined) ctx.runId = this.context.runId
    return new CatsItemsService(this.manager, ctx)
  }

  // ---- reads ---------------------------------------------------------------

  async list(query: ItemListQuery = {}): Promise<ItemListResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.list, { query })
    const q = args.query ?? {}
    const qs = buildQuery({
      status: q.status,
      state: q.state,
      cat_id: q.cat_id,
      assignee: q.assignee,
      assignee_id: q.assignee_id,
      chat_id: q.chat_id,
      include_closed: q.include_closed,
      include_snoozed: q.include_snoozed,
      stale_days: q.stale_days,
      limit: q.limit,
      cursor: q.cursor,
    })
    return this.call<ItemListResponse>('GET', `/api/cats/items${qs}`)
  }

  async show(id: string, page?: ItemShowPage): Promise<ItemShowResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.show, {
      id,
      ...(page !== undefined ? { page } : {}),
    })
    const q = args.page ?? {}
    const qs = buildQuery({ events_limit: q.limit, events_cursor: q.cursor })
    return this.call<ItemShowResponse>('GET', `/api/cats/items/${args.id}${qs}`)
  }

  async events(id: string, page?: ItemEventsPage): Promise<ItemEventsResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.events, {
      id,
      ...(page !== undefined ? { page } : {}),
    })
    const q = args.page ?? {}
    const qs = buildQuery({ limit: q.limit, cursor: q.cursor })
    return this.call<ItemEventsResponse>('GET', `/api/cats/items/${args.id}/events${qs}`)
  }

  async listOwedMail(query: OwedMailQuery = {}): Promise<OwedMailResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.mailOwed, { query })
    const q = args.query ?? {}
    const qs = buildQuery({ owner_bot_id: q.owner_bot_id, chat_id: q.chat_id, limit: q.limit })
    return this.call<OwedMailResponse>('GET', `/api/cats/items/mail/owed${qs}`)
  }

  // ---- writes --------------------------------------------------------------

  async add(input: AddItemInput, idempotencyKey?: string): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.add, {
      input,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    })
    return this.call<ItemMutationResponse>('POST', '/api/cats/items', {
      body: args.input,
      idempotencyKey: args.idempotencyKey,
    })
  }

  async set(id: string, input: SetItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.set, { id, input })
    return this.call<ItemMutationResponse>('PATCH', `/api/cats/items/${args.id}`, { body: args.input })
  }

  async comment(id: string, input: CommentItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.comment, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/comment`, { body: args.input })
  }

  async done(id: string, input: DoneItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.done, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/done`, { body: args.input })
  }

  async cancel(id: string, input: CancelItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.cancel, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/cancel`, { body: args.input })
  }

  async link(id: string, input: LinkItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.link, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/link`, { body: args.input })
  }

  async unlink(id: string, input: UnlinkItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.unlink, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/unlink`, { body: args.input })
  }

  async reassign(id: string, input: ReassignItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.reassign, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/reassign`, { body: args.input })
  }

  async snooze(id: string, input: SnoozeItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.snooze, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/snooze`, { body: args.input })
  }

  async unsnooze(id: string, input: UnsnoozeItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.unsnooze, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/unsnooze`, { body: args.input })
  }

  async decide(id: string, input: DecideItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.decide, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/decide`, { body: args.input })
  }

  async reopen(id: string, input: ReopenItemInput): Promise<ItemMutationResponse> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.reopen, { id, input })
    return this.call<ItemMutationResponse>('POST', `/api/cats/items/${args.id}/reopen`, { body: args.input })
  }

  async opened(id: string, input: OpenedItemInput = {}): Promise<ItemRecord> {
    const args = this.parseArgs(CATS_ITEMS_CHANNELS.opened, { id, input })
    const data = await this.call<{ item?: ItemRecord }>('POST', `/api/cats/items/${args.id}/opened`, {
      body: args.input ?? {},
    })
    if (!isRecord(data) || !isRecord(data.item)) {
      throw new CatsItemsError('items_unavailable', 503, 'Items service returned an invalid response')
    }
    return data.item
  }

  async markMailSent(eventId: string): Promise<ItemMailSentResponse> {
    // Only the owner or the main-process internal service path may mark mail
    // sent; a cat-scoped service (agent tool identity) is rejected before any
    // sidecar call.
    if (this.context.catId !== undefined) {
      throw new CatsItemsError(
        'not_owner',
        ITEM_ERROR_STATUS.not_owner,
        'marking mail sent requires the owner or internal service path'
      )
    }
    let id: string
    try {
      id = parseEventId(eventId)
    } catch (error) {
      throw new CatsItemsError('invalid_request', 400, error instanceof Error ? error.message : 'invalid event_id')
    }
    return this.call<ItemMailSentResponse>('POST', `/api/cats/items/mail/${id}/sent`, { body: {} })
  }

  // ---- transport -----------------------------------------------------------

  /** Validate + sanitize like the IPC boundary, surfacing a typed CatsItemsError. */
  private parseArgs<C extends CatsItemsChannel>(channel: C, payload: unknown): CatsItemsChannelArgs[C] {
    try {
      return parseCatsItemsChannelArgs(channel, payload)
    } catch (error) {
      if (error instanceof CatsItemsValidationError) {
        throw new CatsItemsError('invalid_request', ITEM_ERROR_STATUS.invalid_request, error.message)
      }
      throw error
    }
  }

  private buildContextHeaders(idempotencyKey?: string): Record<string, string> | undefined {
    const headers: Record<string, string> = {}
    if (this.context.catId !== undefined) headers['X-Cats-Call-Cat-Id'] = this.context.catId
    if (this.context.runId !== undefined) headers['X-Cats-Call-Run-Id'] = this.context.runId
    if (this.context.internal === true) headers['X-Cats-Internal-Items'] = '1'
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey
    return Object.keys(headers).length > 0 ? headers : undefined
  }

  private async call<T>(
    method: CatsHttpMethod,
    path: string,
    opts: { body?: unknown; idempotencyKey?: string } = {}
  ): Promise<T> {
    const headers = this.buildContextHeaders(opts.idempotencyKey)
    const req: CatsBridgeRequest = { method, path }
    if (opts.body !== undefined) req.body = opts.body
    // Headers are rebuilt exclusively from the main-process context; any
    // caller-supplied headers were dropped by the parsers and never reach here.
    if (headers !== undefined) req.headers = headers

    let res: CatsBridgeResponse
    try {
      res = await this.manager.request(req)
    } catch {
      throw new CatsItemsError(
        'items_unavailable',
        ITEM_ERROR_STATUS.items_unavailable,
        'Items service is unavailable'
      )
    }
    if (!res || typeof res !== 'object') {
      throw new CatsItemsError(
        'items_unavailable',
        ITEM_ERROR_STATUS.items_unavailable,
        'Items service returned no response'
      )
    }
    if (res.ok) {
      if (res.data === undefined || res.data === null || typeof res.data !== 'object') {
        throw new CatsItemsError(
          'items_unavailable',
          ITEM_ERROR_STATUS.items_unavailable,
          'Items service returned an invalid response'
        )
      }
      // `read_only` / `read_only_reason` flags are passed through untouched.
      return res.data as T
    }
    throw normalizeSidecarFailure(res)
  }
}

// ---------------------------------------------------------------------------
// IPC registration (18 typed channels)
// ---------------------------------------------------------------------------

export interface CatsItemsIpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

export interface RegisterCatsItemsIpcOptions {
  /** Shared owner-scoped service, or null when the sidecar is not constructed yet. */
  getService: () => CatsItemsService | null
  /**
   * Service used for `cats-items:mail-sent` (owner or main-process internal
   * service only). Defaults to `getService`; cat-scoped services are rejected.
   */
  getMailSentService?: () => CatsItemsService | null
}

export function toIpcFailure(error: unknown): ItemIpcError {
  if (error instanceof CatsItemsError) return error.toEnvelopeError()
  if (error instanceof CatsItemsValidationError) {
    return { code: 'invalid_request', message: error.message, status: 400 }
  }
  // Unknown failures never leak internal messages or stacks to renderer.
  return { code: 'items_unavailable', message: 'Items request failed', status: 503 }
}

function isCatsItemsChannel(value: unknown): value is CatsItemsChannel {
  return typeof value === 'string' && (CATS_ITEMS_CHANNEL_LIST as readonly string[]).includes(value)
}

async function dispatchCatsItemsRequest(
  service: CatsItemsService,
  channel: CatsItemsChannel,
  args: CatsItemsChannelArgs[CatsItemsChannel]
): Promise<unknown> {
  switch (channel) {
    case CATS_ITEMS_CHANNELS.list:
      return service.list((args as CatsItemsChannelArgs['cats-items:list']).query)
    case CATS_ITEMS_CHANNELS.show: {
      const a = args as CatsItemsChannelArgs['cats-items:show']
      return service.show(a.id, a.page)
    }
    case CATS_ITEMS_CHANNELS.add: {
      const a = args as CatsItemsChannelArgs['cats-items:add']
      return service.add(a.input, a.idempotencyKey)
    }
    case CATS_ITEMS_CHANNELS.set: {
      const a = args as CatsItemsChannelArgs['cats-items:set']
      return service.set(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.comment: {
      const a = args as CatsItemsChannelArgs['cats-items:comment']
      return service.comment(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.done: {
      const a = args as CatsItemsChannelArgs['cats-items:done']
      return service.done(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.cancel: {
      const a = args as CatsItemsChannelArgs['cats-items:cancel']
      return service.cancel(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.link: {
      const a = args as CatsItemsChannelArgs['cats-items:link']
      return service.link(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.unlink: {
      const a = args as CatsItemsChannelArgs['cats-items:unlink']
      return service.unlink(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.reassign: {
      const a = args as CatsItemsChannelArgs['cats-items:reassign']
      return service.reassign(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.snooze: {
      const a = args as CatsItemsChannelArgs['cats-items:snooze']
      return service.snooze(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.unsnooze: {
      const a = args as CatsItemsChannelArgs['cats-items:unsnooze']
      return service.unsnooze(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.decide: {
      const a = args as CatsItemsChannelArgs['cats-items:decide']
      return service.decide(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.reopen: {
      const a = args as CatsItemsChannelArgs['cats-items:reopen']
      return service.reopen(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.opened: {
      const a = args as CatsItemsChannelArgs['cats-items:opened']
      return service.opened(a.id, a.input)
    }
    case CATS_ITEMS_CHANNELS.events: {
      const a = args as CatsItemsChannelArgs['cats-items:events']
      return service.events(a.id, a.page)
    }
    case CATS_ITEMS_CHANNELS.mailOwed:
      return service.listOwedMail((args as CatsItemsChannelArgs['cats-items:mail-owed']).query)
    case CATS_ITEMS_CHANNELS.mailSent:
      return service.markMailSent((args as CatsItemsChannelArgs['cats-items:mail-sent']).eventId)
    default:
      throw new CatsItemsError('invalid_request', 400, 'unknown cats items channel')
  }
}

/** Execute one IPC request and always resolve with the envelope (never throws). */
export async function handleCatsItemsIpcRequest(
  channel: unknown,
  payload: unknown,
  options: RegisterCatsItemsIpcOptions
): Promise<ItemIpcEnvelope<unknown>> {
  try {
    if (!isCatsItemsChannel(channel)) {
      throw new CatsItemsError('invalid_request', 400, 'unknown cats items channel')
    }
    const args = parseCatsItemsChannelArgs(channel, payload)
    const isMailSent = channel === CATS_ITEMS_CHANNELS.mailSent
    const service = isMailSent
      ? (options.getMailSentService?.() ?? options.getService())
      : options.getService()
    if (!service) {
      throw new CatsItemsError('items_unavailable', ITEM_ERROR_STATUS.items_unavailable, 'Items service is unavailable')
    }
    if (isMailSent && service.context.catId !== undefined) {
      throw new CatsItemsError(
        'not_owner',
        ITEM_ERROR_STATUS.not_owner,
        'marking mail sent requires the owner or internal service path'
      )
    }
    const data = await dispatchCatsItemsRequest(service, channel, args)
    return { ok: true, data }
  } catch (error) {
    return { ok: false, error: toIpcFailure(error) }
  }
}

export function registerCatsItemsIpc(ipcMain: CatsItemsIpcMainLike, options: RegisterCatsItemsIpcOptions): void {
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('registerCatsItemsIpc requires an ipcMain-like handle()')
  }
  if (!options || typeof options.getService !== 'function') {
    throw new TypeError('registerCatsItemsIpc requires options.getService')
  }
  for (const channel of CATS_ITEMS_CHANNEL_LIST) {
    ipcMain.handle(channel, (_event, payload) => handleCatsItemsIpcRequest(channel, payload, options))
  }
}

/** Compile-time guard that the renderer-facing bridge and the channel set stay aligned. */
const _bridgeContract: CatsItemsBridge | null = null
void _bridgeContract