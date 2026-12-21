import { describe, expect, it } from 'vitest'
import {
  CATS_FULL_ACCESS_RUNTIME_MODE,
  EXPLICIT_PERMISSION_CHOICES,
  LaunchPermissionSchema,
  NATIVE_MODE_MATRIX,
  PERMISSION_CHOICES,
  availableModes,
  downgradeToAsk,
  getAgentModeSupport,
  isModeSupported,
  isPermissionChoice,
  resolveAgentChoice,
  resolveAgentPreference,
  type PermissionChoice,
} from '../../src/shared/permissionModes'

const UNKNOWN_AGENTS = ['', 'unknown', 'unregistered-agent', 'NATIVE', 'cats ', '__proto__', 'constructor', 'prototype', 'toString']

describe('PermissionModes: five-tier choices and capability matrix', () => {
  it('declares the five canonical choices in order', () => {
    expect(PERMISSION_CHOICES).toEqual(['own', 'ask', 'accept-edits', 'auto', 'full-access'])
    expect(EXPLICIT_PERMISSION_CHOICES).toEqual(['ask', 'accept-edits', 'auto', 'full-access'])
    for (const choice of PERMISSION_CHOICES) expect(isPermissionChoice(choice)).toBe(true)
    for (const bad of ['default', 'yolo', 'bypass', '', null, undefined, 1]) {
      expect(isPermissionChoice(bad)).toBe(false)
    }
  })

  it('resolves every agent x five-tier capability cell', () => {
    const matrixAgents = ['native', 'cats'] as const
    for (const agent of matrixAgents) {
      expect(getAgentModeSupport(agent)).not.toBeNull()
      for (const requested of PERMISSION_CHOICES) {
        const resolved = resolveAgentChoice(agent, requested)
        expect(resolved, `${agent}/${requested}`).toEqual({
          requested,
          effective: requested,
          downgraded: false,
        })
      }
      expect(availableModes(agent)).toEqual([...PERMISSION_CHOICES])
    }
    // Both Native agent kinds support all four explicit choices (full-access Cats
    // still maps to workspace_write at the runtime resolver layer, not here).
    expect(NATIVE_MODE_MATRIX.native.modes).toEqual([...EXPLICIT_PERMISSION_CHOICES])
    expect(NATIVE_MODE_MATRIX.cats.modes).toEqual([...EXPLICIT_PERMISSION_CHOICES])
    expect(CATS_FULL_ACCESS_RUNTIME_MODE).toBe('workspace_write')
  })

  it('unknown / prototype-named agents fail closed: own and ask stay, wider modes downgrade to ask', () => {
    for (const agent of UNKNOWN_AGENTS) {
      expect(getAgentModeSupport(agent)).toBeNull()
      expect(availableModes(agent)).toEqual(['own', 'ask'])

      expect(resolveAgentChoice(agent, 'own'), `${agent}/own`).toEqual({
        requested: 'own',
        effective: 'own',
        downgraded: false,
      })
      expect(resolveAgentChoice(agent, 'ask'), `${agent}/ask`).toEqual({
        requested: 'ask',
        effective: 'ask',
        downgraded: false,
      })

      for (const requested of ['accept-edits', 'auto', 'full-access'] as const) {
        expect(resolveAgentChoice(agent, requested), `${agent}/${requested}`).toEqual({
          requested,
          effective: 'ask',
          downgraded: true,
          reason: 'agent_does_not_support_mode',
        })
      }
    }

    expect(isModeSupported('unknown', 'own')).toBe(true)
    expect(isModeSupported('unknown', 'ask')).toBe(true)
    expect(isModeSupported('unknown', 'accept-edits')).toBe(false)
    expect(isModeSupported('__proto__', 'full-access')).toBe(false)
    expect(isModeSupported('toString', 'auto')).toBe(false)
  })

  it('downgradeToAsk never downgrades own and never escalates', () => {
    expect(downgradeToAsk('own')).toBe('own')
    for (const choice of ['ask', 'accept-edits', 'auto', 'full-access'] as const) {
      expect(downgradeToAsk(choice)).toBe('ask')
    }
    expect(downgradeToAsk('not-a-mode')).toBe('ask')
  })

  it('invalid requested choice fails closed to ask at runtime', () => {
    expect(resolveAgentChoice('native', 'yolo' as PermissionChoice)).toEqual({
      requested: 'ask',
      effective: 'ask',
      downgraded: true,
      reason: 'invalid_requested_mode',
    })
    expect(resolveAgentChoice('native', '' as PermissionChoice)).toMatchObject({
      effective: 'ask',
      downgraded: true,
      reason: 'invalid_requested_mode',
    })
  })

  it('supports injecting a custom matrix without mutating the canonical one', () => {
    const limited = { codex: { modes: ['ask', 'auto', 'full-access'] as const } }
    expect(resolveAgentChoice('codex', 'accept-edits', limited)).toEqual({
      requested: 'accept-edits',
      effective: 'ask',
      downgraded: true,
      reason: 'agent_does_not_support_mode',
    })
    expect(resolveAgentChoice('codex', 'auto', limited)).toMatchObject({
      effective: 'auto',
      downgraded: false,
    })
    expect(resolveAgentChoice('native', 'accept-edits', limited)).toMatchObject({
      effective: 'ask',
      downgraded: true,
    })
  })
})

describe('PermissionModes: settings default / override precedence', () => {
  it('applies agent override > global default > own, with source tags', () => {
    const cases: Array<{
      name: string
      agent: string
      settings: Parameters<typeof resolveAgentPreference>[1]
      expected: ReturnType<typeof resolveAgentPreference>
    }> = [
      {
        name: 'valid per-agent override wins over default',
        agent: 'native',
        settings: { agentPermissionOverrides: { native: 'full-access' }, agentPermissionDefault: 'auto' },
        expected: { choice: 'full-access', source: 'agent' },
      },
      {
        name: 'own override is still a valid override',
        agent: 'cats',
        settings: { agentPermissionOverrides: { cats: 'own' }, agentPermissionDefault: 'auto' },
        expected: { choice: 'own', source: 'agent' },
      },
      {
        name: 'missing per-agent override falls back to global default',
        agent: 'cats',
        settings: { agentPermissionOverrides: { native: 'full-access' }, agentPermissionDefault: 'accept-edits' },
        expected: { choice: 'accept-edits', source: 'all' },
      },
      {
        name: 'invalid override is ignored rather than coerced',
        agent: 'native',
        settings: { agentPermissionOverrides: { native: 'yolo' }, agentPermissionDefault: 'auto' },
        expected: { choice: 'auto', source: 'all' },
      },
      {
        name: 'invalid default falls back to own/all',
        agent: 'native',
        settings: { agentPermissionDefault: 'bypass' },
        expected: { choice: 'own', source: 'all' },
      },
      {
        name: 'no settings yields own/all',
        agent: 'native',
        settings: undefined,
        expected: { choice: 'own', source: 'all' },
      },
      {
        name: 'null settings yields own/all',
        agent: 'native',
        settings: null,
        expected: { choice: 'own', source: 'all' },
      },
      {
        name: 'prototype-named agent does not read inherited values',
        agent: 'toString',
        settings: { agentPermissionOverrides: {}, agentPermissionDefault: 'auto' },
        expected: { choice: 'auto', source: 'all' },
      },
    ]

    for (const testCase of cases) {
      expect(resolveAgentPreference(testCase.agent, testCase.settings), testCase.name).toEqual(
        testCase.expected
      )
    }

    const inherited = Object.create({ native: 'full-access' }) as Record<string, unknown>
    expect(resolveAgentPreference('native', { agentPermissionOverrides: inherited, agentPermissionDefault: 'ask' })).toEqual({
      choice: 'ask',
      source: 'all',
    })
  })
})

describe('PermissionModes: LaunchPermissionSchema strict validation', () => {
  it('accepts valid launch patches including all permission choices and null values', () => {
    expect(LaunchPermissionSchema.safeParse({}).success).toBe(true)
    expect(
      LaunchPermissionSchema.parse({
        model: null,
        options: { temperature: '0.2', flag: null },
        permissionMode: 'default',
      })
    ).toEqual({
      model: null,
      options: { temperature: '0.2', flag: null },
      permissionMode: 'default',
    })

    for (const permissionMode of [...PERMISSION_CHOICES, 'default'] as const) {
      expect(LaunchPermissionSchema.safeParse({ permissionMode }).success).toBe(true)
    }

    const maxKeys = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [`k${index}`, `v${index}`])
    )
    expect(LaunchPermissionSchema.safeParse({ options: maxKeys }).success).toBe(true)

    const longKey = 'k'.repeat(512)
    const longValue = 'v'.repeat(512)
    expect(LaunchPermissionSchema.safeParse({ options: { [longKey]: longValue } }).success).toBe(true)
    expect(LaunchPermissionSchema.safeParse({ model: 'm'.repeat(512) }).success).toBe(true)
  })

  it('rejects unknown top-level keys strictly instead of stripping them', () => {
    for (const unknown of [
      { extra: true },
      { agentId: 'native' },
      { model: 'ok', unknown: 'x' },
    ]) {
      expect(LaunchPermissionSchema.safeParse(unknown).success, JSON.stringify(unknown)).toBe(false)
    }
    const protoTop = JSON.parse('{"__proto__":{"polluted":true}}')
    expect(LaunchPermissionSchema.safeParse(protoTop).success).toBe(false)
  })

  it('rejects every reserved or dangerous option key (including JSON __proto__)', () => {
    const forbiddenKeys = ['__proto__', 'constructor', 'prototype', 'agentId', 'model', 'permissionMode']
    for (const key of forbiddenKeys) {
      expect(
        LaunchPermissionSchema.safeParse({ options: { [key]: 'value' } }).success,
        `direct key ${key}`
      ).toBe(false)
      const viaJson = JSON.parse(`{"options":{"${key}":"value"}}`)
      expect(LaunchPermissionSchema.safeParse(viaJson).success, `JSON key ${key}`).toBe(false)
    }
  })

  it('enforces option count, key/value length, no NUL, and string types', () => {
    const over32 = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`k${index}`, 'v'])
    )
    expect(LaunchPermissionSchema.safeParse({ options: over32 }).success).toBe(false)

    expect(LaunchPermissionSchema.safeParse({ options: { '': 'v' } }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ options: { ['k'.repeat(513)]: 'v' } }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ options: { ['bad\0key']: 'v' } }).success).toBe(false)

    expect(LaunchPermissionSchema.safeParse({ options: { k: '' } }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ options: { k: 'v'.repeat(513) } }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ options: { k: 'bad\0value' } }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ options: { k: 1 } }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ options: { k: ['x'] } }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ options: ['x'] }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ options: null }).success).toBe(false)
  })

  it('validates model and permissionMode fail-closed', () => {
    expect(LaunchPermissionSchema.safeParse({ model: '' }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ model: 'm'.repeat(513) }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ model: 'bad\0model' }).success).toBe(false)
    expect(LaunchPermissionSchema.safeParse({ model: 42 }).success).toBe(false)

    for (const badMode of ['yolo', 'bypass', 'ask ', 'DEFAULT', '', null]) {
      expect(LaunchPermissionSchema.safeParse({ permissionMode: badMode }).success, String(badMode)).toBe(false)
    }
  })
})