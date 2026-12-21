import type { PermissionMode } from '@shared/types'

export type PermissionBehavior = 'allow' | 'deny' | 'ask'

export type PermissionRuleSource =
  | 'policySettings'
  | 'session'
  | 'localSettings'
  | 'projectSettings'
  | 'userSettings'
  | 'default'

export interface ParsedRule {
  ruleStr: string
  toolName: string
  specifier?: string
}

export interface ConfiguredRule {
  ruleStr: string
  behavior: PermissionBehavior
  source: PermissionRuleSource
}

export interface EvaluationResult {
  /** Execution stays denied. The interactive user may only review the proposed plan. */
  reviewOnlyPlan?: true
  allowed: boolean
  requiresApproval: boolean
  behavior: PermissionBehavior
  reason?: string
  matchingRule?: ConfiguredRule
}
