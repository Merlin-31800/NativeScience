import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { Domain } from '@larksuiteoapi/node-sdk'
import {
  FeishuWsService,
  canonicalizeFeishuAllowMembers,
  isFeishuSenderAllowed,
  isValidFeishuAppId,
  normalizeFeishuMentions,
  normalizeFeishuRegion,
  resolveFeishuDomain,
  type FeishuWsAppConfig,
  type FeishuWsClientLike,
  type FeishuWsClientParams,
  type FeishuInboundMessageEvent,
  type FeishuStopActionEvent,
} from '../../src/main/cats/FeishuWsService'

const VALID_APP_ID = 'cli_0123456789abcdef'
const VALID_APP_SECRET = 'secret-for-tests-only'

class FakeWsClient implements FeishuWsClientLike {
  readonly params: FeishuWsClientParams
  readonly startGate?: Promise<void>
  started = false
  closed = false
  closeCalls = 0
  handlers = new Map<string, (data: any) => unknown>()
  connectionState = 'connected'

  constructor(params: FeishuWsClientParams, startGate?: Promise<void>) {
    this.params = params
    this.startGate = startGate
  }

  async start(params: { eventDispatcher: unknown }): Promise<void> {
    this.started = true
    const dispatcher = params.eventDispatcher as any
    if (dispatcher?.handles instanceof Map) {
      this.handlers = dispatcher.handles
    }
    if (this.startGate) await this.startGate
    this.params.onReady?.()
  }

  close(): void {
    this.closed = true
    this.closeCalls += 1
  }

  getConnectionStatus(): { state: string } {
    return { state: this.connectionState }
  }

  emit(eventType: string, data: any): any {
    const handler = this.handlers.get(eventType)
    if (!handler) throw new Error(`no handler for ${eventType}`)
    return handler(data)
  }
}

function baseConfig(overrides: Partial<FeishuWsAppConfig> = {}): FeishuWsAppConfig {
  return {
    connectorId: 'conn-1',
    catId: 'cat-1',
    appId: VALID_APP_ID,
    appSecret: VALID_APP_SECRET,
    region: 'feishu',
    ownerOpenId: 'ou_owner',
    allowMembers: [],
    ...overrides,
  }
}

function inboundMessageData(options: {
  messageId?: string
  senderOpenId?: string
  chatId?: string
  text?: string
  senderType?: string
} = {}) {
  return {
    event_id: `evt-${options.messageId ?? 'm1'}`,
    sender: {
      sender_type: options.senderType ?? 'user',
      sender_id: { open_id: options.senderOpenId ?? 'ou_owner' },
    },
    message: {
      message_id: options.messageId ?? 'm1',
      chat_id: options.chatId ?? 'oc_chat',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: options.text ?? 'hello Cat' }),
      mentions: [],
    },
  }
}

function createHarness(options: {
  config?: Partial<FeishuWsAppConfig>
  now?: () => number
  maxSeenMessages?: number
  seenTtlMs?: number
  cardActionBudgetMs?: number
  stopResult?: boolean
  stopDelayMs?: number
} = {}) {
  const created: FakeWsClient[] = []
  const wakes: FeishuInboundMessageEvent[] = []
  const stops: FeishuStopActionEvent[] = []
  const service = new FeishuWsService({
    wsClientFactory: params => {
      const client = new FakeWsClient(params)
      created.push(client)
      return client
    },
    onMessageWake: event => {
      wakes.push(event)
    },
    onStopRequested: async event => {
      stops.push(event)
      if (options.stopDelayMs) {
        await new Promise(resolve => setTimeout(resolve, options.stopDelayMs))
      }
      return options.stopResult ?? true
    },
    now: options.now,
    maxSeenMessages: options.maxSeenMessages,
    seenTtlMs: options.seenTtlMs,
    cardActionBudgetMs: options.cardActionBudgetMs,
    logger: { info: () => {}, warn: () => {}, error: () => {} } as any,
  })
  return { service, created, wakes, stops, config: baseConfig(options.config) }
}

describe('Batch REL-2: FeishuWsService (official SDK WSClient wrapper)', () => {
  let harness: ReturnType<typeof createHarness>

  beforeEach(() => {
    harness = createHarness()
  })

  it('validates appId and never constructs a WSClient for invalid credentials', async () => {
    expect(isValidFeishuAppId(VALID_APP_ID)).toBe(true)
    expect(isValidFeishuAppId('cli_short')).toBe(false)
    expect(isValidFeishuAppId('bad_0123456789abcdef')).toBe(false)

    const { service, created, config } = harness
    const badApp = await service.startApp({ ...config, appId: 'not-a-valid-app-id' })
    expect(badApp.state).toBe('failed')
    expect(badApp.lastError).toBe('invalid_app_id')
    expect(created).toHaveLength(0)

    const missingSecret = await service.startApp({ ...config, appSecret: '' })
    expect(missingSecret.state).toBe('failed')
    expect(missingSecret.lastError).toBe('missing_app_secret')
    expect(created).toHaveLength(0)
  })

  it('maps feishu -> Domain.Feishu and lark -> Domain.Lark and starts the official WSClient shape', async () => {
    expect(resolveFeishuDomain('feishu')).toBe(Domain.Feishu)
    expect(resolveFeishuDomain('lark')).toBe(Domain.Lark)
    expect(resolveFeishuDomain('other')).toBeNull()

    const { service, created, config } = harness
    const feishuStatus = await service.startApp({ ...config, connectorId: 'conn-feishu', region: 'feishu' })
    expect(feishuStatus.state).toBe('connected')
    expect(created[0].params.domain).toBe(Domain.Feishu)
    expect(created[0].params.appId).toBe(VALID_APP_ID)
    expect(created[0].started).toBe(true)

    const larkStatus = await service.startApp({ ...config, connectorId: 'conn-lark', region: 'lark' })
    expect(larkStatus.state).toBe('connected')
    expect(created[1].params.domain).toBe(Domain.Lark)
    expect(service.getStatuses()).toHaveLength(2)
  })

  it('dedupes message_id for 7 days and evicts by insertion order at the configured capacity', async () => {
    let nowMs = 1_700_000_000_000
    const ttlHarness = createHarness({
      now: () => nowMs,
      maxSeenMessages: 3,
      seenTtlMs: 7 * 24 * 60 * 60 * 1000,
    })
    const { service, created, wakes, config } = ttlHarness
    await service.startApp(config)
    const client = created[0]

    await client.emit('im.message.receive_v1', inboundMessageData({ messageId: 'm1' }))
    await client.emit('im.message.receive_v1', inboundMessageData({ messageId: 'm1' }))
    expect(wakes).toHaveLength(1)
    expect(service.getSeenMessageCount()).toBe(1)

    // Still within 7 days: duplicate remains rejected even after cache eviction of another id.
    nowMs += 6 * 24 * 60 * 60 * 1000
    await client.emit('im.message.receive_v1', inboundMessageData({ messageId: 'm1' }))
    expect(wakes).toHaveLength(1)

    // Capacity 3: m1,m2,m3 fill cache; m4 evicts oldest (m1).
    for (const id of ['m2', 'm3', 'm4']) {
      await client.emit('im.message.receive_v1', inboundMessageData({ messageId: id }))
    }
    expect(service.getSeenMessageCount()).toBeLessThanOrEqual(3)
    await client.emit('im.message.receive_v1', inboundMessageData({ messageId: 'm1' }))
    // m1 was evicted, so it is accepted again (4th distinct accepted event).
    expect(wakes).toHaveLength(5)

    // After the 7-day TTL, a previously seen id is accepted again.
    nowMs += 8 * 24 * 60 * 60 * 1000
    const beforeTtlExpiry = wakes.length
    await client.emit('im.message.receive_v1', inboundMessageData({ messageId: 'm1' }))
    expect(wakes).toHaveLength(beforeTtlExpiry + 1)
  })

  it('rejects non-whitelisted senders and fails closed when owner/allow_members are empty', async () => {
    const { service, created, wakes, config } = harness
    await service.startApp(config)
    const client = created[0]

    await client.emit(
      'im.message.receive_v1',
      inboundMessageData({ messageId: 'intruder-1', senderOpenId: 'ou_intruder' })
    )
    expect(wakes).toHaveLength(0)

    await client.emit('im.message.receive_v1', inboundMessageData({ messageId: 'owner-1', senderOpenId: 'ou_owner' }))
    expect(wakes).toHaveLength(1)
    expect(wakes[0].messageId).toBe('owner-1')
    expect(wakes[0].text).toBe('hello Cat')

    // Person/group allow_members entries admit matching senders/chats.
    const memberHarness = createHarness({
      config: { ownerOpenId: '', allowMembers: [{ kind: 'person', id: 'ou_guest' }] },
    })
    await memberHarness.service.startApp(memberHarness.config)
    const memberClient = memberHarness.created[0]
    await memberClient.emit(
      'im.message.receive_v1',
      inboundMessageData({ messageId: 'guest-1', senderOpenId: 'ou_guest' })
    )
    expect(memberHarness.wakes).toHaveLength(1)
    await memberClient.emit(
      'im.message.receive_v1',
      inboundMessageData({ messageId: 'other-1', senderOpenId: 'ou_other' })
    )
    expect(memberHarness.wakes).toHaveLength(1)

    // Empty whitelist fails closed.
    const closedHarness = createHarness({ config: { ownerOpenId: '', allowMembers: [] } })
    await closedHarness.service.startApp(closedHarness.config)
    await closedHarness.created[0].emit(
      'im.message.receive_v1',
      inboundMessageData({ messageId: 'nobody-1', senderOpenId: 'ou_owner' })
    )
    expect(closedHarness.wakes).toHaveLength(0)
  })

  it('accepts or rejects card.action.trigger stop only for authorized operators and strict app-owned externalId', async () => {
    const { service, created, stops, config } = harness
    await service.startApp(config)
    const client = created[0]

    const cardData = (operatorOpenId: string, externalId: unknown, messageId = 'om_1') => ({
      operator: { open_id: operatorOpenId },
      context: { open_chat_id: 'oc_chat', open_message_id: messageId },
      action: {
        value: { action: 'stop', externalId, turnId: '42' },
      },
    })

    const unauthorized = await client.emit('card.action.trigger', cardData('ou_intruder', `${VALID_APP_ID}:container-1`))
    expect(unauthorized?.toast?.type).toBe('error')
    expect(stops).toHaveLength(0)

    // R5: missing / empty / bare appId / empty container / cross-app externalId are all rejected.
    for (const [idx, badExternalId] of [
      undefined,
      '',
      VALID_APP_ID,
      `${VALID_APP_ID}:`,
      'cli_ffffffffffffffff:container-1',
    ].entries()) {
      const rejected = await client.emit(
        'card.action.trigger',
        cardData('ou_owner', badExternalId, `om_bad_${idx}`)
      )
      expect(rejected?.toast?.type, String(badExternalId)).toBe('error')
    }
    expect(stops).toHaveLength(0)

    const authorized = await client.emit('card.action.trigger', cardData('ou_owner', `${VALID_APP_ID}:container-1`, 'om_3'))
    expect(authorized?.toast?.content).toBe('Stopping…')
    expect(stops).toHaveLength(1)
    expect(stops[0].operatorOpenId).toBe('ou_owner')
    expect(stops[0].turnId).toBe('42')
    expect(stops[0].openMessageId).toBe('om_3')
  })

  it('returns No active turn to stop when callback rejects, returns undefined or times out within the budget', async () => {
    const rejectHarness = createHarness({ stopResult: false })
    await rejectHarness.service.startApp(rejectHarness.config)
    const rejectClient = rejectHarness.created[0]
    const noActive = await rejectClient.emit('card.action.trigger', {
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_chat', open_message_id: 'om_x' },
      action: { value: { action: 'stop', externalId: `${VALID_APP_ID}:c1`, turnId: '7' } },
    })
    expect(noActive?.toast?.content).toBe('No active turn to stop.')
    expect(rejectHarness.stops).toHaveLength(1)

    const undefinedHarness = createHarness()
    const undefinedService = new FeishuWsService({
      wsClientFactory: params => {
        const client = new FakeWsClient(params)
        undefinedHarness.created.push(client)
        return client
      },
      onStopRequested: () => undefined,
      logger: { info: () => {}, warn: () => {}, error: () => {} } as any,
    })
    await undefinedService.startApp(undefinedHarness.config)
    const undefinedToast = await undefinedHarness.created[0].emit('card.action.trigger', {
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_chat', open_message_id: 'om_u' },
      action: { value: { action: 'stop', externalId: `${VALID_APP_ID}:c1`, turnId: '9' } },
    })
    expect(undefinedToast?.toast?.content).toBe('No active turn to stop.')

    const slowHarness = createHarness({ stopDelayMs: 500, cardActionBudgetMs: 30 })
    await slowHarness.service.startApp(slowHarness.config)
    const slowClient = slowHarness.created[0]
    const startedAt = Date.now()
    const timeoutToast = await slowClient.emit('card.action.trigger', {
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_chat', open_message_id: 'om_slow' },
      action: { value: { action: 'stop', externalId: `${VALID_APP_ID}:c1`, turnId: '8' } },
    })
    expect(Date.now() - startedAt).toBeLessThan(400)
    expect(timeoutToast?.toast?.content).toBe('No active turn to stop.')
  })

  it('stopAll closes every client and clears statuses; syncApps reconciles add/remove', async () => {
    const { service, created, config } = harness
    await service.startApp({ ...config, connectorId: 'conn-a' })
    await service.startApp({ ...config, connectorId: 'conn-b' })
    expect(service.getStatuses()).toHaveLength(2)
    expect(created.every(client => client.started && !client.closed)).toBe(true)

    service.stopAll()
    expect(created.every(client => client.closed && client.closeCalls === 1)).toBe(true)
    expect(service.getStatuses()).toHaveLength(0)

    // syncApps starts only configured apps and stops removed ones.
    const syncHarness = createHarness()
    await syncHarness.service.syncApps([
      { ...syncHarness.config, connectorId: 'conn-a' },
      { ...syncHarness.config, connectorId: 'conn-b' },
    ])
    expect(syncHarness.service.getStatuses().map(s => s.connectorId).sort()).toEqual([
      'conn-a',
      'conn-b',
    ])
    const firstA = syncHarness.created.find(client => client.params.appId === VALID_APP_ID)
    await syncHarness.service.syncApps([{ ...syncHarness.config, connectorId: 'conn-b' }])
    expect(syncHarness.service.getStatuses().map(s => s.connectorId)).toEqual(['conn-b'])
    // At least the removed connector client was closed.
    expect(syncHarness.created.some(client => client.closed)).toBe(true)
    expect(firstA).toBeTruthy()

    // Fingerprint change (rotated secret) closes the old client and starts a new one.
    const before = syncHarness.created.length
    await syncHarness.service.syncApps([
      { ...syncHarness.config, connectorId: 'conn-b', appSecret: 'rotated-secret' },
    ])
    expect(syncHarness.created).toHaveLength(before + 1)
    expect(syncHarness.created[before].params.appSecret).toBe('rotated-secret')
    expect(syncHarness.created.slice(0, before).every(client => client.closed)).toBe(true)
  })

  it('R1: syncApps reruns with the latest config when called during an in-flight sync (dirty/latest-wins)', async () => {
    const silent = { info: () => {}, warn: () => {}, error: () => {} } as any
    let releaseFirst!: () => void
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const created: FakeWsClient[] = []
    let factoryCalls = 0
    const service = new FeishuWsService({
      wsClientFactory: params => {
        const client = new FakeWsClient(params, factoryCalls++ === 0 ? gate : undefined)
        created.push(client)
        return client
      },
      logger: silent,
    })
    const cfg = baseConfig({ connectorId: 'conn-a' })
    const first = service.syncApps([cfg])
    // Allow the first pass to reach the blocked WS handshake.
    await Promise.resolve()
    await Promise.resolve()
    expect(created).toHaveLength(1)
    expect(created[0].started).toBe(true)

    // Connector is deleted while the first WSClient handshake is still pending.
    const second = service.syncApps([])
    expect(second).toBe(first)
    releaseFirst()
    await Promise.all([first, second])

    // The late first client must be closed by the dirty rerun, with no status left behind.
    expect(created[0].closed).toBe(true)
    expect(service.getStatuses()).toEqual([])

    // Rapid replacement config (same connector id, new secret) also converges to the latest.
    const cfgNew = baseConfig({ connectorId: 'conn-a', appSecret: 'secret-new' })
    await service.syncApps([baseConfig({ connectorId: 'conn-a', appSecret: 'secret-old' })])
    expect(service.getStatuses().map(s => s.connectorId)).toEqual(['conn-a'])
    const beforeReplace = created.length
    await service.syncApps([cfgNew])
    expect(service.getStatuses().map(s => s.connectorId)).toEqual(['conn-a'])
    // Fingerprint changed: old client closed and replaced by the new secret.
    expect(created[beforeReplace].params.appSecret).toBe('secret-new')
    expect(created.slice(0, beforeReplace).every(client => client.closed)).toBe(true)
  })

  it('R2: rejects handler and rolls back seenMessages when onMessageWake returns false or throws, so redelivery succeeds', async () => {
    const silent = { info: () => {}, warn: () => {}, error: () => {} } as any
    const created: FakeWsClient[] = []
    const deliveries: string[] = []
    let attempt = 0
    const service = new FeishuWsService({
      wsClientFactory: params => {
        const client = new FakeWsClient(params)
        created.push(client)
        return client
      },
      onMessageWake: event => {
        deliveries.push(event.messageId)
        attempt += 1
        if (attempt === 1) return false
        if (attempt === 2) throw new Error('sidecar temporarily unavailable')
        return true
      },
      logger: silent,
    })
    await service.startApp(baseConfig())
    const client = created[0]
    const payload = inboundMessageData({ messageId: 'm-retry' })

    // Attempt 1: explicit failure -> handler rejects (SDK acks 500) and seen rolled back.
    await expect(client.emit('im.message.receive_v1', payload)).rejects.toThrow('message_delivery_failed')
    expect(deliveries).toEqual(['m-retry'])
    expect(service.getSeenMessageCount()).toBe(0)
    expect(service.getStatuses()[0].lastError).toBe('message_delivery_failed')

    // Attempt 2: thrown failure -> handler rejects (SDK acks 500) and seen rolled back again.
    await expect(client.emit('im.message.receive_v1', payload)).rejects.toThrow('sidecar temporarily unavailable')
    expect(deliveries).toEqual(['m-retry', 'm-retry'])
    expect(service.getSeenMessageCount()).toBe(0)
    expect(service.getStatuses()[0].lastError).toBe('sidecar temporarily unavailable')

    // Attempt 3: redelivery succeeds -> handler resolves, seen retained; a further redelivery is deduped.
    await expect(client.emit('im.message.receive_v1', payload)).resolves.toBeUndefined()
    expect(deliveries).toEqual(['m-retry', 'm-retry', 'm-retry'])
    expect(service.getSeenMessageCount()).toBe(1)
    await expect(client.emit('im.message.receive_v1', payload)).resolves.toBeUndefined()
    expect(deliveries).toHaveLength(3)
  })

  it('F06: rejects un-cleanable allowMembers at start and repairs legacy mixed entries in memory', async () => {
    const { service, created, config } = harness
    const over = Array.from({ length: 201 }, (_, i) => ({ kind: 'person' as const, id: `ou_limit_${i}` }))
    const failed = await service.startApp({ ...config, connectorId: 'conn-over', allowMembers: over })
    expect(failed.state).toBe('failed')
    expect(failed.lastError).toBe('too_many_allow_members')
    expect(created).toHaveLength(0)

    const nonArray = await service.startApp({
      ...config,
      connectorId: 'conn-nonarray',
      allowMembers: { kind: 'person', id: 'ou_guest' } as any,
    })
    expect(nonArray.state).toBe('failed')
    expect(nonArray.lastError).toBe('invalid_allow_members')
    expect(created).toHaveLength(0)

    const legacy = createHarness({
      config: {
        ownerOpenId: '',
        allowMembers: [
          { kind: 'person', id: 'ou_guest' },
          { kind: 'robot', id: 'x' } as any,
        ],
      },
    })
    const started = await legacy.service.startApp(legacy.config)
    expect(started.state).toBe('connected')
    await legacy.created[0].emit(
      'im.message.receive_v1',
      inboundMessageData({ messageId: 'legacy-ok', senderOpenId: 'ou_guest' })
    )
    await legacy.created[0].emit(
      'im.message.receive_v1',
      inboundMessageData({ messageId: 'legacy-deny', senderOpenId: 'ou_stranger' })
    )
    expect(legacy.wakes.map(e => e.messageId)).toEqual(['legacy-ok'])

    const allowAll = createHarness({
      config: {
        ownerOpenId: '',
        allowAllSenders: true,
        allowMembers: [{ kind: 'robot', id: 'x' } as any],
      },
    })
    expect((await allowAll.service.startApp(allowAll.config)).state).toBe('connected')
    await allowAll.created[0].emit(
      'im.message.receive_v1',
      inboundMessageData({ messageId: 'allow-all-ok', senderOpenId: 'ou_anyone' })
    )
    expect(allowAll.wakes.map(e => e.messageId)).toEqual(['allow-all-ok'])
  })
})

interface FeishuPolicyFixtures {
  regions: Array<{ name: string; input: unknown; expect: 'feishu' | 'lark' | null }>
  appIds: Array<{ name: string; input: unknown; valid: boolean }>
  allowMembers: Array<{
    name: string
    input: unknown
    strictOk: boolean
    strictMembers: unknown
    runtimeOk: boolean
    runtimeMembers: unknown
    runtimeRepaired: boolean
  }>
  limitMembers: { kind: 'person'; idPrefix: string; atLimitCount: number; overLimitCount: number }
  whitelist: Array<{
    name: string
    config: Record<string, unknown>
    sender: string
    chat: string
    allowed: boolean
  }>
  mentions: Array<{ name: string; input: unknown; expect: Array<Record<string, string>> }>
  mentionsLimit: { rawCount: number; expectedCount: number }
  mentionsBounds: { keyLimit: number; nameLimit: number; openIdLimit: number }
}

describe('F06 shared Feishu policy fixtures (TS side)', () => {
  const fixtures = JSON.parse(
    readFileSync(new URL('../fixtures/feishuPolicyCases.json', import.meta.url), 'utf8')
  ) as FeishuPolicyFixtures

  it('region and app_id validation match shared fixtures', () => {
    for (const c of fixtures.regions) {
      expect(normalizeFeishuRegion(c.input), c.name).toBe(c.expect)
    }
    for (const c of fixtures.appIds) {
      expect(isValidFeishuAppId(c.input), c.name).toBe(c.valid)
    }
  })

  it('allow_members strict/runtime canonicalization matches shared fixtures and 200 limit', () => {
    for (const c of fixtures.allowMembers) {
      const strict = canonicalizeFeishuAllowMembers(c.input)
      expect(strict.ok, `${c.name}:strictOk`).toBe(c.strictOk)
      expect(strict.members, `${c.name}:strictMembers`).toEqual(c.strictMembers)
      const runtime = canonicalizeFeishuAllowMembers(c.input, { repairInvalid: true })
      expect(runtime.ok, `${c.name}:runtimeOk`).toBe(c.runtimeOk)
      expect(runtime.members, `${c.name}:runtimeMembers`).toEqual(c.runtimeMembers)
      expect(runtime.repaired, `${c.name}:runtimeRepaired`).toBe(c.runtimeRepaired)
    }
    const { kind, idPrefix, atLimitCount, overLimitCount } = fixtures.limitMembers
    const make = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ kind, id: `${idPrefix}${i}` }))
    const at = canonicalizeFeishuAllowMembers(make(atLimitCount), { repairInvalid: true })
    expect(at.ok).toBe(true)
    expect(at.members).toHaveLength(atLimitCount)
    const over = canonicalizeFeishuAllowMembers(make(overLimitCount), { repairInvalid: true })
    expect(over).toMatchObject({ ok: false, members: null, error: 'too_many_allow_members' })
    const overStrict = canonicalizeFeishuAllowMembers(make(overLimitCount))
    expect(overStrict).toMatchObject({ ok: false, members: null, error: 'too_many_allow_members' })
  })

  it('sender whitelist decision matches shared fixtures', () => {
    for (const c of fixtures.whitelist) {
      const cfg: Record<string, unknown> = { ...c.config }
      const generated = cfg.allow_members_generated as
        | { kind: 'person' | 'group'; idPrefix: string; count: number }
        | undefined
      if (generated) {
        delete cfg.allow_members_generated
        cfg.allow_members = Array.from({ length: generated.count }, (_, i) => ({
          kind: generated.kind,
          id: `${generated.idPrefix}${i}`,
        }))
      }
      expect(isFeishuSenderAllowed(cfg as any, c.sender, c.chat), c.name).toBe(c.allowed)
    }
  })

  it('mention normalization matches shared fixtures and caps at first 50 raw entries', () => {
    for (const c of fixtures.mentions) {
      const actual = normalizeFeishuMentions(c.input).map(m => ({
        key: m.key,
        name: m.name,
        open_id: m.openId,
      }))
      expect(actual, c.name).toEqual(c.expect)
    }
    const raw = Array.from({ length: fixtures.mentionsLimit.rawCount }, (_, i) => ({
      key: `@_user_${i}`,
      name: `User ${i}`,
      id: { open_id: `ou_${i}` },
    }))
    const normalized = normalizeFeishuMentions(raw)
    expect(normalized).toHaveLength(fixtures.mentionsLimit.expectedCount)
    expect(normalized[0].openId).toBe('ou_0')
    expect(normalized[normalized.length - 1].openId).toBe('ou_49')

    const bounds = fixtures.mentionsBounds
    const [bounded] = normalizeFeishuMentions([
      {
        key: ` ${'k'.repeat(bounds.keyLimit + 20)} `,
        name: ` ${'n'.repeat(bounds.nameLimit + 20)} `,
        id: { open_id: ` ${'o'.repeat(bounds.openIdLimit + 20)} ` },
      },
    ])
    expect(bounded.key).toHaveLength(bounds.keyLimit)
    expect(bounded.name).toHaveLength(bounds.nameLimit)
    expect(bounded.openId).toHaveLength(bounds.openIdLimit)
  })

  it('normalizes inbound SDK mentions before forwarding the wake event', async () => {
    const harness = createHarness()
    await harness.service.startApp(harness.config)
    await harness.created[0].emit('im.message.receive_v1', {
      ...inboundMessageData({ messageId: 'mention-1' }),
      message: {
        ...inboundMessageData({ messageId: 'mention-1' }).message,
        mentions: [
          { key: ' @_user_1 ', name: ' Cats Bot ', id: { open_id: ' ou_bot ', user_id: 'u_ignored' } },
          { key: '@_user_2', openId: ' ou_guest ' },
          null,
        ],
      },
    })
    expect(harness.wakes[0].mentions).toEqual([
      { key: '@_user_1', name: 'Cats Bot', openId: 'ou_bot' },
      { key: '@_user_2', name: '', openId: 'ou_guest' },
    ])
  })
})