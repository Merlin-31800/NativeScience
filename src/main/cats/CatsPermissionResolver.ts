/**
 * Phase 1 / Wave 5A (B-PERM-CORE): Cats permission resolver.
 *
 * Pure resolution + read-only store lookups. This module never writes to the
 * store and never mutates PermissionEngine; the host boundary (entry.ts, wired
 * in Wave 5B) consumes the returned EffectivePermission / RpcAccessDecision.
 *
 * Mechanism invariants (P0D §2.1-2.5 / §3.2):
 * - Five-tier choice precedence (lowest -> highest):
 *     own < default (source "all") < overrides[agent] (source "agent")
 *         < bot cat_meta.permissionMode (source "bot")
 *         < home picked mode (source "home")
 *         < per-turn launch/turn mode (source "turn")
 *         < system hard constraints (writeAccess=readonly / workspaceContext=none)
 *   NOTE: the legacy three-tier `catsPermissionMode` compatibility input sits
 *   above global defaults and below explicit five-tier turn/home/bot requests.
 * - Every choice passes the shared capability matrix (`resolveAgentChoice`):
 *   unsupported choices downgrade to `ask` with `downgraded:true`; invalid
 *   explicit modes fail closed to `ask` with reason `invalid_requested_mode`.
 * - Launch patches are validated with `LaunchPermissionSchema` (strict): any
 *   unknown key / reserved option key / NUL / over-limit value throws.
 * - Cats `full-access` stays `full-access` at the capability layer but its
 *   runtime Cats mode is downgraded to CATS_FULL_ACCESS_RUNTIME_MODE
 *   (`workspace_write`), never a true yolo mode.
 * - `accept-edits` maps to native `ask` + cats `controlled` with
 *   `editAutoApprove:true` (only EDIT_TOOLS inside the bound workspace are
 *   auto-allowed by PermissionEngine; delete/shell/outside/MCP writes stay
 *   ask/deny).
 * - System read-only constraints force `readOnly:true`, `nativeMode:"bypass"`,
 *   `catsMode:"read_only"` and disable editAutoApprove regardless of the
 *   requested/bot/turn tier.
 * - `bot_conversation_acts_for` is read ONLY from the store. Missing/invalid
 *   rows normalize to `member:unknown` (fail-closed) and cross-cat rows are
 *   refused; caller-supplied `actsFor` values are always ignored.
 */

import {
  CATS_FULL_ACCESS_RUNTIME_MODE,
  LaunchPermissionSchema,
  isPermissionChoice,
  resolveAgentChoice,
  resolveAgentPreference,
  type AgentModeMatrix,
  type AgentPermissionSettings,
  type PermissionChoice,
} from '../../shared/permissionModes'
import {
  decideRpcAccess as decideSharedRpcAccess,
  parseActsFor,
  type ActsForValue,
  type RpcAccessDecision,
  type RpcCaller,
  type RpcMeta,
} from '../../shared/rpcAudience'
import type { CatsPermissionMode } from './CatsPermissionPolicy'

export type NativeEngineMode = 'ask' | 'plan' | 'bypass' | 'guarded'
export type EffectivePermissionSource = 'agent' | 'all' | 'bot' | 'home' | 'turn'
export type EffectivePermissionReason =
  | 'ok'
  | 'agent_does_not_support_mode'
  | 'invalid_requested_mode'
  | 'cats_full_access_runtime_downgrade'
  | 'system_readonly_override'
  | 'legacy_cats_read_only'

export interface CatsPermissionCatMetaLike {
  permissionMode?: unknown
  permission_mode?: unknown
  catsPermissionMode?: unknown
}

export interface CatsPermissionPermissionSettingsLike {
  agentPermissionDefault?: unknown
  agentPermissionOverrides?: unknown
}

export interface CatsPermissionActsForRowLike {
  sessionId?: unknown
  session_id?: unknown
  catId?: unknown
  cat_id?: unknown
  actsFor?: unknown
  acts_for?: unknown
}

/**
 * Structural read-only store contract. The real `CatsHostMetaStore` satisfies
 * it; tests may inject a tiny in-memory fake. No write methods are declared or
 * called here.
 */
export interface CatsPermissionReadStore {
  getActsFor?(sessionId: string): CatsPermissionActsForRowLike | null | undefined
  getPermissionSettings?(): CatsPermissionPermissionSettingsLike | null | undefined
  getCatMeta?(catId: string): CatsPermissionCatMetaLike | null | undefined
}

export interface EffectivePermission {
  /** Validated/normalized choice that entered the capability matrix. */
  requested: PermissionChoice
  /** Choice after the per-agent capability matrix (before runtime mapping). */
  effective: PermissionChoice
  /** Where the winning choice came from. */
  source: EffectivePermissionSource
  downgraded: boolean
  reason: EffectivePermissionReason
  nativeMode: NativeEngineMode
  catsMode: CatsPermissionMode
  /** accept-edits only: auto-allow EDIT_TOOLS whose realpath is inside workspace. */
  editAutoApprove: boolean
  /** System hard constraint (writeAccess=readonly / workspaceContext=none). */
  readOnly: boolean
  /** cron task file-write deny flag (P0D §3.2: addSessionWriteDeny). */
  restrictFileWrites: boolean
  /** cron-* session context flag (P0D §3.2: setSessionCronContext). */
  cronSession: boolean
  /** Store-resolved acts_for (never caller supplied); fail-closed member:unknown. */
  actsFor: ActsForValue
  actsForMissing: boolean
  actsForCatMismatch: boolean
  /** Resolved agent key (string form; empty when not a string). */
  agent: string
}

export interface ResolvedSessionActsFor {
  actsFor: ActsForValue
  missing: boolean
  catMismatch: boolean
  row: CatsPermissionActsForRowLike | null
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function safeStoreRead<T>(read: (() => T | null | undefined) | undefined): T | undefined {
  if (!read) return undefined
  try {
    const value = read()
    return value === null || value === undefined ? undefined : value
  } catch {
    // Store read failures must fail closed, never crash resolution.
    return undefined
  }
}

function normalizeLegacyCatsMode(value: unknown): CatsPermissionMode | null {
  return value === 'read_only' || value === 'controlled' || value === 'workspace_write'
    ? value
    : null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Read-only `bot_conversation_acts_for` lookup.
 *
 * - missing store/sessionId/row -> {actsFor:'member:unknown', missing:true}
 * - invalid stored value -> same fail-closed normalization
 * - row owned by another cat (expectedCatId provided) -> catMismatch:true,
 *   normalized to member:unknown/missing so callers refuse cross-cat access.
 */
export function resolveActsForFromStore(
  store: CatsPermissionReadStore | null | undefined,
  sessionId: unknown,
  options: { catId?: unknown } = {}
): ResolvedSessionActsFor {
  if (!store || typeof store.getActsFor !== 'function' || !isNonEmptyString(sessionId)) {
    return { actsFor: 'member:unknown', missing: true, catMismatch: false, row: null }
  }
  const trimSession = sessionId.trim()
  let row: CatsPermissionActsForRowLike | null | undefined
  try {
    row = store.getActsFor(trimSession)
  } catch {
    row = null
  }
  if (!row || typeof row !== 'object') {
    return { actsFor: 'member:unknown', missing: true, catMismatch: false, row: null }
  }
  const expectedCatId = isNonEmptyString(options.catId) ? options.catId.trim() : null
  const rawCatId = row.catId !== undefined ? row.catId : row.cat_id
  const rowCatId = typeof rawCatId === 'string' && rawCatId.trim().length > 0 ? rawCatId.trim() : null
  if (expectedCatId !== null && rowCatId !== expectedCatId) {
    return { actsFor: 'member:unknown', missing: true, catMismatch: true, row }
  }
  const rawActsFor = row.actsFor !== undefined ? row.actsFor : row.acts_for
  const parsed = parseActsFor(rawActsFor)
  if (parsed.missing) {
    return { actsFor: 'member:unknown', missing: true, catMismatch: false, row }
  }
  return { actsFor: parsed.actsFor, missing: false, catMismatch: false, row }
}

export interface ResolveEffectivePermissionInput {
  /** Agent kind; defaults to 'native' when omitted. Unknown values fail closed. */
  agent?: unknown
  store?: CatsPermissionReadStore | null
  catId?: unknown
  sessionId?: unknown
  /** Injected settings (tests / callers that already read the store). */
  settings?: AgentPermissionSettings | CatsPermissionPermissionSettingsLike | null
  /** Injected cat_meta row (tests / callers that already read the store). */
  catMeta?: CatsPermissionCatMetaLike | null
  /** Per-turn mode (highest mode tier before system constraints). */
  turnMode?: unknown
  /** Alias for turnMode; kept explicit for tests/readability. */
  requested?: unknown
  /** Raw launch patch; validated strictly via LaunchPermissionSchema (throws). */
  launch?: unknown
  /** Home-session picked tier (concrete choice, or 'own' to follow bot tier). */
  homePickedMode?: unknown
  /** Orca-shaped homePermissionFollowed: "picked"/"own"/<tier>. */
  homePermissionFollowed?: unknown
  /** Legacy three-tier compatibility input (above default, below explicit tiers). */
  legacyCatsPermissionMode?: unknown
  /** Legacy cat config value used only when effective === 'own'. */
  ownCatsMode?: unknown
  /** System hard constraints. */
  writeAccess?: unknown
  workspaceContext?: unknown
  restrictFileWrites?: unknown
  matrix?: AgentModeMatrix
}

interface ModeSelection {
  mode: PermissionChoice
  source: EffectivePermissionSource
  invalid: boolean
  legacyReadOnly?: boolean
}

function parseLaunchMode(launch: unknown): PermissionChoice | null {
  // Strict schema: unknown keys, reserved option keys, NUL, over-limit values
  // and invalid permissionMode all throw (ZodError) instead of being stripped.
  const parsed = LaunchPermissionSchema.parse(launch)
  const mode = parsed.permissionMode
  if (mode === undefined || mode === 'default') return null
  return mode
}

function selectTurnMode(input: ResolveEffectivePermissionInput): ModeSelection | null {
  if (hasOwn(input, 'launch') && input.launch !== undefined) {
    const mode = parseLaunchMode(input.launch)
    return mode ? { mode, source: 'turn', invalid: false } : null
  }
  const raw = input.turnMode !== undefined ? input.turnMode : input.requested
  if (raw === undefined || raw === null || raw === 'default') return null
  if (isPermissionChoice(raw)) return { mode: raw, source: 'turn', invalid: false }
  return { mode: 'ask', source: 'turn', invalid: true }
}

function selectHomeMode(input: ResolveEffectivePermissionInput): ModeSelection | null {
  let raw: unknown
  if (input.homePickedMode !== undefined && input.homePickedMode !== null) {
    raw = input.homePickedMode
    if (raw === 'own') return null // own === follow bot tier
  } else if (input.homePermissionFollowed !== undefined && input.homePermissionFollowed !== null) {
    raw = input.homePermissionFollowed
    if (raw === 'own' || raw === 'picked') return null
  } else {
    return null
  }
  if (isPermissionChoice(raw)) return { mode: raw, source: 'home', invalid: false }
  return { mode: 'ask', source: 'home', invalid: true }
}

function selectBotMode(catMeta: CatsPermissionCatMetaLike | null | undefined): ModeSelection | null {
  if (!catMeta || typeof catMeta !== 'object') return null
  let raw: unknown
  if (hasOwn(catMeta, 'permissionMode') && catMeta.permissionMode !== undefined) {
    raw = catMeta.permissionMode
  } else if (hasOwn(catMeta, 'permission_mode') && catMeta.permission_mode !== undefined) {
    raw = catMeta.permission_mode
  } else {
    return null
  }
  if (raw === null) return null
  if (isPermissionChoice(raw)) return { mode: raw, source: 'bot', invalid: false }
  return { mode: 'ask', source: 'bot', invalid: true }
}

function selectLegacyMode(input: ResolveEffectivePermissionInput): ModeSelection | null {
  if (input.legacyCatsPermissionMode === undefined || input.legacyCatsPermissionMode === null) {
    return null
  }
  const legacy = normalizeLegacyCatsMode(input.legacyCatsPermissionMode)
  if (legacy === 'read_only') {
    return { mode: 'ask', source: 'all', invalid: false, legacyReadOnly: true }
  }
  if (legacy === 'controlled') return { mode: 'ask', source: 'all', invalid: false }
  if (legacy === 'workspace_write') return { mode: 'auto', source: 'all', invalid: false }
  return { mode: 'ask', source: 'all', invalid: true }
}

type RuntimeMapping = Pick<EffectivePermission, 'nativeMode' | 'catsMode' | 'editAutoApprove'>

function mapEffectiveToRuntime(
  effective: PermissionChoice,
  ownCatsMode: CatsPermissionMode
): RuntimeMapping {
  switch (effective) {
    case 'own':
      return { nativeMode: 'ask', catsMode: ownCatsMode, editAutoApprove: false }
    case 'ask':
      return { nativeMode: 'ask', catsMode: 'controlled', editAutoApprove: false }
    case 'accept-edits':
      return { nativeMode: 'ask', catsMode: 'controlled', editAutoApprove: true }
    case 'auto':
      return { nativeMode: 'guarded', catsMode: 'workspace_write', editAutoApprove: false }
    case 'full-access':
      return {
        nativeMode: 'bypass',
        // Cats runtime intentionally downgrades full-access to workspace_write
        // (P5A CATS_FULL_ACCESS_RUNTIME_MODE); never true yolo.
        catsMode: CATS_FULL_ACCESS_RUNTIME_MODE,
        editAutoApprove: false,
      }
  }
}

/**
 * Resolve the effective permission for one Cats/Native turn.
 *
 * This function is synchronous and side-effect free: it only calls the
 * store's read methods (`getPermissionSettings`, `getCatMeta`, `getActsFor`).
 */
export function resolveEffectivePermission(
  input: ResolveEffectivePermissionInput = {}
): EffectivePermission {
  const rawAgent = input.agent === undefined ? 'native' : input.agent
  const agentKey = typeof rawAgent === 'string' ? rawAgent : ''

  const rawSettings =
    input.settings !== undefined
      ? input.settings
      : input.store && typeof input.store.getPermissionSettings === 'function'
        ? safeStoreRead(() => input.store!.getPermissionSettings!())
        : undefined
  const settings: AgentPermissionSettings | null | undefined =
    rawSettings === undefined
      ? undefined
      : rawSettings === null
        ? null
        : {
            agentPermissionDefault: rawSettings.agentPermissionDefault as PermissionChoice,
            agentPermissionOverrides:
              rawSettings.agentPermissionOverrides !== null &&
              typeof rawSettings.agentPermissionOverrides === 'object' &&
              !Array.isArray(rawSettings.agentPermissionOverrides)
                ? (rawSettings.agentPermissionOverrides as Record<string, unknown>)
                : {},
          }

  const catMeta: CatsPermissionCatMetaLike | null | undefined =
    input.catMeta !== undefined
      ? input.catMeta
      : input.store &&
          typeof input.store.getCatMeta === 'function' &&
          isNonEmptyString(input.catId)
        ? (safeStoreRead(() => input.store!.getCatMeta!(input.catId as string)) ?? null)
        : null

  // Highest-to-lowest mode tier selection.
  let selection: ModeSelection | null = null
  let legacyReadOnly = false
  selection = selectTurnMode(input)
  if (!selection) selection = selectHomeMode(input)
  if (!selection) selection = selectBotMode(catMeta)
  if (!selection) {
    selection = selectLegacyMode(input)
    if (selection?.legacyReadOnly) legacyReadOnly = true
  }
  if (!selection) {
    const preference = resolveAgentPreference(rawAgent, settings ?? undefined)
    selection = { mode: preference.choice, source: preference.source, invalid: false }
  }

  let requested: PermissionChoice
  let effective: PermissionChoice
  let downgraded: boolean
  let reason: EffectivePermissionReason

  if (selection.invalid) {
    requested = 'ask'
    effective = 'ask'
    downgraded = true
    reason = 'invalid_requested_mode'
  } else {
    const resolved = resolveAgentChoice(rawAgent, selection.mode, input.matrix)
    requested = resolved.requested
    effective = resolved.effective
    downgraded = resolved.downgraded
    reason = resolved.reason ?? 'ok'
  }

  // Deterministic agent identity for the Cats full-access runtime downgrade
  // (prototype names never equal the literal 'cats').
  const isCatsAgent = rawAgent === 'cats'
  if (!selection.invalid && isCatsAgent && effective === 'full-access') {
    downgraded = true
    reason = 'cats_full_access_runtime_downgrade'
  }

  // Legacy cat config supplies the catsMode for `own` (default controlled).
  const rawOwnCatsMode =
    input.ownCatsMode !== undefined
      ? input.ownCatsMode
      : catMeta && typeof catMeta === 'object' && catMeta.catsPermissionMode !== undefined
        ? catMeta.catsPermissionMode
        : undefined
  const ownCatsMode: CatsPermissionMode = normalizeLegacyCatsMode(rawOwnCatsMode) ?? 'controlled'

  const mapping = mapEffectiveToRuntime(effective, ownCatsMode)
  let nativeMode = mapping.nativeMode
  let catsMode = mapping.catsMode
  let editAutoApprove = mapping.editAutoApprove
  let readOnly = false

  // System hard constraints override every mode tier (P0D §3.2).
  const systemReadOnly =
    input.writeAccess === 'readonly' ||
    input.workspaceContext === 'none' ||
    legacyReadOnly
  if (systemReadOnly) {
    readOnly = true
    nativeMode = 'bypass'
    // PermissionEngine returns from evaluateCatsPolicy before its generic
    // sessionReadOnly gate, so the Cats side must be read_only to fail closed.
    catsMode = 'read_only'
    editAutoApprove = false
    reason = legacyReadOnly && input.writeAccess !== 'readonly' && input.workspaceContext !== 'none'
      ? 'legacy_cats_read_only'
      : 'system_readonly_override'
  }

  const acts = resolveActsForFromStore(input.store, input.sessionId, { catId: input.catId })
  const sessionIdStr = typeof input.sessionId === 'string' ? input.sessionId : ''

  return {
    requested,
    effective,
    source: selection.source,
    downgraded,
    reason,
    nativeMode,
    catsMode,
    editAutoApprove,
    readOnly,
    restrictFileWrites: input.restrictFileWrites === true,
    cronSession: sessionIdStr.startsWith('cron-'),
    actsFor: acts.actsFor,
    actsForMissing: acts.missing,
    actsForCatMismatch: acts.catMismatch,
    agent: agentKey,
  }
}

export interface DecideCatsRpcAccessInput {
  gateway?: RpcCaller['gateway']
  deviceTrusted?: boolean
  workspaceGrant?: RpcCaller['workspaceGrant']
  callerWorkspaceId?: string
  targetWorkspaceId?: string
  callerCatId?: string
  targetCatId?: string
  callerSessionId?: string
  targetSessionId?: string
  ownsTargetResource?: boolean
  /** Read-only store used to resolve acts_for; NEVER caller supplied actsFor. */
  store?: CatsPermissionReadStore | null
  sessionId?: unknown
  catId?: unknown
}

export interface CatsRpcAccessDecision extends RpcAccessDecision {
  actsFor: ActsForValue
  actsForMissing: boolean
  actsForSource: 'store' | 'missing'
}

/**
 * RPC audience gate for Wave 5B dispatch.
 *
 * `acts_for` is always resolved from the store row for (sessionId, catId).
 * Any `actsFor` / `acts_for` property on the input object is ignored, so a
 * forged request payload (`{actsFor:'owner'}`) cannot escalate. Cross-cat rows
 * are refused outright. Missing rows normalize to `member:unknown`, which the
 * shared decision refuses for every non-sharedAgentOnly method (T2).
 */
export function decideCatsRpcAccess(
  methodOrMeta: string | RpcMeta | null | undefined,
  input: DecideCatsRpcAccessInput = {}
): CatsRpcAccessDecision {
  const acts = resolveActsForFromStore(input.store, input.sessionId, { catId: input.catId })
  const meta = {
    actsFor: acts.actsFor,
    actsForMissing: acts.missing,
    actsForSource: (acts.missing ? 'missing' : 'store') as 'store' | 'missing',
  }
  if (acts.catMismatch) {
    return Object.freeze({
      verdict: 'refused' as const,
      allowed: false,
      reason: 'cat_mismatch' as const,
      ...meta,
    })
  }
  const callerSessionId = input.callerSessionId ?? (isNonEmptyString(input.sessionId) ? input.sessionId.trim() : undefined)
  const callerCatId = input.callerCatId ?? (isNonEmptyString(input.catId) ? input.catId.trim() : undefined)
  const caller: RpcCaller = {
    ...(input.gateway !== undefined ? { gateway: input.gateway } : {}),
    // Critical fail-closed detail: pass null (not the sentinel "member:unknown")
    // so shared parseActsFor marks actsForMissing=true. The literal string
    // "member:unknown" would otherwise match member:<id> and make a missing row
    // look like a valid member on viewOwnerWindow partitions.
    actsFor: acts.missing ? null : acts.actsFor,
    ...(input.deviceTrusted !== undefined ? { deviceTrusted: input.deviceTrusted } : {}),
    ...(input.workspaceGrant !== undefined ? { workspaceGrant: input.workspaceGrant } : {}),
    ...(input.callerWorkspaceId !== undefined ? { callerWorkspaceId: input.callerWorkspaceId } : {}),
    ...(input.targetWorkspaceId !== undefined ? { targetWorkspaceId: input.targetWorkspaceId } : {}),
    ...(callerCatId !== undefined ? { callerCatId } : {}),
    ...(input.targetCatId !== undefined ? { targetCatId: input.targetCatId } : {}),
    ...(callerSessionId !== undefined ? { callerSessionId } : {}),
    ...(input.targetSessionId !== undefined ? { targetSessionId: input.targetSessionId } : {}),
    ...(input.ownsTargetResource !== undefined ? { ownsTargetResource: input.ownsTargetResource } : {}),
  }
  const decision = decideSharedRpcAccess(methodOrMeta, caller)
  return Object.freeze({ ...decision, ...meta })
}