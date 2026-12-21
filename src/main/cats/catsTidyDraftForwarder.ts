/**
 * Phase 1 Wave 6A / B-INDEX-W6 (C1): tidy-draft forwarder.
 *
 * The Agent Host publishes a tool-less tidy-up text draft as its own HostMessage
 * (`tidy-draft`). It never belongs in the renderer `agent:event-batch` stream:
 * this pure, dependency-injected forwarder validates the message, resolves the
 * owning cat from the host-owned `bot_conversation_acts_for` binding, compiles
 * the draft through the Cats sidecar (`POST /api/cats/{cat_id}/tidy-up/draft`,
 * same owner-scoped auth as the `cats-tidy:*` IPC routes) and emits a strictly
 * whitelisted `{ catId, runId, ok, status, code }` result event.
 *
 * No Electron / filesystem imports; every failure is logged redacted and never
 * thrown, so a broken draft can never block later Host messages.
 */
import type { HostTidyDraftMessage } from '../../shared/agentHostProtocol'
import { redactClientError } from '../../shared/clientErrorRedaction'

/** Mirrors the sidecar TIDY_DRAFT_MAX_CHARS request contract. */
export const CATS_TIDY_DRAFT_MAX_CHARS = 64000
/** Bounded dedupe window: oldest processed runIds are evicted first. */
export const DEFAULT_PROCESSED_RUN_ID_LIMIT = 512

export type CatsTidyResultOutcome = 'applied' | 'unchanged' | 'failed'

/** Renderer event payload: exactly these five keys, nothing else. */
export interface CatsTidyResultPayload {
  readonly catId: string | null
  readonly runId: string
  readonly ok: boolean
  readonly status: CatsTidyResultOutcome
  readonly code: string
}

export type CatsTidyDraftSidecarRequest = (
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
) => Promise<unknown>

export interface CatsTidyDraftForwarderDeps {
  /** Host-owned binding lookup: sessionId -> owning catId (never client supplied). */
  resolveCatId: (sessionId: string) => string | null | undefined
  /** Reuses the main-process sidecar passthrough adapter (owner session auth). */
  requestSidecar: CatsTidyDraftSidecarRequest
  /** Emits the whitelisted result payload to the renderer. */
  emitResult: (payload: CatsTidyResultPayload) => void
  /** Redacted warn logger; the draft body and raw error text are never passed. */
  warn?: (message: string) => void
  /** Override for the bounded processed-runId set (tests). */
  processedRunIdLimit?: number
}

const LOCAL_CODE_INVALID = 'tidy_draft_invalid'
const LOCAL_CODE_FORWARD_FAILED = 'tidy_draft_forward_failed'
const APPLIED_FALLBACK_CODE = 'tidyUpApplied'
const UNCHANGED_FALLBACK_CODE = 'memory_unchanged'

/** Same cat-id rules as the IPC passthrough (`encodeCatsIpcCatId`). */
const CAT_ID_RE = /^[^\u0000-\u001f\u007f/\\]{1,200}$/

/**
 * Explicit code allowlist: memory-tidy protocol codes (P0D WP5), the tidy
 * route/transport error codes and this forwarder's own local outcomes. Anything
 * else collapses to a safe fallback — arbitrary server text never reaches the
 * renderer.
 */
const TIDY_RESULT_CODE_ALLOWLIST: ReadonlySet<string> = new Set([
  // tidy-up protocol codes
  'tidyUpUnfinished',
  'tidyUpTimedOut',
  'tidyUpCouldNotStart',
  'tidyUpAsleep',
  'tidyUpUnreadChats',
  'tidyUpNoDraft',
  'tidyUpNoOps',
  'tidyUpNotListLines',
  'tidyUpBadTopic',
  'tidyUpTooLong',
  'tidyUpTooManyRemoved',
  'tidyUpTooManyAdded',
  'tidyUpNotCopied',
  'tidyUpTooManyFiled',
  'tidyUpChanged',
  'tidyUpNotApplied',
  // tidy result / route / transport codes
  'memory_unchanged',
  'tidyUpApplied',
  'RPC_REFUSED',
  'invalid_request',
  'cats_unavailable',
  'cats_sidecar_unavailable',
  'cats_sidecar_starting',
  // forwarder-local outcomes
  LOCAL_CODE_INVALID,
  LOCAL_CODE_FORWARD_FAILED,
  'unknown',
])

const HTTP_STATUS_CODE_RE = /^http_\d{3}$/
const RUN_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/
const LOG_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,32}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeCatId(raw: unknown): string | null {
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!id || id.length > 200 || !CAT_ID_RE.test(id) || id === '.' || id === '..') return null
  return id
}

/** Whitelist a result code; unknown values collapse to the caller's fallback. */
export function sanitizeCatsTidyResultCode(raw: unknown, fallback = 'unknown'): string {
  if (typeof raw !== 'string' || raw.length === 0) return fallback
  if (TIDY_RESULT_CODE_ALLOWLIST.has(raw)) return raw
  if (HTTP_STATUS_CODE_RE.test(raw)) return raw
  return fallback
}

/** Whitelist a status value; anything outside the tidy outcomes is `failed`. */
export function sanitizeCatsTidyResultStatus(raw: unknown): CatsTidyResultOutcome {
  if (raw === 'applied' || raw === 'unchanged' || raw === 'failed') return raw
  return 'failed'
}

export interface NormalizedCatsTidyResult {
  readonly ok: boolean
  readonly status: CatsTidyResultOutcome
  readonly code: string
}

/**
 * Project a sidecar passthrough response (`{ ok, status, data?, error? }`) onto
 * the whitelisted result triple. Only HTTP success + `data.ok === true` with an
 * `applied` / `unchanged` status counts as success.
 */
export function normalizeCatsTidyResult(raw: unknown): NormalizedCatsTidyResult {
  const response = isRecord(raw) ? raw : {}
  const body = isRecord(response.data) ? response.data : undefined
  const bodyStatus = body?.status
  const bodyCode = body?.code ?? body?.failure_code
  const errorCode = isRecord(response.error) ? response.error.code : undefined
  const transportOk = response.ok === true && body?.ok === true
  if (transportOk && bodyStatus === 'applied') {
    return {
      ok: true,
      status: 'applied',
      code: sanitizeCatsTidyResultCode(bodyCode, APPLIED_FALLBACK_CODE),
    }
  }
  if (transportOk && bodyStatus === 'unchanged') {
    return {
      ok: true,
      status: 'unchanged',
      code: sanitizeCatsTidyResultCode(bodyCode, UNCHANGED_FALLBACK_CODE),
    }
  }
  return {
    ok: false,
    status: 'failed',
    code: sanitizeCatsTidyResultCode(bodyCode ?? errorCode, LOCAL_CODE_FORWARD_FAILED),
  }
}

function sanitizeLogToken(raw: unknown): string {
  return typeof raw === 'string' && LOG_TOKEN_RE.test(raw) ? raw : 'unknown'
}

export class CatsTidyDraftForwarder {
  private readonly processedRunIds = new Set<string>()
  private readonly processedLimit: number

  constructor(private readonly deps: CatsTidyDraftForwarderDeps) {
    const rawLimit = deps.processedRunIdLimit
    this.processedLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.floor(rawLimit))
        : DEFAULT_PROCESSED_RUN_ID_LIMIT
  }

  /** Number of runIds currently remembered by the bounded dedupe set. */
  get processedRunIdCount(): number {
    return this.processedRunIds.size
  }

  hasProcessedRunId(runId: string): boolean {
    return this.processedRunIds.has(runId)
  }

  /**
   * Handle one `tidy-draft` HostMessage. Never rejects. Returns the emitted
   * payload, or `null` when the message was ignored (malformed / duplicate).
   */
  async handle(message: HostTidyDraftMessage | unknown): Promise<CatsTidyResultPayload | null> {
    try {
      return await this.process(message)
    } catch (error) {
      // Last-resort guard: handle() must never throw into the Host message pump.
      this.warn(`Cats tidy draft handler error: ${this.safeError(error)}`)
      return null
    }
  }

  private async process(raw: unknown): Promise<CatsTidyResultPayload | null> {
    if (!isRecord(raw)) {
      this.warn('Cats tidy draft ignored: message is not an object')
      return null
    }
    if (raw.type !== undefined && raw.type !== 'tidy-draft') {
      return null
    }
    const runId = typeof raw.runId === 'string' ? raw.runId.trim() : ''
    if (!runId || !RUN_ID_RE.test(runId)) {
      this.warn('Cats tidy draft ignored: missing or malformed runId')
      return null
    }
    if (this.processedRunIds.has(runId)) return null
    // Remember before any await so concurrent duplicates cannot both POST.
    this.rememberRunId(runId)

    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
    // HostTidyDraftMessage has no catId field: the owning cat comes from the
    // host-owned acts_for binding (botOfTidyUp === false means no bot cat).
    const resolvedCatId =
      raw.botOfTidyUp === false ? null : this.resolveCatIdSafely(sessionId)
    const catId = normalizeCatId(resolvedCatId)
    const rawStatus = typeof raw.status === 'string' ? raw.status : ''

    // Only a successful `draft` turn is compiled; `failed` (and the spec's
    // legacy `error` wording) becomes a failure event without any sidecar POST.
    if (rawStatus !== 'draft') {
      const code = sanitizeCatsTidyResultCode(raw.code, 'tidyUpNoDraft')
      this.warn(
        `Cats tidy draft not compiled (status=${sanitizeLogToken(rawStatus)} runId=${runId} code=${code})`,
      )
      return this.publish({ catId, runId, ok: false, status: 'failed', code })
    }

    const draft = typeof raw.draft === 'string' ? raw.draft : ''
    if (!draft.trim()) {
      this.warn(`Cats tidy draft rejected: empty draft (runId=${runId})`)
      return this.publish({ catId, runId, ok: false, status: 'failed', code: 'tidyUpNoDraft' })
    }
    if (draft.length > CATS_TIDY_DRAFT_MAX_CHARS) {
      this.warn(`Cats tidy draft rejected: draft exceeds ${CATS_TIDY_DRAFT_MAX_CHARS} chars (runId=${runId})`)
      return this.publish({ catId, runId, ok: false, status: 'failed', code: 'invalid_request' })
    }
    if (!catId || !sessionId) {
      this.warn(`Cats tidy draft rejected: missing ${catId ? 'sessionId' : 'catId'} (runId=${runId})`)
      return this.publish({ catId, runId, ok: false, status: 'failed', code: LOCAL_CODE_INVALID })
    }

    const path = `/api/cats/${encodeURIComponent(catId)}/tidy-up/draft`
    const body = { draft, run_id: runId, session_id: sessionId }
    let response: unknown
    try {
      response = await this.deps.requestSidecar('POST', path, body)
    } catch (error) {
      this.warn(`Cats tidy draft forward failed: runId=${runId} error=${this.safeError(error)}`)
      return this.publish({ catId, runId, ok: false, status: 'failed', code: LOCAL_CODE_FORWARD_FAILED })
    }
    const normalized = normalizeCatsTidyResult(response)
    const payload = this.publish({
      catId,
      runId,
      ok: normalized.ok,
      status: normalized.status,
      code: normalized.code,
    })
    if (!payload.ok) {
      this.warn(`Cats tidy draft compile failed: runId=${runId} catId=${catId} code=${payload.code}`)
    }
    return payload
  }

  private publish(payload: CatsTidyResultPayload): CatsTidyResultPayload {
    const frozen: CatsTidyResultPayload = Object.freeze({
      catId: payload.catId,
      runId: payload.runId,
      ok: payload.ok,
      status: payload.status,
      code: payload.code,
    })
    try {
      this.deps.emitResult(frozen)
    } catch (error) {
      this.warn(`Cats tidy result event delivery failed: ${this.safeError(error)}`)
    }
    return frozen
  }

  private resolveCatIdSafely(sessionId: string): string | null {
    if (!sessionId) return null
    try {
      return this.deps.resolveCatId(sessionId) ?? null
    } catch (error) {
      this.warn(`Cats tidy draft cat lookup failed: ${this.safeError(error)}`)
      return null
    }
  }

  private rememberRunId(runId: string): void {
    this.processedRunIds.add(runId)
    while (this.processedRunIds.size > this.processedLimit) {
      const oldest = this.processedRunIds.values().next().value
      if (typeof oldest !== 'string') break
      this.processedRunIds.delete(oldest)
    }
  }

  private safeError(error: unknown): string {
    let text: string
    try {
      text = redactClientError(error)
    } catch {
      text = 'error'
    }
    return text.slice(0, 300)
  }

  private warn(message: string): void {
    try {
      this.deps.warn?.(message)
    } catch {
      // Logging must never break draft forwarding.
    }
  }
}