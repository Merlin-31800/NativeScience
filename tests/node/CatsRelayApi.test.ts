import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { catsApi, catsRelayApi } from '../../src/renderer/src/services/catsApi'
import type { GroupTurnRecord } from '../../src/shared/catsRelay'

describe('catsRelayApi.onTurnUpdated (NEW-03 typed bridge facade)', () => {
  const g = globalThis as unknown as { window?: unknown }
  let hadWindow = false
  let savedWindow: unknown

  beforeEach(() => {
    hadWindow = 'window' in g
    savedWindow = g.window
  })

  afterEach(() => {
    if (hadWindow) g.window = savedWindow
    else delete g.window
  })

  const makeTurn = (): GroupTurnRecord => ({
    turn_id: 'turn-1',
    group_id: 'grp-1',
    trigger_message_id: 'msg-1',
    relay_mode: 'mentions_only',
    member_snapshot: [],
    target_cat_ids: [],
    current_step: 0,
    max_steps: 1,
    token_budget: null,
    tokens_used: 0,
    cancel_epoch: 0,
    status: 'running',
    error: null,
    deadline_at: '',
    created_at: '',
    updated_at: '',
  })

  it('returns a no-op cleanup when window is unavailable', () => {
    delete g.window

    expect(catsRelayApi.isAvailable()).toBe(false)
    expect(catsApi.isAvailable()).toBe(false)
    const listener = vi.fn()
    const unsubscribe = catsRelayApi.onTurnUpdated(listener)
    expect(typeof unsubscribe).toBe('function')
    expect(() => unsubscribe()).not.toThrow()
    expect(listener).not.toHaveBeenCalled()
  })

  it('returns a no-op cleanup when electronAPI.catsRelay is absent (top-level window.catsRelay is ignored)', () => {
    const topLevelOnTurnUpdated = vi.fn(() => () => {})
    g.window = {
      catsRelay: { onTurnUpdated: topLevelOnTurnUpdated },
      electronAPI: {},
    }

    expect(catsRelayApi.isAvailable()).toBe(false)
    const listener = vi.fn()
    const unsubscribe = catsRelayApi.onTurnUpdated(listener)
    expect(typeof unsubscribe).toBe('function')
    expect(() => unsubscribe()).not.toThrow()
    expect(topLevelOnTurnUpdated).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
  })

  it('tolerates an older preload bridge without onTurnUpdated', () => {
    g.window = {
      electronAPI: {
        catsRelay: {
          getPrefs: vi.fn(),
          setPrefs: vi.fn(),
          startTurn: vi.fn(),
          startMentionsTurn: vi.fn(),
          cancelTurn: vi.fn(),
          listTurns: vi.fn(),
        },
      },
    }

    expect(catsRelayApi.isAvailable()).toBe(true)
    const listener = vi.fn()
    const unsubscribe = catsRelayApi.onTurnUpdated(listener)
    expect(typeof unsubscribe).toBe('function')
    expect(() => unsubscribe()).not.toThrow()
    expect(listener).not.toHaveBeenCalled()
  })

  it('subscribes through window.electronAPI.catsRelay.onTurnUpdated and forwards the unsubscribe', () => {
    const turn = makeTurn()
    let registered: ((value: GroupTurnRecord) => void) | null = null
    const off = vi.fn()
    const onTurnUpdated = vi.fn((callback: (value: GroupTurnRecord) => void) => {
      registered = callback
      return off
    })
    const bridge = { onTurnUpdated }
    g.window = {
      electronAPI: { catsRelay: bridge },
    }

    const listener = vi.fn()
    const unsubscribe = catsRelayApi.onTurnUpdated(listener)
    expect(onTurnUpdated).toHaveBeenCalledTimes(1)
    expect(onTurnUpdated.mock.contexts[0]).toBe(bridge)
    expect(registered).toBeTypeOf('function')

    registered!(turn)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith(turn)

    unsubscribe()
    expect(off).toHaveBeenCalledTimes(1)
  })

  it('reports catsApi.isAvailable from window.electronAPI.cats only', () => {
    const topLevelCats = {}
    g.window = { cats: topLevelCats, electronAPI: {} }
    expect(catsApi.isAvailable()).toBe(false)

    g.window = { electronAPI: { cats: {} } }
    expect(catsApi.isAvailable()).toBe(true)
  })
})