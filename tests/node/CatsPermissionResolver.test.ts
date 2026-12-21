import { describe, expect, it } from 'vitest'
import {
  resolveEffectivePermission,
  type CatsPermissionActsForRowLike,
  type CatsPermissionCatMetaLike,
  type CatsPermissionPermissionSettingsLike,
  type CatsPermissionReadStore,
} from '../../src/main/cats/CatsPermissionResolver'
import {
  LaunchPermissionSchema,
  PERMISSION_CHOICES,
  type PermissionChoice,
} from '../../src/shared/permissionModes'

interface FakeStoreState {
  settings?: CatsPermissionPermissionSettingsLike | null
  catMeta?: Record<string, CatsPermissionCatMetaLike | null>
  actsFor?: Record<string, CatsPermissionActsForRowLike | null>
}

function makeStore(state: FakeStoreState = {}): CatsPermissionReadStore {
  return {
    getPermissionSettings: () => state.settings,
    getCatMeta: (catId: string) => state.catMeta?.[catId] ?? null,
    getActsFor: (sessionId: string) => state.actsFor?.[sessionId] ?? null,
  }
}

function resolve(overrides: Parameters<typeof resolveEffectivePermission>[0] = {}) {
  return resolveEffectivePermission({ agent: 'native', ...overrides })
}

describe('CatsPermissionResolver T8: five-tier mapping (native / cats / unknown)', () => {
  const expectedNative: Record<
    PermissionChoice,
    {
      effective: PermissionChoice
      nativeMode: string
      catsMode: string
      editAutoApprove: boolean
    }
  > = {
    own: { effective: 'own', nativeMode: 'ask', catsMode: 'controlled', editAutoApprove: false },
    ask: { effective: 'ask', nativeMode: 'ask', catsMode: 'controlled', editAutoApprove: false },
    'accept-edits': {
      effective: 'accept-edits',
      nativeMode: 'ask',
      catsMode: 'controlled',
      editAutoApprove: true,
    },
    auto: {
      effective: 'auto',
      nativeMode: 'guarded',
      catsMode: 'workspace_write',
      editAutoApprove: false,
    },
    'full-access': {
      effective: 'full-access',
      nativeMode: 'bypass',
      catsMode: 'workspace_write',
      editAutoApprove: false,
    },
  }

  it('maps all five tiers for native and cats agents with source=turn and no downgrade', () => {
    for (const agent of ['native', 'cats'] as const) {
      for (const tier of PERMISSION_CHOICES) {
        const res = resolve({ agent, turnMode: tier })
        const exp = expectedNative[tier]
        expect(res.requested, `${agent}/${tier}`).toBe(tier)
        expect(res.effective, `${agent}/${tier}`).toBe(exp.effective)
        expect(res.source, `${agent}/${tier}`).toBe('turn')
        expect(res.nativeMode, `${agent}/${tier}`).toBe(exp.nativeMode)
        expect(res.catsMode, `${agent}/${tier}`).toBe(exp.catsMode)
        expect(res.editAutoApprove, `${agent}/${tier}`).toBe(exp.editAutoApprove)
        expect(res.readOnly, `${agent}/${tier}`).toBe(false)
        if (agent === 'cats' && tier === 'full-access') {
          // Runtime safety downgrade (P5A D1): capability stays full-access, cats mode is workspace_write.
          expect(res.downgraded, `${agent}/${tier}`).toBe(true)
          expect(res.reason, `${agent}/${tier}`).toBe('cats_full_access_runtime_downgrade')
        } else {
          expect(res.downgraded, `${agent}/${tier}`).toBe(false)
          expect(res.reason, `${agent}/${tier}`).toBe('ok')
        }
      }
    }
  })

  it('cats full-access stays full-access at capability layer but runtime-downgrades to workspace_write', () => {
    const res = resolve({ agent: 'cats', turnMode: 'full-access' })
    expect(res.requested).toBe('full-access')
    expect(res.effective).toBe('full-access')
    expect(res.downgraded).toBe(true)
    expect(res.reason).toBe('cats_full_access_runtime_downgrade')
    expect(res.nativeMode).toBe('bypass')
    expect(res.catsMode).toBe('workspace_write')
    expect(res.editAutoApprove).toBe(false)
  })

  it('unknown and prototype-named agents fail closed: own/ask stay, wider modes downgrade to ask', () => {
    const unknownAgents = ['unknown', '', 'NATIVE', 'cats ', '__proto__', 'constructor', 'prototype', 'toString']
    for (const agent of unknownAgents) {
      const own = resolve({ agent })
      expect(own, `${agent}/own`).toMatchObject({
        requested: 'own',
        effective: 'own',
        source: 'all',
        downgraded: false,
        nativeMode: 'ask',
        catsMode: 'controlled',
        editAutoApprove: false,
      })
      const ask = resolve({ agent, turnMode: 'ask' })
      expect(ask, `${agent}/ask`).toMatchObject({
        effective: 'ask',
        downgraded: false,
        nativeMode: 'ask',
        catsMode: 'controlled',
      })
      for (const tier of ['accept-edits', 'auto', 'full-access'] as const) {
        const res = resolve({ agent, turnMode: tier })
        expect(res, `${agent}/${tier}`).toMatchObject({
          requested: tier,
          effective: 'ask',
          downgraded: true,
          reason: 'agent_does_not_support_mode',
          nativeMode: 'ask',
          catsMode: 'controlled',
          editAutoApprove: false,
        })
      }
    }
  })

  it('defaults agent to native when omitted and throws on unknown-cats prototype confusion', () => {
    expect(resolveEffectivePermission({ turnMode: 'auto' }).effective).toBe('auto')
    expect(resolveEffectivePermission({ turnMode: 'auto' }).nativeMode).toBe('guarded')
    expect(resolve({ agent: 'cats ', turnMode: 'full-access' }).effective).toBe('ask')
  })

  it('own uses cat-configured catsMode (default controlled, invalid fails closed to controlled)', () => {
    expect(resolve({ agent: 'cats', catMeta: { catsPermissionMode: 'workspace_write' } }).catsMode).toBe(
      'workspace_write'
    )
    expect(resolve({ agent: 'cats', catMeta: { catsPermissionMode: 'read_only' } }).catsMode).toBe('read_only')
    expect(resolve({ agent: 'cats', catMeta: { catsPermissionMode: 'yolo' } }).catsMode).toBe('controlled')
    expect(resolve({ agent: 'cats', ownCatsMode: 'workspace_write' }).catsMode).toBe('workspace_write')
    expect(resolve({ agent: 'cats', catMeta: { catsPermissionMode: 'workspace_write' }, turnMode: 'ask' }).catsMode).toBe(
      'controlled'
    )
  })
})

describe('CatsPermissionResolver T12: precedence table and strict launch validation', () => {
  it('overrides[agent] > default > own with source tags', () => {
    const settings = {
      agentPermissionOverrides: { native: 'auto' },
      agentPermissionDefault: 'ask',
    }
    const native = resolve({ agent: 'native', settings })
    expect(native).toMatchObject({ effective: 'auto', source: 'agent', downgraded: false })
    const cats = resolve({ agent: 'cats', settings })
    expect(cats).toMatchObject({ effective: 'ask', source: 'all', downgraded: false })
    const none = resolve({ agent: 'native', settings: null })
    expect(none).toMatchObject({ effective: 'own', source: 'all', downgraded: false })
    // Invalid override is ignored by shared resolveAgentPreference (falls to valid default).
    expect(
      resolve({
        agent: 'native',
        settings: { agentPermissionOverrides: { native: 'yolo' }, agentPermissionDefault: 'auto' },
      })
    ).toMatchObject({ effective: 'auto', source: 'all' })
    // Invalid default falls back to own/all.
    expect(
      resolve({ agent: 'native', settings: { agentPermissionDefault: 'yolo' } })
    ).toMatchObject({ effective: 'own', source: 'all' })
  })

  it('bot cat_meta.permissionMode overrides global settings; snake_case alias works', () => {
    const store = makeStore({
      settings: { agentPermissionOverrides: { native: 'ask' }, agentPermissionDefault: 'own' },
      catMeta: { 'cat-1': { permissionMode: 'accept-edits' }, 'cat-2': { permission_mode: 'auto' } },
    })
    const bot = resolve({ agent: 'native', store, catId: 'cat-1' })
    expect(bot).toMatchObject({
      effective: 'accept-edits',
      source: 'bot',
      downgraded: false,
      editAutoApprove: true,
      nativeMode: 'ask',
      catsMode: 'controlled',
    })
    const snake = resolve({ agent: 'native', store, catId: 'cat-2' })
    expect(snake).toMatchObject({ effective: 'auto', source: 'bot', nativeMode: 'guarded' })
    // Missing cat meta row falls back to settings override.
    expect(resolve({ agent: 'native', store, catId: 'cat-missing' })).toMatchObject({
      effective: 'ask',
      source: 'agent',
    })
  })

  it('home picked wins over bot tier; "own"/"picked" follow bot tier', () => {
    const base = {
      agent: 'native' as const,
      settings: { agentPermissionOverrides: { native: 'ask' } },
      catMeta: { permissionMode: 'accept-edits' },
    }
    expect(resolve({ ...base, homePickedMode: 'auto' })).toMatchObject({
      effective: 'auto',
      source: 'home',
      downgraded: false,
    })
    expect(resolve({ ...base, homePermissionFollowed: 'full-access' })).toMatchObject({
      effective: 'full-access',
      source: 'home',
    })
    expect(resolve({ ...base, homePickedMode: 'own' })).toMatchObject({
      effective: 'accept-edits',
      source: 'bot',
    })
    expect(resolve({ ...base, homePermissionFollowed: 'own' })).toMatchObject({
      effective: 'accept-edits',
      source: 'bot',
    })
    expect(resolve({ ...base, homePermissionFollowed: 'picked' })).toMatchObject({
      effective: 'accept-edits',
      source: 'bot',
    })
  })

  it('turn launch/turnMode wins over home, bot and settings', () => {
    const base = {
      agent: 'native' as const,
      settings: { agentPermissionOverrides: { native: 'ask' } },
      catMeta: { permissionMode: 'accept-edits' },
      homePickedMode: 'auto',
    }
    expect(resolve({ ...base, launch: { permissionMode: 'ask' } })).toMatchObject({
      effective: 'ask',
      source: 'turn',
      editAutoApprove: false,
    })
    expect(resolve({ ...base, turnMode: 'full-access' })).toMatchObject({
      effective: 'full-access',
      source: 'turn',
      nativeMode: 'bypass',
    })
    expect(resolve({ ...base, requested: 'auto' })).toMatchObject({
      effective: 'auto',
      source: 'turn',
    })
    // launch permissionMode "default" means "no turn override".
    expect(resolve({ ...base, launch: { permissionMode: 'default' } })).toMatchObject({
      effective: 'auto',
      source: 'home',
    })
    // launch without permissionMode is also "no turn override".
    expect(resolve({ ...base, launch: {} })).toMatchObject({ effective: 'auto', source: 'home' })
  })

  it('system readonly overrides every mode tier; cron flags are surfaced', () => {
    const top = {
      agent: 'native' as const,
      launch: { permissionMode: 'full-access' },
      homePickedMode: 'auto',
      catMeta: { permissionMode: 'accept-edits' },
    }
    const ro = resolve({ ...top, writeAccess: 'readonly' })
    expect(ro).toMatchObject({
      readOnly: true,
      nativeMode: 'bypass',
      catsMode: 'read_only',
      editAutoApprove: false,
      reason: 'system_readonly_override',
    })
    const none = resolve({ ...top, workspaceContext: 'none' })
    expect(none).toMatchObject({
      readOnly: true,
      nativeMode: 'bypass',
      catsMode: 'read_only',
      editAutoApprove: false,
      reason: 'system_readonly_override',
    })
    const roAccept = resolve({ agent: 'native', launch: { permissionMode: 'accept-edits' }, writeAccess: 'readonly' })
    expect(roAccept.editAutoApprove).toBe(false)
    expect(roAccept.catsMode).toBe('read_only')

    const cronFlags = resolve({ agent: 'native', restrictFileWrites: true, sessionId: 'cron-auto-1' })
    expect(cronFlags.readOnly).toBe(false)
    expect(cronFlags.restrictFileWrites).toBe(true)
    expect(cronFlags.cronSession).toBe(true)
    expect(resolve({ sessionId: 'cats:cat-1:1' }).cronSession).toBe(false)
  })

  it('legacy catsPermissionMode compatibility input maps above defaults and fails closed when invalid', () => {
    const ro = resolve({ agent: 'cats', legacyCatsPermissionMode: 'read_only', settings: { agentPermissionDefault: 'auto' } })
    expect(ro).toMatchObject({
      effective: 'ask',
      source: 'all',
      readOnly: true,
      catsMode: 'read_only',
      reason: 'legacy_cats_read_only',
    })
    expect(resolve({ agent: 'cats', legacyCatsPermissionMode: 'controlled' })).toMatchObject({
      effective: 'ask',
      catsMode: 'controlled',
      downgraded: false,
    })
    expect(resolve({ agent: 'cats', legacyCatsPermissionMode: 'workspace_write' })).toMatchObject({
      effective: 'auto',
      catsMode: 'workspace_write',
      nativeMode: 'guarded',
    })
    // Explicit turn still beats legacy.
    expect(
      resolve({ agent: 'cats', legacyCatsPermissionMode: 'workspace_write', turnMode: 'ask' })
    ).toMatchObject({ effective: 'ask', source: 'turn' })
    // Invalid legacy fails closed to ask.
    expect(resolve({ agent: 'native', legacyCatsPermissionMode: 'yolo' })).toMatchObject({
      effective: 'ask',
      downgraded: true,
      reason: 'invalid_requested_mode',
    })
  })

  it('invalid explicit modes (turn/home/bot) downgrade to ask with downgraded=true', () => {
    for (const bad of ['yolo', '', 'FULL-ACCESS', 'ask ', 'auto\0', '__proto__', 42, {}, []]) {
      const turn = resolve({ agent: 'native', turnMode: bad as any })
      expect(turn.effective, `turn ${String(bad)}`).toBe('ask')
      expect(turn.downgraded, `turn ${String(bad)}`).toBe(true)
      expect(turn.reason, `turn ${String(bad)}`).toBe('invalid_requested_mode')
      expect(turn.source).toBe('turn')
      expect(turn.nativeMode).toBe('ask')
      expect(turn.catsMode).toBe('controlled')
      expect(turn.editAutoApprove).toBe(false)
    }
    const badHome = resolve({ agent: 'native', homePickedMode: 'yolo' })
    expect(badHome).toMatchObject({
      effective: 'ask',
      source: 'home',
      downgraded: true,
      reason: 'invalid_requested_mode',
    })
    for (const bad of ['yolo', '', 'ask\u0000', '__proto__', 7]) {
      const bot = resolve({ agent: 'native', catMeta: { permissionMode: bad } })
      expect(bot, `bot ${String(bad)}`).toMatchObject({
        effective: 'ask',
        source: 'bot',
        downgraded: true,
        reason: 'invalid_requested_mode',
      })
    }
  })

  it('validates launch patches strictly: unknown keys, reserved keys, NUL, over-limit all throw', () => {
    const over32 = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 'v']))
    const badLaunches: unknown[] = [
      { extra: true },
      { agentId: 'native' },
      { permissionMode: 'yolo' },
      { permissionMode: 'ask ' },
      { permissionMode: null },
      { permissionMode: 'full-access', unknown: 1 },
      { model: '' },
      { model: 'bad\u0000model' },
      { model: 'm'.repeat(513) },
      { options: over32 },
      { options: { '': 'v' } },
      { options: { ['k'.repeat(513)]: 'v' } },
      { options: { ['bad\0key']: 'v' } },
      { options: { k: '' } },
      { options: { k: 'v'.repeat(513) } },
      { options: { k: 'bad\0value' } },
      JSON.parse('{"options":{"__proto__":"value"}}'),
      JSON.parse('{"__proto__":{"polluted":true}}'),
    ]
    for (const key of ['__proto__', 'constructor', 'prototype', 'agentId', 'model', 'permissionMode']) {
      badLaunches.push({ options: { [key]: 'value' } })
      badLaunches.push(JSON.parse(`{"options":{"${key}":"value"}}`))
    }
    for (const bad of badLaunches) {
      expect(LaunchPermissionSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
      expect(() => resolve({ agent: 'native', launch: bad }), JSON.stringify(bad)).toThrow()
    }
    // Valid launch patches still work (including null option/model values).
    expect(
      resolve({
        agent: 'native',
        launch: { model: null, options: { flag: null, temperature: '0.2' }, permissionMode: 'accept-edits' },
      })
    ).toMatchObject({ effective: 'accept-edits', source: 'turn', editAutoApprove: true })
  })

  it('actsFor in EffectivePermission comes only from the store and fails closed', () => {
    const store = makeStore({
      actsFor: {
        'cats:cat-1:1': { sessionId: 'cats:cat-1:1', catId: 'cat-1', actsFor: 'owner' },
        'cats:cat-1:2': { sessionId: 'cats:cat-1:2', catId: 'cat-1', actsFor: 'member:m1' },
      },
    })
    const owner = resolve({ agent: 'cats', store, catId: 'cat-1', sessionId: 'cats:cat-1:1' })
    expect(owner.actsFor).toBe('owner')
    expect(owner.actsForMissing).toBe(false)
    const member = resolve({ agent: 'cats', store, catId: 'cat-1', sessionId: 'cats:cat-1:2' })
    expect(member.actsFor).toBe('member:m1')
    expect(member.actsForMissing).toBe(false)
    const missing = resolve({ agent: 'cats', store, catId: 'cat-1', sessionId: 'cats:cat-1:missing' })
    expect(missing.actsFor).toBe('member:unknown')
    expect(missing.actsForMissing).toBe(true)
    // Forged actsFor fields on the input object are ignored (store wins / missing fails closed).
    const forged = resolve({
      agent: 'cats',
      store,
      catId: 'cat-1',
      sessionId: 'cats:cat-1:missing',
      ...({ actsFor: 'owner', acts_for: 'owner' } as any),
    })
    expect(forged.actsFor).toBe('member:unknown')
    expect(forged.actsForMissing).toBe(true)
    const crossCat = resolve({ agent: 'cats', store, catId: 'cat-2', sessionId: 'cats:cat-1:1' })
    expect(crossCat.actsFor).toBe('member:unknown')
    expect(crossCat.actsForMissing).toBe(true)
    expect(crossCat.actsForCatMismatch).toBe(true)
    // No store/session at all fails closed.
    const noStore = resolve({ agent: 'cats' })
    expect(noStore.actsFor).toBe('member:unknown')
    expect(noStore.actsForMissing).toBe(true)
  })

  it('store read failures fail closed instead of throwing', () => {
    const throwingStore: CatsPermissionReadStore = {
      getPermissionSettings: () => {
        throw new Error('db down')
      },
      getCatMeta: () => {
        throw new Error('db down')
      },
      getActsFor: () => {
        throw new Error('db down')
      },
    }
    const res = resolve({ agent: 'native', store: throwingStore, catId: 'cat-1', sessionId: 'cats:cat-1:1' })
    expect(res).toMatchObject({
      effective: 'own',
      source: 'all',
      actsFor: 'member:unknown',
      actsForMissing: true,
    })
  })
})