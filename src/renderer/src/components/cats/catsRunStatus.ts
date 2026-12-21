import type { CatRunStatus } from '../../services/catsApi'
import type { GroupTurnStatus } from '@shared/catsRelay'

/**
 * Shared Cats run/turn lifecycle predicates for renderer components.
 *
 * Keep the two status domains separate: a single-Cat run uses `CatRunStatus`
 * (`queued`/`claimed`/`running`/`cancel_requested` -> terminal states), while a
 * group relay turn uses `GroupTurnStatus` (`pending`/`running` are active).
 * Predicates intentionally perform exact, case-sensitive matching and return
 * `false` for unknown/nullish input, preserving the previous component logic.
 */
export const ACTIVE_RUN_STATUSES: ReadonlySet<CatRunStatus> = new Set<CatRunStatus>([
  'queued',
  'claimed',
  'running',
  'cancel_requested',
])

export const TERMINAL_RUN_STATUSES: ReadonlySet<CatRunStatus> = new Set<CatRunStatus>([
  'completed',
  'failed',
  'interrupted',
  'cancelled',
])

export const ACTIVE_GROUP_TURN_STATUSES: ReadonlySet<GroupTurnStatus> = new Set<GroupTurnStatus>([
  'pending',
  'running',
])

function statusInSet<T extends string>(status: unknown, statuses: ReadonlySet<T>): boolean {
  return typeof status === 'string' && statuses.has(status as T)
}

export function isActiveCatRunStatus(status: unknown): boolean {
  return statusInSet(status, ACTIVE_RUN_STATUSES)
}

export function isTerminalCatRunStatus(status: unknown): boolean {
  return statusInSet(status, TERMINAL_RUN_STATUSES)
}

export function isActiveCatGroupTurnStatus(status: unknown): boolean {
  return statusInSet(status, ACTIVE_GROUP_TURN_STATUSES)
}