/**
 * Cats GroupTurn Relay 领域模型与 IPC 桥契约（target runtime: both）
 *
 * 零 node:* / fs 静态导入闭包：主进程与渲染进程共享。
 * 支持 `off`、`mentions_only` 与 `all_bots` 有限顺序接力。
 */

export type GroupRelayMode = 'off' | 'mentions_only' | 'all_bots'

export type GroupTurnStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'timed_out'
  | 'interrupted'
  | 'budget_exceeded'

export interface GroupRelayPrefs {
  group_id: string
  relay_mode: GroupRelayMode
  max_steps: number
  token_budget: number | null
  updated_at: string
}

export interface SetGroupRelayPrefsInput {
  group_id: string
  relay_mode: GroupRelayMode
  max_steps?: number
  token_budget?: number | null
}

export interface GroupTurnMemberSnapshot {
  cat_id: string
  display_name: string
  state: string
}

export interface GroupTurnRecord {
  turn_id: string
  group_id: string
  trigger_message_id: string
  relay_mode: GroupRelayMode
  member_snapshot: GroupTurnMemberSnapshot[]
  target_cat_ids: string[]
  current_step: number
  max_steps: number
  token_budget?: number | null
  tokens_used?: number
  cancel_epoch: number
  status: GroupTurnStatus
  error: string | null
  deadline_at: string
  created_at: string
  updated_at: string
  // Phase 4 (P0C §4.6) additive fields; all optional so Phase 3 callers stay compatible.
  message_text?: string | null
  reply_mode?: ReplyMode
  follow_ups?: FollowUps
  reply_order?: number | null
  last_reply_tie?: number | null
  steer_fallback?: string | null
}

export interface StartGroupTurnInput {
  groupId: string
  triggerMessageId: string
  messageText: string
  senderCatId?: string
  /**
   * Explicit mentions supplied by the composer (cat_id or display_name, leading `@` tolerated).
   * Consumed by `mentions_only` mode together with `@` mentions found in `messageText`.
   */
  mentions?: string[]
  /**
   * True when this trigger was authored by the human user through the group
   * composer. Human triggers must not drop an explicitly @mentioned member just
   * because that member also carries the UI pseudo-sender id.
   */
  isHumanTrigger?: boolean
  relayMode?: GroupRelayMode
  /** Phase 4: explicit operation id supplied by the caller (validated via classifyOperationId). */
  operationId?: string
  /** Phase 4: structured reply mode; when absent callers map relayMode -> replyMode. */
  replyMode?: ReplyMode
  /** Phase 4: steer/queue binding preference for follow-up messages. */
  followUps?: FollowUps
  maxSteps?: number
  tokenBudget?: number | null
  deadlineMs?: number
}

export type StartMentionsTurnInput = StartGroupTurnInput

export interface CatsRelayBridge {
  getPrefs: (groupId: string) => Promise<GroupRelayPrefs>
  setPrefs: (input: SetGroupRelayPrefsInput) => Promise<GroupRelayPrefs>
  startTurn: (input: StartGroupTurnInput) => Promise<GroupTurnRecord>
  startMentionsTurn: (input: StartMentionsTurnInput) => Promise<GroupTurnRecord>
  cancelTurn: (turnId: string) => Promise<GroupTurnRecord | null>
  listTurns: (groupId: string, limit?: number) => Promise<GroupTurnRecord[]>
}

// ---------------------------------------------------------------------------
// Phase 4 (P0C W1) additive contract: reply mode / follow-ups / error codes
// ---------------------------------------------------------------------------

export type ReplyMode =
  | { kind: 'mentions' }
  | { kind: 'all' }
  | { kind: 'bot'; botId?: string }

export type FollowUps = 'steer' | 'queue'

export type GroupTurnErrorCode =
  | 'group_operation_conflict'
  | 'group_operation_id_invalid'
  | 'groupMentionAmbiguous'
  | 'groupMentionUnavailable'
  | 'groupReplierNotMember'
  | 'host_meta_read_only'
  | 'journal_read_only'
  | 'reply_order_exhausted'
  | 'reply_order_corrupt'

// ---------------------------------------------------------------------------
// Phase 4 (P0C §2.5 / §4.4) operationId generation and classification
// ---------------------------------------------------------------------------

/** Canonical Phase 4 operationId shape: `<createdAtMs>-<32 lowercase hex>`. */
export const OPERATION_ID_RE = /^[1-9][0-9]{12,15}-[0-9a-f]{32}$/
export const MAX_OPERATION_ID_LENGTH = 128

export type OperationIdKind = 'orca' | 'legacy'

export type OperationIdClassification =
  | { ok: true; value: string; kind: OperationIdKind }
  | { ok: false; code: 'group_operation_id_invalid' }

/**
 * Cryptographically strong default byte source with zero Node-only imports
 * (`src/shared` is bundled for both main and renderer). Available in Node >= 19
 * and all modern browsers via globalThis.crypto.getRandomValues.
 */
function defaultOperationIdRandom(n: number): Uint8Array {
  const bytes = new Uint8Array(n)
  const cryptoHolder = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto
  if (!cryptoHolder || typeof cryptoHolder.getRandomValues !== 'function') {
    throw new Error('crypto.getRandomValues is unavailable for operationId generation')
  }
  cryptoHolder.getRandomValues(bytes)
  return bytes
}

/**
 * Generate `<nowMs>-<32 lowercase hex>` (P0C §4.4). `random` is injectable for
 * deterministic tests; callers should pass a monotonic timestamp (see
 * `nextOperationIdTimestamp`) so in-process clock rollback cannot reuse an id.
 */
export function generateOperationId(
  nowMs: number = Date.now(),
  random: (n: number) => Uint8Array = defaultOperationIdRandom
): string {
  const raw = random(16)
  const bytes = raw instanceof Uint8Array ? raw : Uint8Array.from(raw)
  let hex = ''
  for (let i = 0; i < 16; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0')
  }
  return `${nowMs}-${hex}`
}

/**
 * Pure clock guard for operationId generation (P0C §2.5): if the wall clock is
 * at or behind the last issued millisecond, advance by one. Non-finite/sentinel
 * `lastIssuedMs` values fall back to `nowMs`.
 */
export function nextOperationIdTimestamp(
  nowMs: number,
  lastIssuedMs: number | null | undefined
): number {
  const now = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now()
  if (typeof lastIssuedMs !== 'number' || !Number.isFinite(lastIssuedMs)) return now
  const last = Math.floor(lastIssuedMs)
  return now > last ? now : last + 1
}

/**
 * Classify a caller-supplied operationId without throwing (P0C §4.4):
 * 1. canonical `<ms>-<hex32>` -> orca;
 * 2. otherwise visible ASCII (0x21-0x7e), non-empty, <=128 chars, no NUL/control/whitespace
 *    -> legacy (compat with existing `op-*` clients/tests);
 * 3. with `strict: true`, legacy is rejected;
 * 4. anything else -> `{ok:false, code:'group_operation_id_invalid'}`.
 */
export function classifyOperationId(
  raw: unknown,
  opts?: { strict?: boolean }
): OperationIdClassification {
  if (typeof raw !== 'string') return { ok: false, code: 'group_operation_id_invalid' }
  const value = raw.trim()
  if (!value || value.length > MAX_OPERATION_ID_LENGTH || value.includes('\0')) {
    return { ok: false, code: 'group_operation_id_invalid' }
  }
  if (OPERATION_ID_RE.test(value)) return { ok: true, value, kind: 'orca' }
  if (!opts?.strict && /^[\x21-\x7e]+$/.test(value)) return { ok: true, value, kind: 'legacy' }
  return { ok: false, code: 'group_operation_id_invalid' }
}
