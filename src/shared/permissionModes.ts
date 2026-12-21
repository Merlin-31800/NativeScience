/**
 * Phase 1 / WP1: five-tier permission choices and Native capability matrix.
 *
 * Pure module: no Node / Electron / filesystem imports. The host boundary is the
 * only caller in production (wired in wave 2); this file only encodes the
 * mechanism invariants from P0D §2.1-2.3 / §3.2.
 *
 * Decision (P0D §6 D1): `cats` supports the `full-access` choice at the agent
 * capability layer, but the Cats runtime mapping intentionally downgrades it to
 * `workspace_write` (never a true yolo mode): Shell remains denied and writes
 * outside the workspace stay blocked by CATS-004/005/006. The native built-in
 * engine may map `full-access` to `bypass`.
 */

import { z } from 'zod'

/** Canonical five choices, in Orca's order. */
export const PERMISSION_CHOICES = [
  'own',
  'ask',
  'accept-edits',
  'auto',
  'full-access',
] as const

export type PermissionChoice = (typeof PERMISSION_CHOICES)[number]

/** Alias retained for call sites that mirror Orca's `KIe` naming. */
export const KIe = PERMISSION_CHOICES

/** Choices that are not `own`; `own` is always allowed without a flag. */
export const EXPLICIT_PERMISSION_CHOICES = [
  'ask',
  'accept-edits',
  'auto',
  'full-access',
] as const

export type ExplicitPermissionChoice = (typeof EXPLICIT_PERMISSION_CHOICES)[number]

/** Launch schema additionally accepts `"default"` to mean "no turn override". */
export const LAUNCH_PERMISSION_CHOICES = [
  'own',
  'ask',
  'accept-edits',
  'auto',
  'full-access',
  'default',
] as const

export type LaunchPermissionChoice = (typeof LAUNCH_PERMISSION_CHOICES)[number]

/**
 * Native agent capability matrix.
 *
 * `own` and `ask` are supported by every agent (including unregistered ones)
 * and therefore are implicit; entries list the additional choices the agent
 * can accept. `null` would mean completely unsupported, matching Orca's shape.
 *
 * `cats.full-access` is present here but is intentionally mapped to
 * `workspace_write` by the Cats runtime resolver (decision P0D D1).
 */
export interface AgentModeSupport {
  readonly modes: readonly ExplicitPermissionChoice[]
}

export const CATS_FULL_ACCESS_RUNTIME_MODE = 'workspace_write' as const

export const NATIVE_MODE_MATRIX = Object.freeze({
  native: Object.freeze({
    modes: Object.freeze([...EXPLICIT_PERMISSION_CHOICES]),
  }),
  cats: Object.freeze({
    modes: Object.freeze([...EXPLICIT_PERMISSION_CHOICES]),
  }),
}) satisfies Readonly<Record<string, AgentModeSupport | null>>

export type AgentModeMatrix = Readonly<Record<string, AgentModeSupport | null | undefined>>

const ASK_ONLY_MODES: readonly ExplicitPermissionChoice[] = Object.freeze(['ask'])

/** Unknown agents are fail-closed: only `own` and fallback `ask` are available. */
export const UNKNOWN_AGENT_MODE_SUPPORT: AgentModeSupport = Object.freeze({
  modes: ASK_ONLY_MODES,
})

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

export function isPermissionChoice(value: unknown): value is PermissionChoice {
  return typeof value === 'string' && (PERMISSION_CHOICES as readonly string[]).includes(value)
}

export function isExplicitPermissionChoice(value: unknown): value is ExplicitPermissionChoice {
  return (
    typeof value === 'string' &&
    (EXPLICIT_PERMISSION_CHOICES as readonly string[]).includes(value)
  )
}

/** Safe own-property matrix lookup; prototype names never resolve as agents. */
export function getAgentModeSupport(
  agent: unknown,
  matrix: AgentModeMatrix = NATIVE_MODE_MATRIX
): AgentModeSupport | null {
  if (typeof agent !== 'string' || agent.length === 0 || !hasOwn(matrix, agent)) return null
  return matrix[agent] ?? null
}

/**
 * Whether an agent accepts a choice. `own` is always allowed; `ask` is the
 * universal fail-closed fallback (so unknown agents support both).
 */
export function isModeSupported(
  agent: unknown,
  choice: unknown,
  matrix: AgentModeMatrix = NATIVE_MODE_MATRIX
): boolean {
  if (!isPermissionChoice(choice)) return false
  if (choice === 'own' || choice === 'ask') return true
  const support = getAgentModeSupport(agent, matrix)
  return support?.modes.includes(choice) === true
}

export function availableModes(
  agent: unknown,
  matrix: AgentModeMatrix = NATIVE_MODE_MATRIX
): PermissionChoice[] {
  return PERMISSION_CHOICES.filter((choice) => isModeSupported(agent, choice, matrix))
}

/**
 * Downgrade helper: `own` never downgrades; any other unsupported choice
 * falls back to `ask` (never silently escalates to a wider tier).
 */
export function downgradeToAsk(requested: unknown): PermissionChoice {
  return requested === 'own' ? 'own' : 'ask'
}

export type AgentChoiceDowngradeReason =
  | 'agent_does_not_support_mode'
  | 'invalid_requested_mode'

export interface ResolvedAgentChoice {
  readonly requested: PermissionChoice
  readonly effective: PermissionChoice
  readonly downgraded: boolean
  readonly reason?: AgentChoiceDowngradeReason
}

/**
 * Resolve a requested choice for an agent's capability matrix.
 *
 * - `own` always stays `own` (even for unknown agents).
 * - Supported choices stay unchanged.
 * - Unsupported choices downgrade to `ask` with `downgraded: true` and the
 *   canonical reason `agent_does_not_support_mode` so the host can emit one
 *   audit event without spamming.
 * - Runtime invalid input fails closed to `ask`.
 */
export function resolveAgentChoice(
  agent: unknown,
  requested: unknown,
  matrix: AgentModeMatrix = NATIVE_MODE_MATRIX
): ResolvedAgentChoice {
  if (!isPermissionChoice(requested)) {
    return {
      requested: 'ask',
      effective: 'ask',
      downgraded: true,
      reason: 'invalid_requested_mode',
    }
  }
  if (requested === 'own') {
    return { requested, effective: 'own', downgraded: false }
  }
  if (isModeSupported(agent, requested, matrix)) {
    return { requested, effective: requested, downgraded: false }
  }
  return {
    requested,
    effective: downgradeToAsk(requested),
    downgraded: true,
    reason: 'agent_does_not_support_mode',
  }
}

export interface AgentPermissionSettings {
  readonly agentPermissionDefault?: unknown
  readonly agentPermissionOverrides?: Readonly<Record<string, unknown>> | null
}

export interface ResolvedAgentPreference {
  readonly choice: PermissionChoice
  readonly source: 'agent' | 'all'
}

/**
 * Precedence for the agent-wide default:
 *   valid `agentPermissionOverrides[agent]` > valid `agentPermissionDefault` > `own`.
 * Invalid values are ignored (not coerced), mirroring Orca's `zD`.
 */
export function resolveAgentPreference(
  agent: unknown,
  settings?: AgentPermissionSettings | null
): ResolvedAgentPreference {
  const overrides = settings?.agentPermissionOverrides
  if (
    typeof agent === 'string' &&
    agent.length > 0 &&
    overrides !== null &&
    typeof overrides === 'object' &&
    !Array.isArray(overrides) &&
    hasOwn(overrides, agent)
  ) {
    const override = overrides[agent]
    if (isPermissionChoice(override)) {
      return { choice: override, source: 'agent' }
    }
  }
  if (isPermissionChoice(settings?.agentPermissionDefault)) {
    return { choice: settings.agentPermissionDefault, source: 'all' }
  }
  return { choice: 'own', source: 'all' }
}

const MAX_LAUNCH_VALUE_LENGTH = 512
const MAX_LAUNCH_OPTION_KEYS = 32

export const LAUNCH_OPTION_FORBIDDEN_KEYS = Object.freeze([
  '__proto__',
  'constructor',
  'prototype',
  'agentId',
  'model',
  'permissionMode',
] as const)

const FORBIDDEN_LAUNCH_OPTION_KEYS = new Set<string>(LAUNCH_OPTION_FORBIDDEN_KEYS)

const launchStringSchema = z
  .string()
  .min(1)
  .max(MAX_LAUNCH_VALUE_LENGTH)
  .refine((value) => !value.includes('\0'), { message: 'Must not contain NUL' })

const launchOptionKeySchema = launchStringSchema.refine(
  (key) => !FORBIDDEN_LAUNCH_OPTION_KEYS.has(key),
  { message: 'Forbidden option key' }
)

/**
 * Strict launch patch schema (Orca `Rbo` mechanism):
 * - unknown top-level keys are rejected (`.strict()`, no key stripping);
 * - `model`: 1..512 chars, no NUL, nullable;
 * - `options`: at most 32 own keys, each key 1..512/no NUL and not one of the
 *   reserved keys, each value 1..512/no NUL or null;
 * - `permissionMode`: five choices or `"default"`.
 */
export const LaunchPermissionSchema = z
  .object({
    model: launchStringSchema.nullable().optional(),
    options: z
      .record(launchOptionKeySchema, launchStringSchema.nullable())
      .superRefine((value, ctx) => {
        if (Object.keys(value).length > MAX_LAUNCH_OPTION_KEYS) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `At most ${MAX_LAUNCH_OPTION_KEYS} option keys are allowed`,
          })
        }
      })
      .optional(),
    permissionMode: z.enum(LAUNCH_PERMISSION_CHOICES).optional(),
  })
  .strict()

export type LaunchPermission = z.infer<typeof LaunchPermissionSchema>