import { describe, it, expect } from 'vitest'
import {
  ACTIVE_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  ACTIVE_GROUP_TURN_STATUSES,
  isActiveCatRunStatus,
  isTerminalCatRunStatus,
  isActiveCatGroupTurnStatus,
} from '../../src/renderer/src/components/cats/catsRunStatus'

describe('shared Cats run/turn lifecycle predicates (B-11)', () => {
  it('locks the exported status sets and keeps single-Cat run vs group-turn domains separate', () => {
    expect([...ACTIVE_RUN_STATUSES].sort()).toEqual(['cancel_requested', 'claimed', 'queued', 'running'])
    expect([...TERMINAL_RUN_STATUSES].sort()).toEqual(['cancelled', 'completed', 'failed', 'interrupted'])
    expect([...ACTIVE_GROUP_TURN_STATUSES].sort()).toEqual(['pending', 'running'])

    // The two lifecycle domains are intentionally distinct.
    expect(isActiveCatRunStatus('pending')).toBe(false)
    expect(isActiveCatGroupTurnStatus('queued')).toBe(false)
    expect(isActiveCatGroupTurnStatus('cancel_requested')).toBe(false)
  })

  it.each([
    ['queued', true, false],
    ['claimed', true, false],
    ['running', true, false],
    ['cancel_requested', true, false],
    ['completed', false, true],
    ['failed', false, true],
    ['interrupted', false, true],
    ['cancelled', false, true],
  ] as const)('single-Cat run status %s -> active=%s terminal=%s', (status, active, terminal) => {
    expect(isActiveCatRunStatus(status)).toBe(active)
    expect(isTerminalCatRunStatus(status)).toBe(terminal)
  })

  it.each([
    ['pending', true],
    ['running', true],
    ['completed', false],
    ['cancelled', false],
    ['failed', false],
    ['timed_out', false],
    ['interrupted', false],
    ['budget_exceeded', false],
  ] as const)('group turn status %s -> active=%s', (status, active) => {
    expect(isActiveCatGroupTurnStatus(status)).toBe(active)
  })

  it.each([
    'unknown',
    '',
    'RUNNING',
    ' running ',
    'Pending',
    'Completed',
    'cancelRequested',
    0,
    true,
    {},
    [],
  ] as const)('unknown/non-canonical value %j is rejected by every predicate', value => {
    expect(isActiveCatRunStatus(value)).toBe(false)
    expect(isTerminalCatRunStatus(value)).toBe(false)
    expect(isActiveCatGroupTurnStatus(value)).toBe(false)
  })

  it.each([null, undefined])('nullish %s is rejected by every predicate', value => {
    expect(isActiveCatRunStatus(value)).toBe(false)
    expect(isTerminalCatRunStatus(value)).toBe(false)
    expect(isActiveCatGroupTurnStatus(value)).toBe(false)
  })
})