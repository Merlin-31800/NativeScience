/**
 * Phase 1 / WP1: declarative RPC audience metadata and the four-state access
 * decision (`scoped | filtered | own | refused`).
 *
 * Pure module: no filesystem / Electron / Node imports. The declaration table
 * is the single authority: an undeclared method is refused fail-closed, and a
 * malformed metadata object is also refused even if handed in directly.
 *
 * This module only decides audience access. It does not execute handlers,
 * audit, or mutate state; wave 2 wires it at the host dispatch / IPC / WS /
 * sidecar boundaries.
 */

export const RPC_AUDIENCE = Object.freeze({
  sharedAgentOnly: 'sharedAgentOnly',
  accountWide: 'accountWide',
  viewOwnerWindowOwnFacts: 'viewOwnerWindow.ownFacts',
  viewOwnerWindowQuietStreams: 'viewOwnerWindow.quietStreams',
  hostList: 'hostList',
} as const)

export type RpcAudience = (typeof RPC_AUDIENCE)[keyof typeof RPC_AUDIENCE]

export const RPC_AUDIENCE_VALUES: readonly RpcAudience[] = Object.freeze(
  Object.values(RPC_AUDIENCE)
)

export const RPC_PERMISSIONS = ['workspace', 'accounts-admin'] as const
export type RpcPermission = (typeof RPC_PERMISSIONS)[number]

export const RPC_SHARES = ['not-shared', 'shared'] as const
export type RpcShare = (typeof RPC_SHARES)[number]

/** `read` methods may be projected under `filtered`; `write` methods may not. */
export const RPC_ACCESS_KINDS = ['read', 'write'] as const
export type RpcAccess = (typeof RPC_ACCESS_KINDS)[number]

export interface RpcMeta {
  readonly audience: RpcAudience
  readonly permission: RpcPermission
  readonly share: RpcShare
  readonly access: RpcAccess
}

const RPC_METHOD_BY_META = new WeakMap<RpcMeta, string>()

function defineRpc(
  method: string,
  audience: RpcAudience,
  permission: RpcPermission,
  share: RpcShare,
  access: RpcAccess
): RpcMeta {
  const meta: RpcMeta = Object.freeze({ audience, permission, share, access })
  // Lets callers pass RPC_META[method] directly (as in the spec pseudocode)
  // while still allowing gateway-specific method checks.
  RPC_METHOD_BY_META.set(meta, method)
  return meta
}

/**
 * Concrete declaration table for Native host / IPC / sidecar RPCs.
 *
 * Classification follows P0D §2.5:
 * - sharedAgentOnly: session/chat/memory-own tooling;
 * - accountWide: connector grants, account credentials, provider secrets;
 * - viewOwnerWindow.*: owner-facing read projections / quiet streams;
 * - hostList: host/workspace/runtime enumeration.
 */
export const RPC_META: Readonly<Record<string, RpcMeta>> = Object.freeze({
  // --- sidecar loopback (only these two are accepted on that gateway) ---
  'agent-run': defineRpc('agent-run', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'agent-run-cancel': defineRpc(
    'agent-run-cancel',
    RPC_AUDIENCE.sharedAgentOnly,
    'workspace',
    'not-shared',
    'write'
  ),

  // --- sharedAgentOnly: agent/session-owned operations ---
  'mcp.catsCall': defineRpc('mcp.catsCall', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'turn.submit': defineRpc('turn.submit', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  send: defineRpc('send', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  abort: defineRpc('abort', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'turn.send': defineRpc('turn.send', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'turn.abort': defineRpc('turn.abort', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  approval: defineRpc('approval', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'approval.respond': defineRpc('approval.respond', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'permission.set': defineRpc('permission.set', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'permission.get': defineRpc('permission.get', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'session.create': defineRpc('session.create', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'session.delete': defineRpc('session.delete', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'session.append': defineRpc('session.append', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'session.fork': defineRpc('session.fork', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'session.branch': defineRpc('session.branch', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'session.rename': defineRpc('session.rename', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'session.tag': defineRpc('session.tag', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'session.release': defineRpc('session.release', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'session.subscribe': defineRpc('session.subscribe', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'session.unsubscribe': defineRpc('session.unsubscribe', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cats.read.list': defineRpc('cats.read.list', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'shared', 'read'),
  'cats.read.get': defineRpc('cats.read.get', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'shared', 'read'),
  'cats.chat.list': defineRpc('cats.chat.list', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'shared', 'read'),
  'cats.chat.get': defineRpc('cats.chat.get', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'shared', 'read'),
  'cats.chat.send': defineRpc('cats.chat.send', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cats.memory.history': defineRpc('cats.memory.history', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'shared', 'read'),
  'cats.memory.undo': defineRpc('cats.memory.undo', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cats.tools.catalog': defineRpc('cats.tools.catalog', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'shared', 'read'),
  'cats.approval.list-own': defineRpc('cats.approval.list-own', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'cats.approval.decide': defineRpc('cats.approval.decide', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cats.approval.cancel': defineRpc('cats.approval.cancel', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cats.tidy.get': defineRpc('cats.tidy.get', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'shared', 'read'),
  'cats.tidy.now': defineRpc('cats.tidy.now', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cats.tidy.undo': defineRpc('cats.tidy.undo', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),

  // --- accountWide: owner-only account / connector / credential administration ---
  'cats.connector.grant.save': defineRpc('cats.connector.grant.save', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'cats.connector.grant.forget': defineRpc('cats.connector.grant.forget', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'cats.account.get': defineRpc('cats.account.get', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'read'),
  'cats.account.list': defineRpc('cats.account.list', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'read'),
  'cats.account.update': defineRpc('cats.account.update', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'cats.account.delete': defineRpc('cats.account.delete', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'mcp.credentials.list': defineRpc('mcp.credentials.list', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'read'),
  'mcp.credentials.save': defineRpc('mcp.credentials.save', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'mcp.credentials.remove': defineRpc('mcp.credentials.remove', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'mcp.save': defineRpc('mcp.save', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'mcp.remove': defineRpc('mcp.remove', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'mcp.toggle': defineRpc('mcp.toggle', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'mcp.reload': defineRpc('mcp.reload', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'mcp.disconnect': defineRpc('mcp.disconnect', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'provider.secret.set': defineRpc('provider.secret.set', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),
  'provider.secret.delete': defineRpc('provider.secret.delete', RPC_AUDIENCE.accountWide, 'accounts-admin', 'not-shared', 'write'),

  // --- viewOwnerWindow.ownFacts: read-only owner view projections ---
  'session.get': defineRpc('session.get', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'session.list': defineRpc('session.list', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'session.history': defineRpc('session.history', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'session.search': defineRpc('session.search', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'turn.get': defineRpc('turn.get', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'session.events.list': defineRpc('session.events.list', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'cats.activity.list': defineRpc('cats.activity.list', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'cats.approvals.history': defineRpc('cats.approvals.history', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'remote.file.list': defineRpc('remote.file.list', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'remote.file.read': defineRpc('remote.file.read', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'remote.git.status': defineRpc('remote.git.status', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'remote.git.diff': defineRpc('remote.git.diff', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'remote.history': defineRpc('remote.history', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'remote.snapshot': defineRpc('remote.snapshot', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'remote.models': defineRpc('remote.models', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'file.list': defineRpc('file.list', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'file.read': defineRpc('file.read', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'git.status': defineRpc('git.status', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),
  'git.diff': defineRpc('git.diff', RPC_AUDIENCE.viewOwnerWindowOwnFacts, 'workspace', 'shared', 'read'),

  // --- viewOwnerWindow.quietStreams: read-only non-intrusive streams ---
  'session.events.subscribe': defineRpc('session.events.subscribe', RPC_AUDIENCE.viewOwnerWindowQuietStreams, 'workspace', 'shared', 'read'),
  'cats.activity.subscribe': defineRpc('cats.activity.subscribe', RPC_AUDIENCE.viewOwnerWindowQuietStreams, 'workspace', 'shared', 'read'),
  'host.events.subscribe': defineRpc('host.events.subscribe', RPC_AUDIENCE.viewOwnerWindowQuietStreams, 'workspace', 'shared', 'read'),

  // --- hostList: host/workspace/runtime enumeration ---
  'host.runtime.list': defineRpc('host.runtime.list', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),
  'host.runtime.status': defineRpc('host.runtime.status', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),
  'host.runtime.processes': defineRpc('host.runtime.processes', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),
  'workspace.catalog': defineRpc('workspace.catalog', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),
  'workspace.list': defineRpc('workspace.list', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),
  'mcp.list': defineRpc('mcp.list', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),
  'subagents.list': defineRpc('subagents.list', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),
  'remote.capabilities': defineRpc('remote.capabilities', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),
  health: defineRpc('health', RPC_AUDIENCE.hostList, 'workspace', 'not-shared', 'read'),

  // --- remaining host methods: owner-only sharedAgentOnly operations ---
  'cron.list': defineRpc('cron.list', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'cron.save': defineRpc('cron.save', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cron.delete': defineRpc('cron.delete', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cron.runNow': defineRpc('cron.runNow', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'cron.parseNatural': defineRpc('cron.parseNatural', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'cron.runs': defineRpc('cron.runs', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'cron.setWorkspace': defineRpc('cron.setWorkspace', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'memory.projects': defineRpc('memory.projects', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'memory.files': defineRpc('memory.files', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'memory.read': defineRpc('memory.read', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'memory.write': defineRpc('memory.write', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'composerHistory.get': defineRpc('composerHistory.get', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'composerHistory.metadata': defineRpc('composerHistory.metadata', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'composerHistory.lookup': defineRpc('composerHistory.lookup', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'composerHistory.batch': defineRpc('composerHistory.batch', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'composerHistory.append': defineRpc('composerHistory.append', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'composerHistory.migrate': defineRpc('composerHistory.migrate', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'subagents.detail': defineRpc('subagents.detail', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'subagents.control': defineRpc('subagents.control', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'context.usage': defineRpc('context.usage', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'mcp.catsTools': defineRpc('mcp.catsTools', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'skills.catsCatalog': defineRpc('skills.catsCatalog', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'provider.test': defineRpc('provider.test', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'provider.availability': defineRpc('provider.availability', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'config.validate': defineRpc('config.validate', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'config.update': defineRpc('config.update', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'desktop.snapshot': defineRpc('desktop.snapshot', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'workspace.action': defineRpc('workspace.action', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'workspace.path': defineRpc('workspace.path', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'remote.steer': defineRpc('remote.steer', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'remote.receipt': defineRpc('remote.receipt', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'remote.queueInterrupt': defineRpc('remote.queueInterrupt', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'remote.queueState': defineRpc('remote.queueState', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'remote.revision': defineRpc('remote.revision', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'remote.subscribe': defineRpc('remote.subscribe', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'remote.queue.list': defineRpc('remote.queue.list', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'remote.queue.update': defineRpc('remote.queue.update', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'queue.list': defineRpc('queue.list', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'read'),
  'queue.update': defineRpc('queue.update', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'attachment.upload': defineRpc('attachment.upload', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'attachment.cancel': defineRpc('attachment.cancel', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'file.write': defineRpc('file.write', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
  'git.mutate': defineRpc('git.mutate', RPC_AUDIENCE.sharedAgentOnly, 'workspace', 'not-shared', 'write'),
})

export const SIDECAR_LOOPBACK_RPC_METHODS: ReadonlySet<string> = new Set(['agent-run', 'agent-run-cancel'])

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

export function getRpcMeta(method: string): RpcMeta | undefined {
  if (typeof method !== 'string' || method.length === 0 || !hasOwn(RPC_META, method)) return undefined
  return RPC_META[method]
}

export function isRpcMeta(value: unknown): value is RpcMeta {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Partial<RpcMeta>
  return (
    (RPC_AUDIENCE_VALUES as readonly unknown[]).includes(candidate.audience) &&
    (RPC_PERMISSIONS as readonly unknown[]).includes(candidate.permission) &&
    (RPC_SHARES as readonly unknown[]).includes(candidate.share) &&
    (RPC_ACCESS_KINDS as readonly unknown[]).includes(candidate.access)
  )
}

/**
 * Completeness guard for the declaration table: every method has a fully
 * declared metadata record and every audience partition is represented.
 */
export function assertRpcMetaTableComplete(table: Readonly<Record<string, RpcMeta>> = RPC_META): void {
  const seenAudiences = new Set<RpcAudience>()
  for (const [method, meta] of Object.entries(table)) {
    if (typeof method !== 'string' || method.length === 0 || !isRpcMeta(meta)) {
      throw new Error(`Invalid RPC_META declaration for method: ${String(method)}`)
    }
    seenAudiences.add(meta.audience)
  }
  for (const audience of RPC_AUDIENCE_VALUES) {
    if (!seenAudiences.has(audience)) {
      throw new Error(`RPC_META has no method declared for audience: ${audience}`)
    }
  }
}

export const RPC_GATEWAYS = ['ipc', 'remote-ws', 'sidecar-loopback'] as const
export type RpcGateway = (typeof RPC_GATEWAYS)[number]

export const RPC_VERDICTS = ['scoped', 'filtered', 'own', 'refused'] as const
export type RpcVerdict = (typeof RPC_VERDICTS)[number]

export type RpcDecisionReason =
  | 'ok'
  | 'rpc_not_declared'
  | 'invalid_rpc_meta'
  | 'invalid_gateway'
  | 'gateway_not_allowed'
  | 'device_untrusted'
  | 'remote_account_wide'
  | 'remote_cats_call'
  | 'workspace_not_granted'
  | 'workspace_mismatch'
  | 'cat_mismatch'
  | 'session_mismatch'
  | 'acts_for_missing'
  | 'accounts_admin_owner_only'
  | 'owner_only'
  | 'anyone_shared_agent_only'
  | 'not_shared'
  | 'not_own_resource'
  | 'write_not_allowed_for_filtered'

export interface RpcWorkspaceGrant {
  readonly granted?: boolean
  readonly callerWorkspaceId?: string
  readonly targetWorkspaceId?: string
}

/**
 * Caller/session facts supplied by the host boundary. `actsFor` must come from
 * the host-owned session binding (`bot_conversation_acts_for`), never from a
 * request payload. Missing/invalid `actsFor` is treated as `member:unknown`.
 */
export interface RpcCaller {
  readonly gateway?: RpcGateway | string
  readonly actsFor?: string | null
  readonly deviceTrusted?: boolean
  readonly workspaceGrant?: boolean | RpcWorkspaceGrant
  readonly callerWorkspaceId?: string
  readonly targetWorkspaceId?: string
  readonly callerCatId?: string
  readonly targetCatId?: string
  readonly callerSessionId?: string
  readonly targetSessionId?: string
  /** True only when the host verified the target resource belongs to this cat/session. */
  readonly ownsTargetResource?: boolean
}

export interface RpcResultFilter {
  readonly kind: 'member-visible-subset'
  readonly allowWrite: false
  readonly stripOwnerPrivate: true
  readonly memberId?: string
  readonly catId?: string
  readonly sessionId?: string
}

export interface RpcAccessDecision {
  readonly verdict: RpcVerdict
  readonly allowed: boolean
  readonly reason: RpcDecisionReason
  readonly filter?: RpcResultFilter
}

function refuse(reason: RpcDecisionReason): RpcAccessDecision {
  return Object.freeze({ verdict: 'refused', allowed: false, reason })
}

function allow(
  verdict: Exclude<RpcVerdict, 'refused'>,
  reason: RpcDecisionReason = 'ok',
  filter?: RpcResultFilter
): RpcAccessDecision {
  return Object.freeze({
    verdict,
    allowed: true,
    reason,
    ...(filter ? { filter: Object.freeze(filter) } : {}),
  })
}

export type ActsForValue = 'owner' | 'anyone' | `member:${string}`

const MEMBER_ACTS_FOR_RE = /^member:\S{1,128}$/

export function parseActsFor(value: unknown): { actsFor: ActsForValue; missing: boolean } {
  if (value === 'owner' || value === 'anyone') return { actsFor: value, missing: false }
  if (typeof value === 'string' && MEMBER_ACTS_FOR_RE.test(value)) {
    return { actsFor: value as `member:${string}`, missing: false }
  }
  return { actsFor: 'member:unknown', missing: true }
}

function workspaceIds(caller: RpcCaller): {
  callerWorkspaceId?: string
  targetWorkspaceId?: string
  granted?: boolean
  explicitlyGranted: boolean
} {
  const raw = caller.workspaceGrant
  const obj = raw !== null && typeof raw === 'object' ? raw : undefined
  const callerWorkspaceId = caller.callerWorkspaceId ?? obj?.callerWorkspaceId
  const targetWorkspaceId = caller.targetWorkspaceId ?? obj?.targetWorkspaceId
  const granted = raw === false ? false : raw === true ? true : obj?.granted
  const explicitlyGranted = raw === true || obj?.granted === true
  return { callerWorkspaceId, targetWorkspaceId, granted, explicitlyGranted }
}

function resolveMethodName(methodOrMeta: string | RpcMeta | null | undefined): {
  methodName?: string
  meta?: RpcMeta
  failure?: RpcDecisionReason
} {
  if (typeof methodOrMeta === 'string') {
    if (methodOrMeta.length === 0 || !hasOwn(RPC_META, methodOrMeta)) {
      return { failure: 'rpc_not_declared' }
    }
    const meta = RPC_META[methodOrMeta]
    if (!isRpcMeta(meta)) return { failure: 'invalid_rpc_meta' }
    return { methodName: methodOrMeta, meta }
  }
  if (methodOrMeta === null || typeof methodOrMeta !== 'object') {
    return { failure: 'rpc_not_declared' }
  }
  if (!isRpcMeta(methodOrMeta)) return { failure: 'invalid_rpc_meta' }
  return { methodName: RPC_METHOD_BY_META.get(methodOrMeta), meta: methodOrMeta }
}

/**
 * Decide one of four audience outcomes for a call:
 *
 * - `scoped`: owner + scope checks passed (full workspace/cat-scoped result);
 * - `filtered`: non-owner member on a shared, workspace, read-only method
 *   (result must be clipped to the member-visible subset; writes are refused);
 * - `own`: sharedAgentOnly targeting the caller's own resource;
 * - `refused`: missing declaration/missing acts_for/privilege escalation/cross
 *   workspace/cross cat/cross session/untrusted remote/etc. No side effects.
 */
export function decideRpcAccess(
  methodOrMeta: string | RpcMeta | null | undefined,
  caller: RpcCaller = {}
): RpcAccessDecision {
  const resolved = resolveMethodName(methodOrMeta)
  if (resolved.failure || !resolved.meta) {
    return refuse(resolved.failure ?? 'rpc_not_declared')
  }
  const { meta, methodName } = resolved

  const gateway = (caller.gateway ?? 'ipc') as RpcGateway | string
  if (!(RPC_GATEWAYS as readonly string[]).includes(gateway)) {
    return refuse('invalid_gateway')
  }

  if (gateway === 'sidecar-loopback') {
    if (!methodName || !SIDECAR_LOOPBACK_RPC_METHODS.has(methodName)) {
      return refuse('gateway_not_allowed')
    }
  }

  if (gateway === 'remote-ws') {
    if (caller.deviceTrusted !== true) return refuse('device_untrusted')
    if (meta.audience === RPC_AUDIENCE.accountWide || meta.permission === 'accounts-admin') {
      return refuse('remote_account_wide')
    }
    if (methodName === 'mcp.catsCall') return refuse('remote_cats_call')
  }

  const { actsFor, missing: actsForMissing } = parseActsFor(caller.actsFor)
  const isOwner = !actsForMissing && actsFor === 'owner'
  const isAnyone = !actsForMissing && actsFor === 'anyone'

  const ws = workspaceIds(caller)
  const grantObj =
    caller.workspaceGrant !== null && typeof caller.workspaceGrant === 'object'
      ? caller.workspaceGrant
      : undefined
  const callerWsCandidates = [caller.callerWorkspaceId, grantObj?.callerWorkspaceId].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  )
  const targetWsCandidates = [caller.targetWorkspaceId, grantObj?.targetWorkspaceId].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  )
  if (
    callerWsCandidates.some((callerWorkspaceId) =>
      targetWsCandidates.some((targetWorkspaceId) => callerWorkspaceId !== targetWorkspaceId)
    )
  ) {
    return refuse('workspace_mismatch')
  }
  if (ws.granted === false) return refuse('workspace_not_granted')
  if (
    caller.callerCatId &&
    caller.targetCatId &&
    caller.callerCatId !== caller.targetCatId
  ) {
    return refuse('cat_mismatch')
  }
  if (
    caller.callerSessionId &&
    caller.targetSessionId &&
    caller.callerSessionId !== caller.targetSessionId
  ) {
    return refuse('session_mismatch')
  }

  if (gateway === 'remote-ws' && meta.permission === 'workspace' && !ws.explicitlyGranted) {
    return refuse('workspace_not_granted')
  }

  // Owner-only partitions: account credential administration and host enumeration.
  if (meta.audience === RPC_AUDIENCE.accountWide || meta.permission === 'accounts-admin') {
    if (!isOwner) {
      return refuse(actsForMissing ? 'acts_for_missing' : 'accounts_admin_owner_only')
    }
    return allow('scoped')
  }
  if (meta.audience === RPC_AUDIENCE.hostList) {
    if (!isOwner) return refuse(actsForMissing ? 'acts_for_missing' : 'owner_only')
    return allow('scoped')
  }

  if (isOwner) return allow('scoped')

  // `anyone` is confined to sharedAgentOnly bot-owned RPCs.
  if (isAnyone && meta.audience !== RPC_AUDIENCE.sharedAgentOnly) {
    return refuse('anyone_shared_agent_only')
  }

  const ownResource = caller.ownsTargetResource === true
  const sharedReadable =
    meta.share === 'shared' && meta.permission === 'workspace' && meta.access === 'read'

  if (meta.audience === RPC_AUDIENCE.sharedAgentOnly) {
    if (ownResource) return allow('own')

    if (sharedReadable) {
      const memberId = actsFor.startsWith('member:') ? actsFor.slice('member:'.length) : undefined
      return allow('filtered', 'ok', {
        kind: 'member-visible-subset',
        allowWrite: false,
        stripOwnerPrivate: true,
        ...(memberId ? { memberId } : {}),
        ...(caller.callerCatId ? { catId: caller.callerCatId } : {}),
        ...(caller.callerSessionId ? { sessionId: caller.callerSessionId } : {}),
      })
    }

    if (meta.access === 'write' && meta.share === 'shared') {
      return refuse('write_not_allowed_for_filtered')
    }
    if (actsForMissing) return refuse('acts_for_missing')
    return refuse(meta.share === 'not-shared' ? 'not_own_resource' : 'not_shared')
  }

  // viewOwnerWindow.* for non-owners: read-only filtered projection only.
  // Missing acts_for is fail-closed outside sharedAgentOnly (T2).
  if (actsForMissing) return refuse('acts_for_missing')
  if (sharedReadable) {
    const memberId = actsFor.startsWith('member:') ? actsFor.slice('member:'.length) : undefined
    return allow('filtered', 'ok', {
      kind: 'member-visible-subset',
      allowWrite: false,
      stripOwnerPrivate: true,
      ...(memberId ? { memberId } : {}),
      ...(caller.callerCatId ? { catId: caller.callerCatId } : {}),
      ...(caller.callerSessionId ? { sessionId: caller.callerSessionId } : {}),
    })
  }
  if (meta.access === 'write' && meta.share === 'shared') {
    return refuse('write_not_allowed_for_filtered')
  }
  if (actsForMissing) return refuse('acts_for_missing')
  return refuse(meta.share === 'not-shared' ? 'not_shared' : 'owner_only')
}

// Fail fast in development if a future edit leaves the declaration table malformed.
assertRpcMetaTableComplete(RPC_META)