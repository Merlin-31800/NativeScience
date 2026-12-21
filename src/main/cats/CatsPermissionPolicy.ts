/**
 * Cats Permission Policy (Phase 2, Slice P2-4b).
 *
 * Enforces the Cats fail-closed tool permission matrix in the Electron main
 * process. MCP decisions are delegated to the shared evaluateCatsMcpPolicy
 * matrix (audit F01) so CatsPermissionPolicy and PermissionEngine cannot drift.
 * - read_only:       read-only tools -> allow; write/delete/shell/git-mutation/config/unknown -> deny
 * - controlled:      read-only tools -> allow; write_file/edit_file/delete_file -> require_approval
 * - workspace_write: read-only/write_file/edit_file -> allow; delete_file -> require_approval
 * - shell / git push / external / config / unknown -> deny across all modes.
 */

import { evaluateCatsMcpPolicy, type CatsMcpPolicyMeta } from '../../shared/catsMcpPolicy'

export type CatsPermissionMode = 'read_only' | 'controlled' | 'workspace_write'

export type CatsReadOnlyToolId = 'read_file' | 'list_dir' | 'search_files' | 'git_status'

export type CatsWriteToolId = 'write_file' | 'edit_file'

export type CatsDeleteToolId = 'delete_file'

export type CatsInteractiveToolId = 'AskUserQuestion'

export interface CatsToolRequest {
  request_id: string
  run_id: string
  cat_id: string
  tool_call_id?: string
  workspace_path?: string
  workspace_binding_id?: string
  permission_mode: string
  tool_id: string
  arguments: Record<string, unknown>
  deadline: string | number
  idempotency_key?: string
}

export type CatsToolResultStatus = 'ok' | 'denied' | 'error'

export interface CatsToolError {
  code: string
  message: string
}

export interface CatsToolResult {
  request_id: string
  status: CatsToolResultStatus
  result?: unknown
  error?: CatsToolError
  audit_id: string
}

export interface CatsPolicyDecision {
  allowed: boolean
  requiresApproval?: boolean
  code?: 'permission_denied' | 'unknown_tool'
  reason?: string
}

export type CatsMcpToolPolicyMeta = CatsMcpPolicyMeta

export const READ_ONLY_TOOL_IDS: ReadonlySet<string> = new Set<CatsReadOnlyToolId>([
  'read_file',
  'list_dir',
  'search_files',
  'git_status',
])

export const WRITE_TOOL_IDS: ReadonlySet<string> = new Set<CatsWriteToolId>([
  'write_file',
  'edit_file',
])

export const DELETE_TOOL_IDS: ReadonlySet<string> = new Set<CatsDeleteToolId>([
  'delete_file',
])

/** 受控内置交互工具：只读、无文件系统副作用，但每次调用必须由用户明确回答/审批。 */
export const CONTROLLED_INTERACTIVE_TOOL_IDS: ReadonlySet<string> = new Set<CatsInteractiveToolId>([
  'AskUserQuestion',
])

const VALID_PERMISSION_MODES: ReadonlySet<string> = new Set<CatsPermissionMode>([
  'read_only',
  'controlled',
  'workspace_write',
])

const PRIVILEGED_TOOL_IDS: ReadonlySet<string> = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'remove_file',
  'mkdir',
  'move_file',
  'rename_file',
  'run_command',
  'shell',
  'exec',
  'bash',
  'powershell',
  'git_commit',
  'git_push',
  'git_checkout',
  'git_reset',
  'git_merge',
  'http_request',
  'fetch_url',
  'web_fetch',
  'write_config',
  'update_config',
  'install_package',
])

export class CatsPermissionPolicy {
  evaluate(
    permissionMode: unknown,
    toolId: unknown,
    mcpMeta?: CatsMcpToolPolicyMeta
  ): CatsPolicyDecision {
    const mode = typeof permissionMode === 'string' ? permissionMode.trim() : ''
    if (!VALID_PERMISSION_MODES.has(mode)) {
      return {
        allowed: false,
        code: 'permission_denied',
        reason: `unsupported permission_mode: ${mode || '(empty)'}`,
      }
    }

    const tool = typeof toolId === 'string' ? toolId.trim() : ''
    if (!tool) {
      return {
        allowed: false,
        code: 'unknown_tool',
        reason: 'tool_id is required',
      }
    }

    if (tool.startsWith('mcp__')) {
      if (!mcpMeta) {
        return {
          allowed: false,
          code: 'unknown_tool',
          reason: `MCP tool '${tool}' requires verified tool metadata`,
        }
      }
      return this.evaluateMcp(mode, mcpMeta, tool)
    }

    if (READ_ONLY_TOOL_IDS.has(tool)) {
      return { allowed: true }
    }

    if (CONTROLLED_INTERACTIVE_TOOL_IDS.has(tool)) {
      return { allowed: true, requiresApproval: true }
    }

    if (WRITE_TOOL_IDS.has(tool)) {
      if (mode === 'workspace_write') {
        return { allowed: true }
      }
      if (mode === 'controlled') {
        return {
          allowed: false,
          requiresApproval: true,
          code: 'permission_denied',
          reason: `tool '${tool}' requires user approval in controlled mode`,
        }
      }
      return {
        allowed: false,
        code: 'permission_denied',
        reason: `tool '${tool}' is not permitted in ${mode}`,
      }
    }

    if (DELETE_TOOL_IDS.has(tool)) {
      if (mode === 'controlled' || mode === 'workspace_write') {
        return {
          allowed: false,
          requiresApproval: true,
          code: 'permission_denied',
          reason: `tool '${tool}' requires user approval in ${mode} mode`,
        }
      }
      return {
        allowed: false,
        code: 'permission_denied',
        reason: `tool '${tool}' is not permitted in ${mode}`,
      }
    }

    if (
      PRIVILEGED_TOOL_IDS.has(tool) ||
      tool.startsWith('write_') ||
      tool.startsWith('delete_') ||
      tool.startsWith('shell_') ||
      tool.startsWith('exec_') ||
      tool.startsWith('git_push') ||
      tool.startsWith('git_commit') ||
      tool.startsWith('config_')
    ) {
      return {
        allowed: false,
        code: 'permission_denied',
        reason: `tool '${tool}' is not permitted in ${mode}`,
      }
    }

    return {
      allowed: false,
      code: 'unknown_tool',
      reason: `unknown tool '${tool}'`,
    }
  }

  /**
   * MCP tool matrix (annotations come from the connected server's tools/list).
   * Delegates to the shared evaluateCatsMcpPolicy matrix (audit F01):
   * - readOnlyHint=true (or readOnly fallback): allow in every mode
   * - read_only: deny all non-read-only MCP tools (no approval path)
   * - controlled / workspace_write: every non-read-only MCP invocation requires
   *   per-call Needs You approval. workspace_write no longer auto-allows
   *   destructiveHint=false tools.
   */
  evaluateMcp(
    permissionMode: unknown,
    meta: CatsMcpToolPolicyMeta | undefined,
    toolName = 'mcp__tool'
  ): CatsPolicyDecision {
    const mode = typeof permissionMode === 'string' ? permissionMode.trim() : ''
    const result = evaluateCatsMcpPolicy({
      permissionMode: mode,
      toolName,
      meta,
    })
    if (result.behavior === 'allow') {
      return { allowed: true }
    }
    if (result.behavior === 'ask') {
      // Preserve CatsPolicyDecision's historical shape: approval still uses
      // allowed:false + requiresApproval:true so CatsToolBroker enters its
      // approval branch (`!allowed && !requiresApproval` stays false).
      return {
        allowed: false,
        requiresApproval: true,
        code: 'permission_denied',
        reason: result.reason,
      }
    }
    return {
      allowed: false,
      code: 'permission_denied',
      reason: result.reason,
    }
  }
}
