/**
 * Single source of truth for Cats MCP permission decisions (audit F01).
 *
 * Pure module: no Electron/Node/Python dependencies so both PermissionEngine
 * and CatsPermissionPolicy (and parity tests) evaluate the exact same matrix.
 */

export type CatsMcpPolicyBehavior = 'allow' | 'ask' | 'deny'

export interface CatsMcpPolicyMeta {
  readOnlyHint?: boolean
  readOnly?: boolean
  destructiveHint?: boolean
  destructive?: boolean
}

export interface CatsMcpPolicyInput {
  permissionMode: string
  toolName: string
  meta?: CatsMcpPolicyMeta
  /** undefined = allowlist not configured; Set (including empty) = G3 strict allowlist. */
  allowedMcpToolNames?: ReadonlySet<string>
  /** Catalog read-only subset used by read_only when an allowlist is configured. */
  readOnlyMcpToolNames?: ReadonlySet<string>
  /** PermissionEngine dynamic plan-mode allowlist; never passed by CatsPermissionPolicy. */
  dynamicPlanAllowed?: boolean
}

export interface CatsMcpPolicyResult {
  behavior: CatsMcpPolicyBehavior
  allowed: boolean
  requiresApproval: boolean
  reason: string
}

const VALID_PERMISSION_MODES: ReadonlySet<string> = new Set([
  'read_only',
  'controlled',
  'workspace_write',
])

function deny(reason: string): CatsMcpPolicyResult {
  return { behavior: 'deny', allowed: false, requiresApproval: false, reason }
}

function allow(reason: string): CatsMcpPolicyResult {
  return { behavior: 'allow', allowed: true, requiresApproval: false, reason }
}

function ask(reason: string): CatsMcpPolicyResult {
  return { behavior: 'ask', allowed: true, requiresApproval: true, reason }
}

export function evaluateCatsMcpPolicy(input: CatsMcpPolicyInput): CatsMcpPolicyResult {
  const mode = typeof input.permissionMode === 'string' ? input.permissionMode.trim() : ''
  const toolName = typeof input.toolName === 'string' ? input.toolName : ''

  if (!VALID_PERMISSION_MODES.has(mode)) {
    return deny(`unsupported permission_mode: ${mode || '(empty)'}`)
  }

  const readOnly =
    input.meta?.readOnlyHint === true ||
    (input.meta?.readOnlyHint === undefined && input.meta?.readOnly === true)

  // G3/T5 strict allowlist matrix. An empty Set is explicit deny-all; never ask
  // for tools outside the allowlist.
  if (input.allowedMcpToolNames !== undefined) {
    if (!input.allowedMcpToolNames.has(toolName)) {
      return deny(
        `MCP tool "${toolName}" is not in the active Cats MCP allowlist (fail-closed)`
      )
    }
    if (mode === 'read_only') {
      if (input.readOnlyMcpToolNames?.has(toolName)) {
        return allow(
          `MCP tool "${toolName}" is allowlisted and catalog read-only; allowed in Cats read_only mode`
        )
      }
      return deny(
        `MCP tool "${toolName}" is not catalog read-only; read_only mode only allows catalog read-only allowlisted MCP tools`
      )
    }
    return ask(`MCP tool "${toolName}" requires approval in Cats ${mode} mode`)
  }

  // Legacy/no-allowlist matrix (PermissionEngine plan mode and direct policy checks).
  if (input.dynamicPlanAllowed === true) {
    return allow(`MCP tool "${toolName}" is dynamically allowed in plan mode`)
  }
  if (mode === 'read_only') {
    if (readOnly) {
      return allow(`MCP tool "${toolName}" is marked read-only and allowed in Cats read_only mode`)
    }
    return deny(`MCP tool "${toolName}" is denied in Cats read_only mode`)
  }
  if (readOnly) {
    return allow(`MCP tool "${toolName}" is marked read-only and allowed in Cats ${mode} mode`)
  }
  // workspace_write no longer auto-allows destructiveHint=false: every
  // non-read-only MCP invocation requires per-call approval.
  return ask(`MCP tool "${toolName}" requires approval in Cats ${mode} mode`)
}