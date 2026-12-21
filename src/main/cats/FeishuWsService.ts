import {
  Domain,
  EventDispatcher,
  LoggerLevel,
  WSClient,
  type WSConnectionState,
} from '@larksuiteoapi/node-sdk'

/**
 * Batch REL-2: pure-main-process Feishu/Lark WebSocket long-connection service.
 *
 * Uses the official `@larksuiteoapi/node-sdk` `WSClient` (no hand-written
 * pbbp2 protocol). The SDK is only imported from `src/main/**`; never import
 * this module from renderer/shared code.
 *
 * Safety properties:
 * - `appId` must match `^cli_[0-9a-fA-F]{16}$`;
 * - region maps `feishu` -> `Domain.Feishu`, `lark` -> `Domain.Lark`;
 * - no real credentials means no WSClient construction / network activity;
 * - inbound messages are owner/allow_members whitelisted (fail-closed);
 * - message_id dedupe keeps a 7-day TTL and evicts at 50,000 entries by
 *   insertion order;
 * - card action callbacks respond within a 2.5s budget and only authorized
 *   operators may trigger `stop`.
 */

export const FEISHU_APP_ID_RE = /^cli_[0-9a-fA-F]{16}$/
export const MAX_FEISHU_ALLOW_MEMBERS = 200
export const DEFAULT_SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_MAX_SEEN_MESSAGES = 50_000
export const DEFAULT_CARD_ACTION_BUDGET_MS = 2_500

export interface FeishuAllowMember {
  kind: 'person' | 'group'
  id: string
  name?: string
}

export interface FeishuWsAppConfig {
  connectorId: string
  catId: string
  appId: string
  appSecret: string
  region?: 'feishu' | 'lark' | string
  ownerOpenId?: string
  allowMembers?: FeishuAllowMember[]
  allowAllSenders?: boolean
}

export type FeishuWsConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'stopped'

export interface FeishuWsStatus {
  connectorId: string
  catId: string
  appId: string
  state: FeishuWsConnectionState
  startedAt?: string
  updatedAt?: string
  lastError?: string
}

export interface FeishuWsClientParams {
  appId: string
  appSecret: string
  domain: Domain
  autoReconnect: boolean
  loggerLevel?: LoggerLevel
  onReady?: () => void
  onError?: (err: Error) => void
  onReconnecting?: () => void
  onReconnected?: () => void
}

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: unknown }): Promise<void> | void
  close?(params?: { force?: boolean }): void
  getConnectionStatus?(): { state: WSConnectionState | string } | undefined
}

export type FeishuWsClientFactory = (params: FeishuWsClientParams) => FeishuWsClientLike
export type FeishuEventDispatcherFactory = (handlers: Record<string, (data: any) => unknown>) => unknown

export interface FeishuInboundMessageEvent {
  connectorId: string
  catId: string
  appId: string
  eventId: string
  messageId: string
  senderOpenId: string
  chatId: string
  chatType: string
  text: string
  rawContent: string
  mentions: Array<{ key?: string; name?: string; openId?: string }>
  receivedAt: string
}

export interface FeishuStopActionEvent {
  connectorId: string
  catId: string
  appId: string
  operatorOpenId: string
  openMessageId: string
  externalId: string
  turnId?: string
}

export interface FeishuWsServiceOptions {
  wsClientFactory?: FeishuWsClientFactory
  dispatcherFactory?: FeishuEventDispatcherFactory
  onMessageWake?: (event: FeishuInboundMessageEvent) => boolean | void | Promise<boolean | void>
  onStopRequested?: (event: FeishuStopActionEvent) => boolean | void | Promise<boolean | void>
  now?: () => number
  seenTtlMs?: number
  maxSeenMessages?: number
  cardActionBudgetMs?: number
  logger?: Pick<Console, 'warn' | 'info' | 'error'>
}

interface ActiveApp {
  config: FeishuWsAppConfig
  fingerprint: string
  client: FeishuWsClientLike
  status: FeishuWsStatus
}

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

function truncateCodePoints(value: string, limit: number): string {
  return Array.from(value).slice(0, limit).join('')
}

export function normalizeFeishuRegion(region: unknown): 'feishu' | 'lark' | null {
  if (region === undefined || region === null) return 'feishu'
  if (typeof region !== 'string') return null
  const text = region.trim().toLowerCase()
  if (!text || text === 'feishu') return 'feishu'
  if (text === 'lark') return 'lark'
  return null
}

export function resolveFeishuDomain(region: unknown): Domain | null {
  const normalized = normalizeFeishuRegion(region)
  if (normalized === 'feishu') return Domain.Feishu
  if (normalized === 'lark') return Domain.Lark
  return null
}

export function isValidFeishuAppId(appId: unknown): boolean {
  return typeof appId === 'string' && FEISHU_APP_ID_RE.test(appId.trim())
}

export interface FeishuAllowMembersCanonicalization {
  ok: boolean
  members: FeishuAllowMember[] | null
  repaired: boolean
  error?: 'invalid_allow_members' | 'too_many_allow_members'
}

/**
 * F06 canonical allow_members rule shared (via fixtures) with
 * sidecar/cats_host.py::_canonicalize_allow_members.
 *
 * - kind is trimmed + lowercased and must be person|group;
 * - id is trimmed, non-empty and <= 500 chars;
 * - name is optional, trimmed, <= 200 chars (invalid/oversized names are omitted);
 * - duplicate (kind, id) entries keep the first occurrence;
 * - at most 200 unique valid entries are allowed.
 *
 * Strict mode rejects the whole list on any bad entry (connector save/update).
 * Repair mode skips bad entries for legacy already-saved rows; un-cleanable
 * lists (non-array or > 200 valid entries) still fail closed as a whole.
 */
export function canonicalizeFeishuAllowMembers(
  raw: unknown,
  options: { repairInvalid?: boolean } = {}
): FeishuAllowMembersCanonicalization {
  const repair = options.repairInvalid === true
  if (raw === undefined || raw === null) return { ok: true, members: [], repaired: false }
  if (!Array.isArray(raw)) {
    return { ok: false, members: null, repaired: false, error: 'invalid_allow_members' }
  }
  const out: FeishuAllowMember[] = []
  const seen = new Set<string>()
  let repaired = false
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      if (repair) {
        repaired = true
        continue
      }
      return { ok: false, members: null, repaired, error: 'invalid_allow_members' }
    }
    const record = item as Record<string, unknown>
    const rawKind = record.kind
    const kind = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : ''
    const rawId = record.id
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if ((kind !== 'person' && kind !== 'group') || !id || codePointLength(id) > 500) {
      if (repair) {
        repaired = true
        continue
      }
      return { ok: false, members: null, repaired, error: 'invalid_allow_members' }
    }
    if (rawKind !== kind || rawId !== id) repaired = true
    const key = `${kind}\u0000${id}`
    if (seen.has(key)) {
      repaired = true
      continue
    }
    seen.add(key)
    const rawName = record.name
    let name = ''
    if (typeof rawName === 'string') {
      const trimmedName = rawName.trim()
      if (trimmedName && codePointLength(trimmedName) <= 200) name = trimmedName
      if (name !== rawName) repaired = true
    } else if (rawName !== undefined && rawName !== null) {
      repaired = true
    }
    out.push(name ? { kind, id, name } : { kind, id })
  }
  if (out.length > MAX_FEISHU_ALLOW_MEMBERS) {
    return { ok: false, members: null, repaired, error: 'too_many_allow_members' }
  }
  return { ok: true, members: out, repaired }
}

export interface FeishuNormalizedMention {
  key: string
  name: string
  openId: string
}

function mentionText(value: unknown, limit: number): string {
  return typeof value === 'string' ? truncateCodePoints(value.trim(), limit) : ''
}

/**
 * F06 mention canonicalizer (same bounds/order as Python
 * _feishu_normalize_mentions; last 50 raw entries are ignored, empty entries dropped).
 */
export function normalizeFeishuMentions(raw: unknown): FeishuNormalizedMention[] {
  if (!Array.isArray(raw)) return []
  const out: FeishuNormalizedMention[] = []
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const ident =
      record.id && typeof record.id === 'object' && !Array.isArray(record.id)
        ? (record.id as Record<string, unknown>)
        : {}
    const openId =
      mentionText(ident.open_id, 200) ||
      mentionText(record.openId, 200) ||
      mentionText(record.open_id, 200)
    const key = mentionText(record.key, 100)
    const name = mentionText(record.name, 200)
    if (openId || key || name) out.push({ key, name, openId })
  }
  return out
}

/**
 * CATS-002 compatible whitelist. Empty owner + empty allow_members fails CLOSED
 * unless the connector explicitly opts in with allowAllSenders=true.
 * Runtime uses repair mode for legacy rows; malformed un-cleanable lists fail closed.
 */
export function isFeishuSenderAllowed(
  config: Pick<FeishuWsAppConfig, 'ownerOpenId' | 'allowMembers' | 'allowAllSenders'> & {
    allow_members?: unknown
    owner_open_id?: unknown
    allow_all_senders?: unknown
  },
  senderOpenId: string,
  chatId: string
): boolean {
  if (config.allowAllSenders === true || config.allow_all_senders === true) return true
  const owner = trimString(config.ownerOpenId) || trimString(config.owner_open_id)
  const rawMembers = config.allowMembers !== undefined ? config.allowMembers : config.allow_members
  const canonical = canonicalizeFeishuAllowMembers(rawMembers, { repairInvalid: true })
  if (!canonical.ok || canonical.members === null) return false
  const members = canonical.members
  if (!owner && members.length === 0) return false
  const sender = trimString(senderOpenId)
  const chat = trimString(chatId)
  if (owner && sender && sender === owner) return true
  for (const member of members) {
    if (member.kind === 'person' && sender && member.id === sender) return true
    if (member.kind === 'group' && chat && member.id === chat) return true
  }
  return false
}

function defaultWsClientFactory(params: FeishuWsClientParams): FeishuWsClientLike {
  return new WSClient({
    appId: params.appId,
    appSecret: params.appSecret,
    domain: params.domain,
    autoReconnect: params.autoReconnect,
    loggerLevel: params.loggerLevel ?? LoggerLevel.error,
    onReady: params.onReady,
    onError: params.onError,
    onReconnecting: params.onReconnecting,
    onReconnected: params.onReconnected,
  })
}

function defaultDispatcherFactory(handlers: Record<string, (data: any) => unknown>): unknown {
  const dispatcher = new EventDispatcher({})
  // `card.action.trigger` is a callback key supported at runtime but omitted
  // from EventDispatcher's event-only TS handler map.
  dispatcher.register(handlers as any)
  return dispatcher
}

function extractMessageText(message: Record<string, any>): string {
  const rawContent = typeof message?.content === 'string' ? message.content : ''
  if (!rawContent) return ''
  try {
    const parsed = JSON.parse(rawContent)
    if (parsed && typeof parsed.text === 'string') return parsed.text
    if (parsed && typeof parsed.content === 'string') return parsed.content
  } catch {
    // Fall back to raw content below.
  }
  return rawContent
}

function extractCardValue(data: any): Record<string, any> {
  const candidates = [
    data?.action?.value,
    data?.event?.action?.value,
    data?.value,
  ]
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate as Record<string, any>
    }
  }
  return {}
}

export class FeishuWsService {
  private readonly wsClientFactory: FeishuWsClientFactory
  private readonly dispatcherFactory: FeishuEventDispatcherFactory
  private readonly onMessageWake?: FeishuWsServiceOptions['onMessageWake']
  private readonly onStopRequested?: FeishuWsServiceOptions['onStopRequested']
  private readonly now: () => number
  private readonly seenTtlMs: number
  private readonly maxSeenMessages: number
  private readonly cardActionBudgetMs: number
  private readonly logger: Pick<Console, 'warn' | 'info' | 'error'>

  private readonly apps = new Map<string, ActiveApp>()
  private readonly statuses = new Map<string, FeishuWsStatus>()
  /** insertion-ordered Map<messageKey, seenAtMs> */
  private readonly seenMessages = new Map<string, number>()
  private syncing: Promise<void> | null = null
  private pendingSyncConfigs: readonly FeishuWsAppConfig[] | null = null
  private lifecycleEpoch = 0

  constructor(options: FeishuWsServiceOptions = {}) {
    this.wsClientFactory = options.wsClientFactory ?? defaultWsClientFactory
    this.dispatcherFactory = options.dispatcherFactory ?? defaultDispatcherFactory
    this.onMessageWake = options.onMessageWake
    this.onStopRequested = options.onStopRequested
    this.now = options.now ?? (() => Date.now())
    this.seenTtlMs =
      typeof options.seenTtlMs === 'number' && Number.isFinite(options.seenTtlMs) && options.seenTtlMs > 0
        ? options.seenTtlMs
        : DEFAULT_SEEN_TTL_MS
    this.maxSeenMessages =
      typeof options.maxSeenMessages === 'number' &&
      Number.isFinite(options.maxSeenMessages) &&
      options.maxSeenMessages > 0
        ? Math.floor(options.maxSeenMessages)
        : DEFAULT_MAX_SEEN_MESSAGES
    this.cardActionBudgetMs =
      typeof options.cardActionBudgetMs === 'number' &&
      Number.isFinite(options.cardActionBudgetMs) &&
      options.cardActionBudgetMs > 0
        ? Math.floor(options.cardActionBudgetMs)
        : DEFAULT_CARD_ACTION_BUDGET_MS
    this.logger = options.logger ?? console
  }

  async startApp(rawConfig: FeishuWsAppConfig): Promise<FeishuWsStatus> {
    const startEpoch = this.lifecycleEpoch
    const connectorId = trimString(rawConfig?.connectorId)
    const catId = trimString(rawConfig?.catId)
    const appId = trimString(rawConfig?.appId)
    const appSecret = trimString(rawConfig?.appSecret)
    const timestamp = new Date(this.now()).toISOString()

    const fail = (code: string): FeishuWsStatus => {
      const status: FeishuWsStatus = {
        connectorId,
        catId,
        appId,
        state: 'failed',
        updatedAt: timestamp,
        lastError: code,
      }
      if (connectorId) this.statuses.set(connectorId, status)
      return { ...status }
    }

    if (!connectorId || !catId) return fail('invalid_connector_identity')
    if (!isValidFeishuAppId(appId)) return fail('invalid_app_id')
    if (!appSecret) return fail('missing_app_secret')
    const domain = resolveFeishuDomain(rawConfig?.region)
    if (domain === null) return fail('invalid_region')
    const allowAllSenders = rawConfig?.allowAllSenders === true
    const canonicalMembers = canonicalizeFeishuAllowMembers(rawConfig?.allowMembers, {
      repairInvalid: true,
    })
    if (!canonicalMembers.ok && !allowAllSenders) {
      return fail(canonicalMembers.error || 'invalid_allow_members')
    }
    if (!canonicalMembers.ok) {
      this.logger.warn(
        `[feishu-ws] connector ${connectorId} has invalid allow_members but allow_all_senders=true; ignoring malformed entries`
      )
    } else if (canonicalMembers.repaired) {
      this.logger.warn(
        `[feishu-ws] connector ${connectorId} historical allow_members were canonicalized in memory`
      )
    }

    if (this.apps.has(connectorId) || this.statuses.has(connectorId)) {
      this.stopApp(connectorId)
    }

    const config: FeishuWsAppConfig = {
      connectorId,
      catId,
      appId,
      appSecret,
      region: normalizeFeishuRegion(rawConfig?.region) ?? 'feishu',
      ownerOpenId: trimString(rawConfig?.ownerOpenId),
      allowMembers: canonicalMembers.ok && canonicalMembers.members ? canonicalMembers.members : [],
      allowAllSenders,
    }

    const status: FeishuWsStatus = {
      connectorId,
      catId,
      appId,
      state: 'connecting',
      startedAt: timestamp,
      updatedAt: timestamp,
    }
    this.statuses.set(connectorId, status)

    const updateState = (state: FeishuWsConnectionState, error?: string): void => {
      const current = this.statuses.get(connectorId)
      if (!current) return
      current.state = state
      current.updatedAt = new Date(this.now()).toISOString()
      if (error) current.lastError = error
      else if (state === 'connected') delete current.lastError
    }

    let client: FeishuWsClientLike
    try {
      client = this.wsClientFactory({
        appId: config.appId,
        appSecret: config.appSecret,
        domain,
        autoReconnect: true,
        loggerLevel: LoggerLevel.error,
        onReady: () => updateState('connected'),
        onError: err => updateState('failed', err?.message || 'ws_error'),
        onReconnecting: () => updateState('reconnecting'),
        onReconnected: () => updateState('connected'),
      })
    } catch (error) {
      status.state = 'failed'
      status.lastError = error instanceof Error ? error.message : String(error)
      status.updatedAt = new Date(this.now()).toISOString()
      return { ...status }
    }

    const entry: ActiveApp = {
      config,
      fingerprint: this.fingerprint(config),
      client,
      status,
    }

    const dispatcher = this.dispatcherFactory({
      'im.message.receive_v1': (data: any) => this.handleIncomingMessage(entry, data),
      'card.action.trigger': (data: any) => this.handleCardAction(entry, data),
    })

    try {
      await client.start({ eventDispatcher: dispatcher })
      if (startEpoch !== this.lifecycleEpoch) {
        // stopAll() raced with the async WS handshake: close the late client
        // instead of letting it resurrect after shutdown.
        try {
          client.close?.({ force: true })
        } catch {
          // ignore close failures
        }
        return { ...status, state: 'stopped' }
      }
      const clientState = client.getConnectionStatus?.()?.state
      if (clientState === 'connected') updateState('connected')
    } catch (error) {
      status.state = 'failed'
      status.lastError = error instanceof Error ? error.message : String(error)
      status.updatedAt = new Date(this.now()).toISOString()
      try {
        client.close?.({ force: true })
      } catch {
        // ignore close failures
      }
      this.statuses.set(connectorId, { ...status })
      return { ...status }
    }

    this.apps.set(connectorId, { ...entry, status })
    return { ...status }
  }

  stopApp(connectorId: string): boolean {
    const id = trimString(connectorId)
    if (!id) return false
    const active = this.apps.get(id)
    this.apps.delete(id)
    this.statuses.delete(id)
    if (!active) return false
    try {
      active.client.close?.({ force: true })
    } catch (error) {
      this.logger.warn('[feishu-ws] close failed:', error)
    }
    return true
  }

  stopAll(): void {
    this.lifecycleEpoch += 1
    this.pendingSyncConfigs = null
    const ids = Array.from(new Set([...this.apps.keys(), ...this.statuses.keys()]))
    for (const id of ids) {
      this.stopApp(id)
    }
    this.apps.clear()
    this.statuses.clear()
  }

  getStatuses(): FeishuWsStatus[] {
    const out: FeishuWsStatus[] = []
    for (const [connectorId, status] of this.statuses.entries()) {
      const active = this.apps.get(connectorId)
      if (active?.client.getConnectionStatus) {
        try {
          const raw = active.client.getConnectionStatus()?.state
          const mapped = this.mapClientState(raw)
          if (mapped) {
            status.state = mapped
            status.updatedAt = new Date(this.now()).toISOString()
          }
        } catch {
          // keep last known state
        }
      }
      out.push({ ...status })
    }
    return out
  }

  /**
   * Reconcile active clients with the sidecar's enabled connector configs.
   * Unchanged connectors are left untouched; removed/changed ones are closed
   * and replaced. No config means no client/network activity.
   *
   * Latest-wins: if a new config arrives while a sync is in flight, remember
   * it and automatically run another reconciliation pass after the current
   * pass finishes, until no newer config is pending.
   */
  syncApps(configs: readonly FeishuWsAppConfig[]): Promise<void> {
    this.pendingSyncConfigs = Array.isArray(configs) ? [...configs] : []
    if (this.syncing) return this.syncing
    this.syncing = this.runSyncLoop().finally(() => {
      this.syncing = null
      // If a call raced with the finally cleanup, schedule one more loop.
      if (this.pendingSyncConfigs !== null) {
        void this.syncApps(this.pendingSyncConfigs)
      }
    })
    return this.syncing
  }

  private async runSyncLoop(): Promise<void> {
    while (this.pendingSyncConfigs !== null) {
      const configs = this.pendingSyncConfigs
      this.pendingSyncConfigs = null
      await this.applySyncConfigs(configs, this.lifecycleEpoch)
    }
  }

  private async applySyncConfigs(
    configs: readonly FeishuWsAppConfig[],
    epoch: number
  ): Promise<void> {
    const next = new Map<string, FeishuWsAppConfig>()
    for (const cfg of configs ?? []) {
      const id = trimString(cfg?.connectorId)
      if (id) next.set(id, cfg)
    }
    for (const [id, active] of Array.from(this.apps.entries())) {
      if (epoch !== this.lifecycleEpoch) return
      const incoming = next.get(id)
      if (!incoming || this.fingerprint(incoming) !== active.fingerprint) {
        this.stopApp(id)
      }
    }
    for (const [id, cfg] of next.entries()) {
      if (epoch !== this.lifecycleEpoch) return
      if (this.apps.has(id)) continue
      const status = await this.startApp(cfg)
      if (status.state === 'failed') {
        this.logger.warn(
          `[feishu-ws] connector ${id} not started: ${status.lastError || 'unknown_error'}`
        )
      }
      if (epoch !== this.lifecycleEpoch) return
    }
  }

  /** Test/observability helper: current dedupe cache size. */
  getSeenMessageCount(): number {
    this.pruneSeenMessages()
    return this.seenMessages.size
  }

  private fingerprint(config: FeishuWsAppConfig): string {
    return [
      config.catId,
      config.appId,
      config.appSecret,
      config.region ?? 'feishu',
      config.ownerOpenId ?? '',
      JSON.stringify(config.allowMembers ?? []),
      config.allowAllSenders === true ? '1' : '0',
    ].join('|')
  }

  private mapClientState(raw: unknown): FeishuWsConnectionState | null {
    if (raw === 'connected') return 'connected'
    if (raw === 'connecting') return 'connecting'
    if (raw === 'reconnecting') return 'reconnecting'
    if (raw === 'failed') return 'failed'
    if (raw === 'idle') return 'idle'
    return null
  }

  private pruneSeenMessages(): void {
    const currentNow = this.now()
    for (const [key, seenAt] of this.seenMessages.entries()) {
      if (currentNow - seenAt > this.seenTtlMs) {
        this.seenMessages.delete(key)
      } else {
        // Insertion order is time order; stop at the first non-expired entry.
        break
      }
    }
  }

  private markMessageSeen(connectorId: string, messageId: string): boolean {
    this.pruneSeenMessages()
    const key = `${connectorId}:${messageId}`
    if (this.seenMessages.has(key)) return false
    while (this.seenMessages.size >= this.maxSeenMessages) {
      const oldest = this.seenMessages.keys().next().value
      if (oldest === undefined) break
      this.seenMessages.delete(oldest)
    }
    this.seenMessages.set(key, this.now())
    return true
  }

  private rollbackSeenMessage(connectorId: string, messageId: string): void {
    this.seenMessages.delete(`${connectorId}:${messageId}`)
  }

  private async handleIncomingMessage(entry: ActiveApp, data: any): Promise<void> {
    let deliveryFailed = false
    let deliveryError: unknown
    try {
      const message = data?.message && typeof data.message === 'object' ? data.message : {}
      const messageId = trimString(message.message_id)
      if (!messageId) return

      const sender = data?.sender && typeof data.sender === 'object' ? data.sender : {}
      const senderType = trimString(sender.sender_type)
      // Ignore bot/app-originated events to avoid relay loops.
      if (senderType === 'app' || senderType === 'bot') return

      const senderIdObj =
        sender.sender_id && typeof sender.sender_id === 'object' ? sender.sender_id : {}
      const senderOpenId = trimString(
        senderIdObj.open_id || senderIdObj.user_id || data?.open_id || data?.sender_open_id
      )
      const chatId = trimString(message.chat_id || data?.chat_id)
      const chatType = trimString(message.chat_type || data?.chat_type) || 'group'

      if (!isFeishuSenderAllowed(entry.config, senderOpenId, chatId)) {
        this.logger.info(
          `[feishu-ws] ignored message ${messageId} from non-whitelisted sender=${senderOpenId || 'unknown'}`
        )
        return
      }
      if (!this.markMessageSeen(entry.config.connectorId, messageId)) {
        return
      }

      const rawContent = typeof message.content === 'string' ? message.content : ''
      const mentions = normalizeFeishuMentions(message.mentions)
      const eventId = trimString(data?.event_id || data?.uuid) || messageId
      const event: FeishuInboundMessageEvent = {
        connectorId: entry.config.connectorId,
        catId: entry.config.catId,
        appId: entry.config.appId,
        eventId,
        messageId,
        senderOpenId,
        chatId,
        chatType,
        text: extractMessageText(message),
        rawContent,
        mentions,
        receivedAt: new Date(this.now()).toISOString(),
      }
      // Two-phase dedupe: if delivery throws or explicitly returns false,
      // roll back seen and reject the handler. The official SDK WS client acks
      // with code=500 when the handler rejects, which makes Feishu redeliver
      // instead of permanently swallowing the message with a 200 ack.
      try {
        const delivered = await this.onMessageWake?.(event)
        if (delivered === false) {
          this.rollbackSeenMessage(entry.config.connectorId, messageId)
          const status = this.statuses.get(entry.config.connectorId)
          if (status) {
            status.lastError = 'message_delivery_failed'
            status.updatedAt = new Date(this.now()).toISOString()
          }
          this.logger.warn(`[feishu-ws] message ${messageId} delivery returned false; seen rolled back`)
          deliveryFailed = true
          deliveryError = new Error('message_delivery_failed')
        }
      } catch (error) {
        this.rollbackSeenMessage(entry.config.connectorId, messageId)
        this.logger.warn('[feishu-ws] message delivery failed; seen rolled back:', error)
        const status = this.statuses.get(entry.config.connectorId)
        if (status) {
          status.lastError = error instanceof Error ? error.message : String(error)
          status.updatedAt = new Date(this.now()).toISOString()
        }
        deliveryFailed = true
        deliveryError = error
      }
    } catch (error) {
      this.logger.warn('[feishu-ws] message handler failed:', error)
      const status = this.statuses.get(entry.config.connectorId)
      if (status) {
        status.lastError = error instanceof Error ? error.message : String(error)
        status.updatedAt = new Date(this.now()).toISOString()
      }
    }
    if (deliveryFailed) {
      throw deliveryError
    }
  }

  private async handleCardAction(entry: ActiveApp, data: any): Promise<Record<string, unknown>> {
    try {
      const value = extractCardValue(data)
      const operatorObj = data?.operator && typeof data.operator === 'object' ? data.operator : {}
      const operatorOpenId = trimString(
        operatorObj.open_id || data?.open_id || value.operator_open_id
      )
      const contextObj = data?.context && typeof data.context === 'object' ? data.context : {}
      const chatId = trimString(
        contextObj.open_chat_id || data?.open_chat_id || data?.chat_id || value.chat_id
      )
      const openMessageId = trimString(
        data?.open_message_id || contextObj.open_message_id || value.open_message_id
      )
      const externalId = trimString(value.externalId || value.external_id)

      // Orca guards against cross-bot forged buttons by requiring
      // `externalId = <appId>:<non-empty containerId>` to belong to this app.
      // Empty / bare appId / cross-app externalId are all rejected.
      const externalPrefix = `${entry.config.appId}:`
      const externalContainer = externalId.startsWith(externalPrefix)
        ? externalId.slice(externalPrefix.length)
        : ''
      if (!externalContainer) {
        return { toast: { type: 'error', content: 'Not authorized' } }
      }

      if (!isFeishuSenderAllowed(entry.config, operatorOpenId, chatId)) {
        return { toast: { type: 'error', content: 'Not authorized' } }
      }

      const action = trimString(value.action || value.type).toLowerCase()
      if (action !== 'stop') {
        return { toast: { type: 'info', content: 'OK' } }
      }

      const rawTurnId = value.turnId ?? value.turn_id
      const turnId =
        typeof rawTurnId === 'number'
          ? String(rawTurnId)
          : typeof rawTurnId === 'string' && rawTurnId.trim()
            ? rawTurnId.trim()
            : undefined
      const stopEvent: FeishuStopActionEvent = {
        connectorId: entry.config.connectorId,
        catId: entry.config.catId,
        appId: entry.config.appId,
        operatorOpenId,
        openMessageId,
        externalId,
        turnId,
      }

      let handled = false
      if (this.onStopRequested) {
        let timer: ReturnType<typeof setTimeout> | null = null
        const timeout = new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), this.cardActionBudgetMs)
        })
        try {
          const result = await Promise.race([
            Promise.resolve(this.onStopRequested(stopEvent)),
            timeout,
          ])
          // Only an explicit `true` means the callback actually cancelled an
          // active run. false / undefined / timeout all report honestly that
          // no active turn was stopped.
          handled = result === true
        } catch (error) {
          this.logger.warn('[feishu-ws] stop callback failed:', error)
          handled = false
        } finally {
          if (timer !== null) clearTimeout(timer)
        }
      }

      return {
        toast: {
          type: 'info',
          content: handled ? 'Stopping…' : 'No active turn to stop.',
        },
      }
    } catch (error) {
      this.logger.warn('[feishu-ws] card action failed:', error)
      return { toast: { type: 'error', content: 'Action failed' } }
    }
  }
}