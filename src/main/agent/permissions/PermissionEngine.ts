import type { PermissionMode } from '@shared/types'
import type { CatsPermissionMode } from '../../cats/CatsPermissionPolicy'
import { CATS_MAIL_TOOL_NAMES } from '../../cats/CatsMailTools'
import { CATS_CONNECTOR_TOOL_NAMES } from '../../cats/CatsConnectorTools'
import { CATS_COLLAB_ALL_TOOL_NAMES, CATS_ITEMS_TOOL_NAMES } from '../../cats/CatsCollabTools'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  matchesPermissionRule,
  parsePermissionRule
} from './ruleParser'
import {
  assessPatchSafety,
  evaluateCommand,
  isDangerousCommand,
  loadPrefixRules,
  normalizeApprovalPolicy,
  normalizeSandboxMode,
  buildFileSystemSandboxPolicy,
  rulesFilePath,
  type AskForApproval,
  type SandboxMode,
} from './codexPolicy'
import { findBashWriteViolation, findCommandOutsideWrite } from './readonlyGate'
import {
  evaluateCatsMcpPolicy,
  type CatsMcpPolicyMeta,
} from '../../../shared/catsMcpPolicy'
import type {
  ConfiguredRule,
  EvaluationResult,
  PermissionRuleSource
} from './types'

export const READ_ONLY_TOOLS = new Set([
  // R5 cc 命名（正名）+ 旧名（别名兼容期双覆盖）
  'Read',
  'view_file',
  'read_file',
  'cat',
  'Glob',
  'Grep',
  'GlobTool',
  'GrepTool',
  'LS',
  'list_directory',
  'list_dir',
  'ls',
  'dir',
  'find_files',
  'search_text',
  'TodoWrite',
  'TodoRead',
  'TaskCreate',
  'TaskGet',
  'TaskUpdate',
  'TaskList',
  'grep_search',
  'grep',
  'find_by_name',
  'glob',
  'read_url_content',
  'search_web',
  'docx_read_revisions',
  // R8 wordTools（GenOffice 目录；读类并发安全）
  'docx_get_context',
  'docx_read_blocks',
  'docx_read_comments',
  'docx_read_notes',
  'docx_list_styles',
  'docx_image_search',
  'docx_generate_image',
  'WebFetch',
  'WebSearch',
  // Read-only browser task (write mode is rejected by the tool itself;
  // browser_plan/browser_execute_plan are separate tools and still gated).
  'browser_task',
  'browser',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'Skill',
  'BackgroundTaskList',
  'BackgroundTaskOutput',
  // R9 多代理协调面:委托类工具本身无副作用(子代理内部工具照常过闸,
  // 与 Claude Code Task / Codex spawn 语义一致),ask/plan 模式放行;
  // 子代理工具集仍被 SUBAGENT_EXCLUDED_TOOLS 结构性剔除,不会递归。
  'Agent',
  'spawn_agent',
  'send_message',
  'wait_agent',
  'interrupt_agent',
  'close_agent',
  'list_agents'
])

export const EDIT_TOOLS = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'write_to_file',
  'replace_file_content',
  'edit',
  'write_file',
  'create_file',
  'edit_file',
  'str_replace',
  'docx_apply_ops',
  'docx_create',
  // R8 wordTools（GenOffice 目录；写类）
  'docx_insert_content',
  'docx_replace_blocks',
  'docx_replace_selection',
  'docx_accept_changes',
  'docx_reject_changes',
  'docx_reply_comment',
  'docx_resolve_comment',
  'docx_add_comment',
  'docx_delete_comment',
  'docx_insert_footnote',
  'docx_insert_endnote',
  'docx_delete_note',
  'docx_insert_chart',
  'docx_edit_chart',
  'docx_set_header_footer',
  'docx_set_page_setup',
  'docx_insert_section_break',
  'docx_define_style',
  'docx_set_watermark',
  'docx_insert_text_box',
  'docx_insert_picture',
  'docx_insert_image',
  'docx_write_document',
  // R6
  'NotebookEdit',
  'BackgroundTaskCreate',
  'BackgroundTaskStop'
])

/**
 * Built-in sensitive-file policy (write-only). Matches the basename anywhere
 * in the path so `.env.local`, `prod.env`, `credentials.json` etc. are covered.
 * Read stays allowed — agents legitimately inspect these files; only mutation
 * asks. Bypass mode still skips it (the mode's contract is zero prompts).
 */
const SENSITIVE_WRITE_PATTERN = /(^|[\\/])(\.env[^\\/]*|credentials[^\\/]*|\.npmrc|id_rsa[^\\/]*|id_ed25519[^\\/]*)$/i

/** Codex 决策矩阵中按命令工具处理的工具名集合。 */
// P1-2：必须覆盖 commandTool 注册别名全集（含 sh——getTool 按别名精确解析可真实执行）
// P1-2+N1：必须覆盖全部可执行命令的工具名——commandTool 别名全集 + TaskCreate 后台任务（taskTools.ts:123
// 别名 task_create/run_in_background；args.command 满足 1.3 命令分支契约；spawn 前经同一 PermissionEngine 判定）
const COMMAND_TOOL_NAMES = new Set(['run_command', 'Bash', 'bash', 'powershell', 'PowerShell', 'exec', 'sh', 'TaskCreate', 'task_create', 'run_in_background'])

const CATS_DELETE_TOOLS = new Set(['delete_file', 'remove_file'])
const CATS_AUTOMATION_TOOL_NAMES = new Set([
  'create_automation',
  'list_automations',
  'toggle_automation',
])
const CATS_OUTBOUND_CONNECTOR_TOOL_NAMES = new Set([
  'send_feishu_message',
  'send_qq_email',
])

const WORKSPACE_FS_READ_TOOLS = new Set([
  'Read', 'view_file', 'read_file', 'cat',
  'Glob', 'Grep', 'GlobTool', 'GrepTool',
  'LS', 'list_directory', 'list_dir', 'ls', 'dir',
  'find_files', 'search_text', 'grep_search', 'grep', 'find_by_name', 'glob',
  'view_image', 'search_files', 'git_status',
  'mkdir', 'move_file', 'rename_file',
  'git_commit', 'git_push', 'git_checkout', 'git_reset', 'git_merge',
])

// CATS-005: filesystem read/search tools whose target paths must stay inside
// the Cats bound workspace. Only enforced when catsPermissionMode is active.
const CATS_WORKSPACE_READ_TOOLS = new Set([
  'Read', 'view_file', 'read_file', 'cat',
  'LS', 'list_directory', 'list_dir', 'ls', 'dir',
  'Glob', 'GlobTool', 'glob', 'find_files', 'find_by_name',
  'Grep', 'GrepTool', 'grep', 'grep_search', 'search_text',
  'search_files',
])
const CATS_READ_ONLY_COLLAB_TOOLS = new Set([
  'list_cat_mail',
  'list_my_handoff_items',
  'todo_get',
  // P2-D / Wave 5A: explicit read-only whitelist for the 14 Items tools.
  'items_list',
  'items_show',
])
/** White-list classification: every other items_* tool is state-changing. */
export const CATS_ITEMS_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'items_list',
  'items_show',
])
const CATS_ITEMS_TOOL_SET: ReadonlySet<string> = new Set(CATS_ITEMS_TOOL_NAMES)

function resolveRealPathBestEffort(targetPath: string): string {
  let current = path.resolve(targetPath)
  const suffix: string[] = []
  for (let i = 0; i < 128; i++) {
    try {
      const real = fs.realpathSync.native
        ? fs.realpathSync.native(current)
        : fs.realpathSync(current)
      return suffix.length ? path.join(real, ...suffix.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(targetPath)
      suffix.push(path.basename(current))
      current = parent
    }
  }
  return path.resolve(targetPath)
}

function normalizeForPathCompare(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function hasUnresolvableSymlinkComponent(targetPath: string): boolean {
  let current = path.resolve(targetPath)
  const root = path.parse(current).root
  for (let i = 0; i < 128; i++) {
    try {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink()) {
        try {
          fs.realpathSync.native ? fs.realpathSync.native(current) : fs.realpathSync(current)
        } catch {
          // A dangling/looping symlink or junction cannot be proven inside the root.
          return true
        }
      }
    } catch {
      // Nonexistent path (e.g. a new file); keep checking ancestors for dangling links.
    }
    if (current === root) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return false
}

function isPathWithinWorkspaceRoot(targetPath: string, workspaceRoot: string): boolean {
  if (!targetPath || !workspaceRoot) return false
  if (targetPath.includes('\0') || workspaceRoot.includes('\0')) return false
  if (
    hasUnresolvableSymlinkComponent(targetPath) ||
    hasUnresolvableSymlinkComponent(workspaceRoot)
  ) {
    return false
  }
  const realRoot = resolveRealPathBestEffort(workspaceRoot)
  const realTarget = resolveRealPathBestEffort(targetPath)
  const rel = path.relative(
    normalizeForPathCompare(realRoot),
    normalizeForPathCompare(realTarget)
  )
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

const CATS_WRITE_TARGET_KEYS = [
  'file_path',
  'filePath',
  'TargetFile',
  'AbsolutePath',
  'notebook_path',
  'notebookPath',
  'path',
  'output_path',
  'outputPath',
  'input_path',
  'inputPath',
]

function collectCatsWriteTargets(args: Record<string, unknown>): string[] {
  const targets: string[] = []
  for (const key of CATS_WRITE_TARGET_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) targets.push(value.trim())
  }
  return targets
}

function absoluteGlobPrefix(pattern: string): string | null {
  const trimmed = pattern.trim()
  if (!trimmed) return null
  const isAbsolutePattern =
    path.isAbsolute(trimmed) ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('\\\\')
  if (!isAbsolutePattern) return null
  const wildcardIndex = trimmed.search(/[*?\[{]/)
  const prefix = wildcardIndex >= 0 ? trimmed.slice(0, wildcardIndex) : trimmed
  if (!prefix) return path.parse(trimmed).root || trimmed
  return prefix
}

function collectCatsReadTargets(
  toolName: string,
  args: Record<string, unknown>
): string[] {
  const targets: string[] = []
  for (const key of [
    'file_path',
    'filePath',
    'TargetFile',
    'AbsolutePath',
    'target_file',
    'targetFile',
    'path',
    'dirPath',
    'dir_path',
    'dir',
    'directory',
    'folder',
    'searchPath',
  ]) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) targets.push(value.trim())
  }
  if (typeof args.pattern === 'string') {
    const prefix = absoluteGlobPrefix(args.pattern)
    if (prefix) targets.push(prefix)
  }
  return targets
}

function isWorkspaceOrCommandTool(toolName: string): boolean {
  return (
    COMMAND_TOOL_NAMES.has(toolName) ||
    EDIT_TOOLS.has(toolName) ||
    CATS_DELETE_TOOLS.has(toolName) ||
    WORKSPACE_FS_READ_TOOLS.has(toolName) ||
    toolName.startsWith('git_') ||
    toolName.startsWith('docx_')
  )
}

export function isSensitiveWriteTarget(
  toolName: string,
  args: Record<string, unknown>
): boolean {
  if (!EDIT_TOOLS.has(toolName)) return false
  // 参数名有两套：Write/Edit 用 snake_case 的 file_path，旧工具用 filePath 等；
  // 漏掉任一写法都会让敏感文件写入被静默放行。
  const target = (args.file_path ||
    args.filePath ||
    args.TargetFile ||
    args.AbsolutePath ||
    args.path) as string | undefined
  if (!target || typeof target !== 'string') return false
  return SENSITIVE_WRITE_PATTERN.test(target)
}

export interface PermissionEngineOptions {
  rules?: ConfiguredRule[]
  /**
   * Codex 权限配置（对齐 AskForApproval × SandboxMode 二维模型）。设置后命令/写/
   * MCP 工具走 Codex 决策矩阵；未设置时回退旧模式默认（兼容期）。
   */
  codex?: {
    approvalPolicy: AskForApproval | string
    sandboxMode: SandboxMode | string
    writableRoots?: string[]
  }
  toolAllowlist?: ReadonlySet<string> | string[]
  catsPermissionMode?: CatsPermissionMode
  /** accept-edits session switch: auto-allow EDIT_TOOLS inside the bound workspace only. */
  editAutoApprove?: boolean
  workspaceContext?: 'none' | 'bound'
  /**
   * G3 (T5): Cats MCP/skill allowlists. All optional: undefined preserves legacy
   * behavior (including non-Cats and older tests); an empty Set means deny-all
   * for MCP (or all Skill calls when allowedSkills is empty).
   */
  allowedMcpToolNames?: ReadonlySet<string>
  readOnlyMcpToolNames?: ReadonlySet<string>
  allowedSkills?: ReadonlySet<string>
}

export class PermissionEngine {
  private rules: ConfiguredRule[] = []
  /**
   * 只读会话硬门（自动化「只读」任务）：true 时 evaluate() 在 deny 规则后立即执行
   * 只读判定——写类工具与不可证只读的命令 fail-closed 拒绝。能力维度，与审批正交。
   */
  private sessionReadOnly = false
  /** 只读会话额外拒绝的工具：委托/技能/计划类——子代理引擎不继承本闸门，fail-closed 关闭 */
  private static readonly READONLY_SESSION_DENIED_TOOLS = new Set([
    'Agent', 'spawn_agent', 'send_message', 'wait_agent', 'interrupt_agent', 'close_agent',
    'list_agents', 'Skill', 'EnterPlanMode', 'ExitPlanMode'
  ])
  /**
   * cron 会话闸门（A7/AUTO-004）：无人值守会话禁操自动化注册表生命周期，压过 bypass
   * 与显式 allow 规则（与只读硬门同级 fail-closed）；交互会话不设置本上下文，行为不变。
   * 必须同时含正名与全部别名——query.ts 的权限评估用模型原样工具名，别名不经注册表归一化。
   */
  private sessionCronContext = false
  /**
   * accept-edits 会话级开关（Wave 5A）：仅对 EDIT_TOOLS 且全部写入目标 realpath
   * 位于绑定工作区内时自动 allow；工作区外、删除、命令、MCP 写、未知工具一律
   * 回落到既有 Cats 档位策略（controlled ask / read_only deny），绝不放宽。
   */
  private sessionEditAutoApprove = false
  public static readonly CRON_REGISTRY_LIFECYCLE_TOOLS = new Set([
    'CronCreate', 'cron_create', 'schedule_cron',
    'CronUpdate', 'cron_update',
    'CronDelete', 'cron_delete',
  ])
  /** 注册表只读工具（A8）：只读档可读。不进 READ_ONLY_TOOLS——那会顺带改变交互 ask/plan 档行为 */
  public static readonly CRON_REGISTRY_READ_TOOLS = new Set(['CronList', 'cron_list'])
  /**
   * plan 模式动态放行集合（R7：MCP 工具连接时注入）。
   * 放行基准对齐上游参考实现：非破坏性 MCP 工具（readOnlyHint 或无 destructiveHint）
   * 在 plan 模式可用；destructiveHint 工具仍拒绝。
   */
  private dynamicPlanAllowedTools: Set<string> = new Set()

  /** Codex 二维权限配置（AskForApproval × SandboxMode）；未配置走旧模式默认。 */
  private codex?: {
    approvalPolicy: AskForApproval
    sandboxMode: SandboxMode
    writableRoots: string[]
  }
  private workspaceRoot = ''
  /** AUTO-005：cron allow 档写入边界根集（null=无边界，交互会话恒为 null） */
  private sessionCronWriteBoundary: string[] | null = null
  private toolAllowlist?: ReadonlySet<string>
  private catsPermissionMode?: CatsPermissionMode
  private workspaceContext: 'none' | 'bound' = 'bound'
  // G3 (T5): Cats path allowlists. `undefined` = legacy behavior; empty Set = deny-all.
  private allowedMcpToolNames?: ReadonlySet<string>
  private readOnlyMcpToolNames?: ReadonlySet<string>
  private allowedSkills?: ReadonlySet<string>

  public setToolAllowlist(allowlist?: ReadonlySet<string> | string[]): void {
    if (!allowlist) {
      this.toolAllowlist = undefined
    } else if (Array.isArray(allowlist)) {
      this.toolAllowlist = new Set(allowlist)
    } else {
      this.toolAllowlist = allowlist
    }
  }

  /** Current effective tool allowlist (also used by ToolSearchTool filtering). */
  public getToolAllowlist(): ReadonlySet<string> | undefined {
    return this.toolAllowlist
  }

  public setCatsPermissionMode(mode?: CatsPermissionMode): void {
    this.catsPermissionMode = mode
  }

  /** G3: set effective Cats MCP allowlist + catalog read-only subset. */
  public setAllowedMcpTools(
    allowedMcpToolNames?: ReadonlySet<string>,
    readOnlyMcpToolNames?: ReadonlySet<string>
  ): void {
    this.allowedMcpToolNames = allowedMcpToolNames ? new Set(allowedMcpToolNames) : undefined
    this.readOnlyMcpToolNames = readOnlyMcpToolNames ? new Set(readOnlyMcpToolNames) : undefined
  }

  /** G3: set allowed skill names (exact literal matching). */
  public setAllowedSkills(allowedSkills?: ReadonlySet<string>): void {
    this.allowedSkills = allowedSkills ? new Set(allowedSkills) : undefined
  }

  public getAllowedMcpToolNames(): ReadonlySet<string> | undefined {
    return this.allowedMcpToolNames
  }

  public getReadOnlyMcpToolNames(): ReadonlySet<string> | undefined {
    return this.readOnlyMcpToolNames
  }

  public getAllowedSkills(): ReadonlySet<string> | undefined {
    return this.allowedSkills
  }

  public setWorkspaceContext(ctx: 'none' | 'bound'): void {
    this.workspaceContext = ctx
  }

  /** 只读会话硬门开关（能力维度；由 host 为「只读」自动化任务回合设置） */
  public setSessionReadOnly(v: boolean): void {
    this.sessionReadOnly = v
  }

  /** cron 会话闸门开关（A7；由 host 为无人值守 cron-* 会话回合设置，回合结束清除） */
  public setSessionCronContext(v: boolean): void {
    this.sessionCronContext = v
  }

  /**
   * accept-edits 会话级开关（Wave 5A）：仅影响 evaluateCatsPolicy 的 EDIT_TOOLS
   * 分支；不改变 step 0/1/1.1 顺序，不影响 normalizePermissionMode。
   */
  public setSessionEditAutoApprove(v: boolean): void {
    this.sessionEditAutoApprove = v === true
  }

  public isSessionEditAutoApprove(): boolean {
    return this.sessionEditAutoApprove
  }

  /**
   * cron allow 档写入边界（AUTO-005；由 host 为无人值守「允许修改」任务回合下发根集：
   * [工作区, 产出目录?]，回合结束清除传 null）。设置后 evaluate 1.3 步把文件工具与
   * 命令直接写目标限定在根集内，压过 bypass 与显式 allow 规则；交互会话不设置，行为不变。
   */
  public setSessionCronWriteBoundary(roots: string[] | null): void {
    this.sessionCronWriteBoundary = roots && roots.length ? roots.filter(Boolean).map((r) => path.resolve(r)) : null
  }

  /**
   * AUTO-005 路径判定：归一化语义与 SandboxGuard 一致（resolve 吸收 ../ 与相对路径
   * [相对工作区解析]、Windows 大小写不敏感、正反斜杠等价、前缀+分隔符防前缀误命中）。
   * 系统临时目录计入有效根集（主流沙箱语义，npm/git 等工具链的临时文件所需）。
   */
  private isOutsideCronWriteRoots(rawPath: string): boolean {
    const norm = (p: string): string => {
      const resolved = path.isAbsolute(p) ? path.resolve(p) : path.resolve(this.workspaceRoot || process.cwd(), p)
      const lowered = process.platform === 'win32' ? resolved.toLowerCase() : resolved
      return lowered.replace(/\\/g, '/')
    }
    const target = norm(rawPath)
    const roots = [...(this.sessionCronWriteBoundary ?? []), os.tmpdir()].map(norm)
    return !roots.some((r) => target === r || target.startsWith(r + '/'))
  }

  constructor(options?: PermissionEngineOptions) {
    if (options?.rules) {
      this.rules = [...options.rules]
    }
    if (options?.codex) {
      this.setCodexPolicy(options.codex)
    }
    if (options?.toolAllowlist) {
      this.setToolAllowlist(options.toolAllowlist)
    }
    if (options?.catsPermissionMode) {
      this.catsPermissionMode = options.catsPermissionMode
    }
    if (options?.editAutoApprove === true) {
      this.sessionEditAutoApprove = true
    }
    if (options?.workspaceContext) {
      this.workspaceContext = options.workspaceContext
    }
    if (options?.allowedMcpToolNames !== undefined) {
      this.allowedMcpToolNames = new Set(options.allowedMcpToolNames)
    }
    if (options?.readOnlyMcpToolNames !== undefined) {
      this.readOnlyMcpToolNames = new Set(options.readOnlyMcpToolNames)
    }
    if (options?.allowedSkills !== undefined) {
      this.allowedSkills = new Set(options.allowedSkills)
    }
  }

  /** 注入 workspace（execpolicy 规则文件与 FS 策略的相对根）；由 AgentEngine 装配时调用。 */
  public setWorkspaceRoot(workspaceRoot: string): void {
    this.workspaceRoot = workspaceRoot
    if (this.codex) this.setCodexPolicy(this.codex)
  }

  public setCodexPolicy(config: {
    approvalPolicy: AskForApproval | string
    sandboxMode: SandboxMode | string
    writableRoots?: string[]
  }): void {
    this.codex = {
      approvalPolicy: normalizeApprovalPolicy(config.approvalPolicy),
      sandboxMode: normalizeSandboxMode(config.sandboxMode),
      writableRoots: config.writableRoots ?? [],
    }
  }

  public hasCodexPolicy(): boolean {
    return this.codex !== undefined
  }

  public getCodexPolicy() {
    return this.codex
      ? {
          approvalPolicy: this.codex.approvalPolicy,
          sandboxMode: this.codex.sandboxMode,
          writableRoots: [...this.codex.writableRoots],
        }
      : undefined
  }

  public setDynamicPlanAllowedTools(tools: Set<string>): void {
    this.dynamicPlanAllowedTools = tools
  }

  public isDynamicPlanAllowed(toolName: string): boolean {
    return this.dynamicPlanAllowedTools.has(toolName)
  }

  public addRule(rule: ConfiguredRule): void {
    // Avoid duplicate identical rules
    this.rules = this.rules.filter(
      (r) => !(r.ruleStr === rule.ruleStr && r.source === rule.source)
    )
    this.rules.push(rule)
  }

  public removeRule(ruleStr: string, source?: PermissionRuleSource): void {
    this.rules = this.rules.filter((r) => {
      if (r.ruleStr !== ruleStr) return true
      if (source && r.source !== source) return true
      return false
    })
  }

  public getRules(): ConfiguredRule[] {
    return [...this.rules]
  }

  /**
   * Evaluates permission for a specific tool call against configured rules and active permissionMode.
   */
  public evaluate(
    toolName: string,
    args: Record<string, unknown>,
    mode: PermissionMode = 'ask',
    options?: { mcpMeta?: CatsMcpPolicyMeta }
  ): EvaluationResult {
    // 0. Layer 2 fail-closed allowlist guard
    if (this.toolAllowlist && !this.toolAllowlist.has(toolName)) {
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: `Tool "${toolName}" is not in the active tool allowlist (fail-closed)`
      }
    }

    // 0.05 Cats Mail tools are structurally Cats-only: Native chats must fail closed even if bundled.
    if ((CATS_MAIL_TOOL_NAMES as readonly string[]).includes(toolName) && !this.catsPermissionMode) {
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: `Tool "${toolName}" is only available in Cats sessions (fail-closed)`
      }
    }

    // 0.06 Cats connector/automation tools are structurally Cats-only as well.
    if ((CATS_CONNECTOR_TOOL_NAMES as readonly string[]).includes(toolName) && !this.catsPermissionMode) {
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: `Tool "${toolName}" is only available in Cats sessions (fail-closed)`
      }
    }

    // 0.07 G3 Cats collaboration tools (mail/handoff/cat_todo_write) are strictly Cats-only.
    // R2: cat_todo_write is intentionally namespaced so Native TodoWrite alias todo_write is untouched.
    if ((CATS_COLLAB_ALL_TOOL_NAMES as readonly string[]).includes(toolName) && !this.catsPermissionMode) {
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: `Tool "${toolName}" is only available in Cats sessions (fail-closed)`
      }
    }

    // 0.1 Unbound workspace guard: deny workspace/filesystem/Bash tools when workspaceContext === 'none'
    if (this.workspaceContext === 'none' && isWorkspaceOrCommandTool(toolName)) {
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: `Tool "${toolName}" is denied when workspaceContext is 'none'`
      }
    }

    // 1. Check for matching 'deny' rules across all levels (fail-closed model: deny wins!)
    for (const rule of this.rules) {
      if (rule.behavior === 'deny') {
        const parsed = parsePermissionRule(rule.ruleStr)
        // Plan submissions pass through their canonical name. A policy
        // denying its wire alias must still win before offering a review.
        if (matchesPermissionRule(parsed, toolName, args) ||
          (toolName === 'ExitPlanMode' && matchesPermissionRule(parsed, 'exit_plan_mode', args))) {
          return {
            allowed: false,
            requiresApproval: false,
            behavior: 'deny',
            reason: `Tool execution denied by policy: ${rule.ruleStr} (${rule.source})`,
            matchingRule: rule
          }
        }
      }
    }

    // 1.05 Cats permission policy guard (strictly opt-in via catsPermissionMode).
    // CATS-004: evaluated AFTER explicit user deny rules so a configured deny
    // always wins over the Cats mode shortcut.
    if (this.catsPermissionMode) {
      return this.evaluateCatsPolicy(toolName, args, options?.mcpMeta)
    }

    // 1.1 只读会话硬门（自动化「只读」任务，2026-11-02 Batch 1）：
    // 写类工具与不可证只读的命令 fail-closed 拒绝，压过显式 allow 规则与 bypass；
    // 可证只读的命令继续走后续评估（危险启发/execpolicy 仍生效）。能力与审批正交。
    if (this.sessionReadOnly) {
      if (toolName.startsWith('mcp__')) {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: '只读任务：MCP 工具已禁用（fail-closed）'
        }
      }
      if (COMMAND_TOOL_NAMES.has(toolName)) {
        const command = String(args.CommandLine || args.command || '')
        const violation = findBashWriteViolation(command)
        if (violation) {
          return {
            allowed: false,
            requiresApproval: false,
            behavior: 'deny',
            reason: `只读任务：${violation}`
          }
        }
      } else if (
        (!READ_ONLY_TOOLS.has(toolName) && !PermissionEngine.CRON_REGISTRY_READ_TOOLS.has(toolName)) ||
        PermissionEngine.READONLY_SESSION_DENIED_TOOLS.has(toolName)
      ) {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          ...(mode === 'plan' && !this.sessionCronContext && (toolName === 'ExitPlanMode' || toolName === 'exit_plan_mode')
            ? { reviewOnlyPlan: true as const } : {}),
          reason: `只读任务：工具 ${toolName} 具有写能力或不可静态判定，已拒绝（fail-closed）`
        }
      }
    }

    // 1.2 cron 会话闸门（A7/AUTO-004）：无人值守会话禁操自动化注册表生命周期，
    // 压过 bypass 与显式 allow 规则（与只读硬门同级 fail-closed）；CronList 只读不受限；
    // 交互会话不设置本上下文，行为不变（A7 验收矩阵见 automationReadonlyGate.test.ts）。
    if (this.sessionCronContext && PermissionEngine.CRON_REGISTRY_LIFECYCLE_TOOLS.has(toolName)) {
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: '无人值守任务：禁止创建、修改或删除定时任务（自动化注册表保护）'
      }
    }

    // 1.3 cron allow 档写入边界（AUTO-005，2026-11-06）：无人值守「允许修改」任务的
    // 文件写入由引擎限定在宿主下发根集（工作区+产出目录）内，压过 bypass 与显式 allow 规则。
    // 文件工具按路径判定（归一化语义与沙箱牢一致：resolve 吸收 ../、Windows 大小写不敏感、
    // 正反斜杠等价）；命令工具只查「可静态提取的直接写目标」（重定向族/tee，readonlyGate 同源
    // 分词规则），并 fail-closed 拒绝符号链接创建（逃逸向量）。系统临时目录按主流沙箱语义
    // （codex workspace-write 允许 /tmp）计入有效根集。诚实边界：解释器内嵌写、cp/mv 目标等
    // 不可静态判定的写形态不在本闸覆盖内（残余由产出目录指令+事后审计兜底）。
    // 交互会话不设置本状态，行为不变。
    if (this.sessionCronWriteBoundary) {
      const isOutside = (raw: string) => this.isOutsideCronWriteRoots(raw)
      if (!COMMAND_TOOL_NAMES.has(toolName)) {
        const fileTarget = (
          (args.file_path || args.filePath || args.dirPath || args.notebookPath || args.TargetFile || args.AbsolutePath || args.path) as unknown
        )
        if (typeof fileTarget === 'string' && fileTarget && isOutside(fileTarget)) {
          return {
            allowed: false,
            requiresApproval: false,
            behavior: 'deny',
            reason: `allow 档写入边界：目标 "${fileTarget}" 越出任务写入根集（工作区+产出目录），已拒绝`
          }
        }
      } else {
        const command = String(args.CommandLine || args.command || '')
        const violation = command ? findCommandOutsideWrite(command, isOutside) : null
        if (violation) {
          return {
            allowed: false,
            requiresApproval: false,
            behavior: 'deny',
            reason: `allow 档写入边界：${violation}`
          }
        }
      }
    }

    // 1.5 Built-in sensitive-write policy: mutating credentials/env files asks
    // even when mode defaults would auto-allow (deny rules above still win).
    // plan 模式除外：敏感写落入下方 plan 硬门统一 deny（而非 ask——ask 经用户
    // 批准即可执行，会稀释 plan 只读语义；独立审查探针实证过该绕行）。
    if (
      mode !== 'bypass' &&
      mode !== 'plan' &&
      isSensitiveWriteTarget(toolName, args)
    ) {
      return {
        allowed: true,
        requiresApproval: true,
        behavior: 'ask',
        reason: `Sensitive file write requires approval (${toolName})`
      }
    }

    // 2. Check for explicit rules by source priority (session > local > project > user)
    const priorityOrder: PermissionRuleSource[] = [
      'session',
      'policySettings',
      'localSettings',
      'projectSettings',
      'userSettings'
    ]

    for (const source of priorityOrder) {
      const sourceRules = this.rules.filter((r) => r.source === source)
      for (const rule of sourceRules) {
        const parsed = parsePermissionRule(rule.ruleStr)
        if (matchesPermissionRule(parsed, toolName, args)) {
          if (rule.behavior === 'allow') {
            return {
              allowed: true,
              requiresApproval: false,
              behavior: 'allow',
              matchingRule: rule
            }
          } else if (rule.behavior === 'ask') {
            return {
              allowed: true,
              requiresApproval: true,
              behavior: 'ask',
              matchingRule: rule
            }
          }
        }
      }
    }

    // 2.5 plan 模式只读硬门（nexus 扩展，前置以压过 Codex 矩阵）：plan 下写/命令类
    // 必须 deny 而非 ask——Codex 矩阵的 ask-user 会让 plan 模式经用户批准后执行写，
    // 破坏 plan 只读语义。显式 allow 规则仍优先（上方第 2 步，对齐旧顺序）。
    if (mode === 'plan') {
      if (READ_ONLY_TOOLS.has(toolName) || this.dynamicPlanAllowedTools.has(toolName)) {
        return { allowed: true, requiresApproval: false, behavior: 'allow' }
      }
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: `Action blocked: tool "${toolName}" is not permitted in plan mode.`
      }
    }

    // 2.6 Codex 决策矩阵（AskForApproval × SandboxMode 已配置时；显式 allow 规则
    // 优先级等同 Codex execpolicy amendment——上方已处理）。语义锚点：
    // - 命令：evaluateCommand（execpolicy 规则 → 危险启发 → 未命中兜底矩阵）
    // - 写类：assessPatchSafety，按 on-request 姿态（可写根内 auto-approve、越界 ask）；
    //   Codex untrusted 姿态只施加于命令——nexus 的静态可写根检查（SandboxGuard +
    //   canWriteLocalPath）承担与沙箱等价的写约束，保留旧 acceptEdits 的编辑免打断
    // - MCP：Never 拒绝（mcp_tool_call.rs 文案逐字）
    const codexResult = this.evaluateCodexMatrix(toolName, args)
    if (codexResult) return codexResult

    // 3. Fall back to permissionMode defaults
    return this.evaluateModeDefaults(toolName, mode)
  }

  private rulesFileCache: { mtimeMs: number; rules: ReturnType<typeof loadPrefixRules>['rules'] } | undefined

  private loadWorkspacePrefixRules(): ReturnType<typeof loadPrefixRules>['rules'] {
    if (!this.workspaceRoot) return []
    try {
      const stat = fs.statSync(rulesFilePath(this.workspaceRoot))
      if (this.rulesFileCache && this.rulesFileCache.mtimeMs === stat.mtimeMs) {
        return this.rulesFileCache.rules
      }
      const loaded = loadPrefixRules(this.workspaceRoot)
      this.rulesFileCache = { mtimeMs: stat.mtimeMs, rules: loaded.rules }
      return loaded.rules
    } catch {
      return []
    }
  }

  private evaluateCodexMatrix(toolName: string, args: Record<string, unknown>): EvaluationResult | undefined {
    if (!this.codex || !this.workspaceRoot) return undefined
    const fsPolicy = buildFileSystemSandboxPolicy(this.codex.sandboxMode, {
      workspaceRoot: this.workspaceRoot,
      writableRoots: this.codex.writableRoots,
    })
    const policy = this.codex.approvalPolicy

    // MCP：Never 直接拒绝（codex-rs/core/src/mcp_tool_call.rs 文案）
    if (toolName.startsWith('mcp__')) {
      if (policy === 'never') {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: 'MCP tool call requires approval, but approval policy is never',
        }
      }
      return undefined // 非 never：沿用后续默认（nexus 默认 ask → HITL）
    }

    // 命令工具：execpolicy 规则 + 危险启发 + 兜底矩阵
    const command = typeof (args.CommandLine || args.command) === 'string' ? String(args.CommandLine || args.command) : ''
    if (command && COMMAND_TOOL_NAMES.has(toolName)) {
      const evaluation = evaluateCommand(command, {
        policy,
        fsPolicy,
        rules: this.loadWorkspacePrefixRules(),
      })
      if (evaluation.decision === 'forbidden') {
        const reason =
          evaluation.dangerousMatch?.reason ||
          evaluation.matchedRule?.justification ||
          'blocked by policy'
        return { allowed: false, requiresApproval: false, behavior: 'deny', reason }
      }
      if (evaluation.decision === 'prompt') {
        // ask 档免问（对齐 ZCode build 的运行时只读分类）：无规则命中、无危险命中、
        // 且 readonlyGate 可证只读（fail-closed 白名单）的命令自动放行；显式规则与
        // 危险启发优先——ruleDecision==='prompt' 的 matchedRule 存在时不豁免。
        if (
          !evaluation.matchedRule &&
          !evaluation.dangerousMatch &&
          !findBashWriteViolation(command)
        ) {
          return { allowed: true, requiresApproval: false, behavior: 'allow' }
        }
        return { allowed: true, requiresApproval: true, behavior: 'ask', reason: evaluation.matchedRule?.justification }
      }
      return { allowed: true, requiresApproval: false, behavior: 'allow' }
    }

    // 写类工具：assess_patch_safety（写按 on-request 姿态：可写根内 auto-approve、
    // 越界 ask/拒绝——nexus 静态可写根检查承担与沙箱等价的写约束，保留 acceptEdits
    // 编辑免打断；Codex untrusted 的逐写询问依赖 OS 沙箱兜底，宿主差异已声明）
    if (EDIT_TOOLS.has(toolName)) {
      const target = (args.file_path || args.filePath || args.TargetFile || args.AbsolutePath || args.path) as string | undefined
      if (target) {
        const writePolicy = policy === 'never' ? 'never' : 'on-request'
        const safety = assessPatchSafety(fsPolicy, [String(target)], writePolicy)
        if (safety === 'auto-approve') {
          return { allowed: true, requiresApproval: false, behavior: 'allow' }
        }
        if (safety === 'ask-user') {
          return { allowed: true, requiresApproval: true, behavior: 'ask' }
        }
        return { allowed: false, requiresApproval: false, behavior: 'deny', reason: safety.reject }
      }
    }

    return undefined
  }

  private evaluateCatsPolicy(
    toolName: string,
    args: Record<string, unknown>,
    mcpMeta?: CatsMcpPolicyMeta
  ): EvaluationResult {
    const catsMode = this.catsPermissionMode!

    // AskUserQuestion ALWAYS requires user approval, even in workspace_write / bypass
    if (toolName === 'AskUserQuestion') {
      return {
        allowed: true,
        requiresApproval: true,
        behavior: 'ask',
        reason: 'AskUserQuestion always requires user approval'
      }
    }

    // Cat Mail tools (ask_cat / handoff_cat / reply_cat) all have side effects
    // (they enqueue mail and wake another Cat). CATS-004: read_only runs must
    // not mutate state or wake peers, so deny them in read_only mode.
    if ((CATS_MAIL_TOOL_NAMES as readonly string[]).includes(toolName)) {
      if (catsMode === 'read_only') {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: `Cat Mail tool "${toolName}" has side effects and is denied in Cats read_only mode`
        }
      }
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
        reason: `Cat Mail tool "${toolName}" is allowed in Cats ${catsMode} mode`
      }
    }

    // G3 internal collaboration ledger tools. CATS-004: read-only tools may run
    // in every mode, while state-changing tools are denied in read_only.
    if ((CATS_COLLAB_ALL_TOOL_NAMES as readonly string[]).includes(toolName) && !CATS_ITEMS_TOOL_SET.has(toolName)) {
      if (catsMode === 'read_only' && !CATS_READ_ONLY_COLLAB_TOOLS.has(toolName)) {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: `Cat collaboration tool "${toolName}" has side effects and is denied in Cats read_only mode`
        }
      }
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
        reason: `Cat collaboration tool "${toolName}" is allowed in Cats ${catsMode} mode`
      }
    }
    if (toolName === 'todo_get') {
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
        reason: `Cat collaboration tool "${toolName}" is read-only and allowed in Cats ${catsMode} mode`
      }
    }

    // P2-D / Wave 5A: 14 Items tools (items_list .. items_reopen).
    // Explicit read-only whitelist: only items_list/items_show may run in
    // read_only; the 12 state-changing tools are denied fail-closed there.
    if (CATS_ITEMS_TOOL_SET.has(toolName)) {
      if (catsMode === 'read_only' && !CATS_ITEMS_READ_ONLY_TOOLS.has(toolName)) {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: `Cat Items tool "${toolName}" has side effects and is denied in Cats read_only mode`
        }
      }
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
        reason: `Cat Items tool "${toolName}" is allowed in Cats ${catsMode} mode`
      }
    }

    // Cat automation management tools: read-only listing is always allowed;
    // CATS-004: mutation tools are denied in read_only (no approval shortcut).
    if (CATS_AUTOMATION_TOOL_NAMES.has(toolName)) {
      if (toolName === 'list_automations') {
        return {
          allowed: true,
          requiresApproval: false,
          behavior: 'allow',
          reason: `Cat automation tool "${toolName}" is read-only and allowed in Cats ${catsMode} mode`
        }
      }
      if (catsMode === 'read_only') {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: `Cat automation tool "${toolName}" is denied in Cats read_only mode`
        }
      }
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
        reason: `Cat automation tool "${toolName}" is allowed in Cats ${catsMode} mode`
      }
    }

    // Outbound connector tools follow the Cats mode matrix:
    // read_only deny, controlled requires approval, workspace_write allow.
    if (CATS_OUTBOUND_CONNECTOR_TOOL_NAMES.has(toolName)) {
      if (catsMode === 'read_only') {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: `Outbound connector tool "${toolName}" is denied in Cats read_only mode`
        }
      }
      if (catsMode === 'controlled') {
        return {
          allowed: true,
          requiresApproval: true,
          behavior: 'ask',
          reason: `Outbound connector tool "${toolName}" requires approval in Cats controlled mode`
        }
      }
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
        reason: `Outbound connector tool "${toolName}" is allowed in Cats workspace_write mode`
      }
    }

    // Shell / command tools are denied across all Cats modes
    if (COMMAND_TOOL_NAMES.has(toolName) || toolName === 'shell') {
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: `Command tool "${toolName}" is not permitted in Cats ${catsMode} mode`
      }
    }

    // MCP tools: single shared matrix (audit F01) shared with CatsPermissionPolicy.
    if (toolName.startsWith('mcp__')) {
      const decision = evaluateCatsMcpPolicy({
        permissionMode: catsMode,
        toolName,
        meta: mcpMeta,
        allowedMcpToolNames: this.allowedMcpToolNames,
        readOnlyMcpToolNames: this.readOnlyMcpToolNames,
        dynamicPlanAllowed: this.dynamicPlanAllowedTools.has(toolName),
      })
      return {
        allowed: decision.allowed,
        requiresApproval: decision.requiresApproval,
        behavior: decision.behavior,
        reason: decision.reason,
      }
    }

    // G3 (T5): tool_search is only allowed in Cats policy when the MCP
    // allowlist contract is active (ToolSearchTool is filtered by the same
    // effective allowlist); the external toolAllowlist step 0 still gates it.
    // Without allowedMcpToolNames it keeps the legacy unknown-tool fail-closed.
    if (toolName === 'tool_search') {
      if (this.allowedMcpToolNames !== undefined) {
        return {
          allowed: true,
          requiresApproval: false,
          behavior: 'allow',
          reason: 'tool_search is allowlisted and filtered by the active Cats tool allowlist'
        }
      }
      return {
        allowed: false,
        requiresApproval: false,
        behavior: 'deny',
        reason: `Unknown tool "${toolName}" is denied by Cats permission policy (fail-closed)`
      }
    }

    // G3 (T5): Skill allowlist (exact literal match; leading "/" tolerated).
    // Only enforced when allowedSkills is explicitly configured.
    if (toolName === 'Skill' && this.allowedSkills !== undefined) {
      const rawSkill = args?.skill
      const requested =
        typeof rawSkill === 'string' ? rawSkill.trim().replace(/^\//, '').trim() : ''
      if (!requested || !this.allowedSkills.has(requested)) {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: 'Skill is not in the allowed skills list (fail-closed)'
        }
      }
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow',
        reason: `Skill "${requested}" is in the allowed skills list`
      }
    }

    // Delete tools
    if (CATS_DELETE_TOOLS.has(toolName)) {
      if (catsMode === 'read_only') {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: `Delete tool "${toolName}" is denied in Cats read_only mode`
        }
      }
      return {
        allowed: true,
        requiresApproval: true,
        behavior: 'ask',
        reason: `Delete tool "${toolName}" requires approval in Cats ${catsMode} mode`
      }
    }

    // Write / Edit tools
    if (EDIT_TOOLS.has(toolName)) {
      if (catsMode === 'read_only') {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: `Write tool "${toolName}" is denied in Cats read_only mode`
        }
      }
      // Wave 5A accept-edits: only EDIT_TOOLS whose every target realpath is
      // inside the bound workspace are auto-approved. Outside targets, delete,
      // shell and MCP writes never reach this branch and stay ask/deny.
      if (this.canAutoApproveCatsEdit(toolName, args)) {
        return {
          allowed: true,
          requiresApproval: false,
          behavior: 'allow',
          reason: `Write tool "${toolName}" is auto-approved inside the bound workspace (accept-edits)`
        }
      }
      if (catsMode === 'controlled') {
        return {
          allowed: true,
          requiresApproval: true,
          behavior: 'ask',
          reason: `Write tool "${toolName}" requires approval in Cats controlled mode`
        }
      }
      // workspace_write: allow within bound workspace, deny outside
      // CATS-006: use realpath best-effort (symlink/junction escape protection)
      // and cover NotebookEdit's notebook_path / notebookPath arguments.
      if (this.workspaceRoot) {
        const targets = collectCatsWriteTargets(args)
        if (targets.length === 0) {
          return {
            allowed: false,
            requiresApproval: false,
            behavior: 'deny',
            reason: `Write tool "${toolName}" is missing a target path`
          }
        }
        for (const target of targets) {
          const resolvedTarget = path.isAbsolute(target)
            ? path.resolve(target)
            : path.resolve(this.workspaceRoot, target)
          if (!isPathWithinWorkspaceRoot(resolvedTarget, this.workspaceRoot)) {
            return {
              allowed: false,
              requiresApproval: false,
              behavior: 'deny',
              reason: `Write target "${target}" is outside the bound workspace`
            }
          }
        }
      }
      return { allowed: true, requiresApproval: false, behavior: 'allow' }
    }

    // Read-only tools (CATS-005: Cats read/search targets are workspace-bound)
    if (READ_ONLY_TOOLS.has(toolName) || toolName === 'search_files' || toolName === 'git_status') {
      const boundaryDecision = this.evaluateCatsReadPathBoundary(toolName, args)
      if (boundaryDecision) return boundaryDecision
      return { allowed: true, requiresApproval: false, behavior: 'allow' }
    }

    // Unknown tools: fail-closed deny
    return {
      allowed: false,
      requiresApproval: false,
      behavior: 'deny',
      reason: `Unknown tool "${toolName}" is denied by Cats permission policy (fail-closed)`
    }
  }

  /**
   * Wave 5A accept-edits helper: true only when the session switch is on, a
   * bound workspace exists, and every collected write target resolves inside
   * that workspace through the same realpath/junction guard as CATS-006.
   * Missing/targetless/unresolvable arguments fail closed (return false).
   */
  private canAutoApproveCatsEdit(toolName: string, args: Record<string, unknown>): boolean {
    if (!this.sessionEditAutoApprove) return false
    if (!this.workspaceRoot) return false
    // Defense-in-depth: command/background-task/delete tools never auto-approve,
    // even if a future EDIT_TOOLS edit or alias overlap puts them in this branch.
    if (
      COMMAND_TOOL_NAMES.has(toolName) ||
      toolName === 'shell' ||
      toolName === 'BackgroundTaskCreate' ||
      toolName === 'BackgroundTaskStop' ||
      CATS_DELETE_TOOLS.has(toolName)
    ) {
      return false
    }
    const targets = collectCatsWriteTargets(args)
    if (targets.length === 0) return false
    for (const target of targets) {
      const resolvedTarget = path.isAbsolute(target)
        ? path.resolve(target)
        : path.resolve(this.workspaceRoot, target)
      if (!isPathWithinWorkspaceRoot(resolvedTarget, this.workspaceRoot)) {
        return false
      }
    }
    return true
  }

  /**
   * CATS-005: Cats Read/LS/Glob/Grep must not escape the bound workspace.
   * Relative targets resolve against workspaceRoot; existing paths go through
   * realpath so symlink/junction escapes are denied. No path argument defaults
   * to workspaceRoot itself and is allowed.
   */
  private evaluateCatsReadPathBoundary(
    toolName: string,
    args: Record<string, unknown>
  ): EvaluationResult | null {
    if (!this.workspaceRoot || !CATS_WORKSPACE_READ_TOOLS.has(toolName)) return null
    const targets = collectCatsReadTargets(toolName, args)
    if (targets.length === 0) return null
    for (const target of targets) {
      const resolvedTarget = path.isAbsolute(target)
        ? path.resolve(target)
        : path.resolve(this.workspaceRoot, target)
      if (!isPathWithinWorkspaceRoot(resolvedTarget, this.workspaceRoot)) {
        return {
          allowed: false,
          requiresApproval: false,
          behavior: 'deny',
          reason: 'Path is outside the bound workspace'
        }
      }
    }
    return null
  }

  private evaluateModeDefaults(toolName: string, mode: PermissionMode): EvaluationResult {
    // bypass/guarded：默认全放行。guarded 的危险命令询问发生在 Codex 矩阵
    // （on-request + 危险命中 → prompt），走不到这里；此处兜底 MCP、Agent 等其余工具。
    if (mode === 'bypass' || mode === 'guarded') {
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow'
      }
    }

    // plan 模式已在 evaluate() 第 2.5 步前置处理（压过 Codex 矩阵），此处不再分支

    // In ask mode (semantics inherited from the old acceptEdits): read and
    // edit tools allowed automatically; commands and everything else ask.
    if (READ_ONLY_TOOLS.has(toolName) || EDIT_TOOLS.has(toolName)) {
      return {
        allowed: true,
        requiresApproval: false,
        behavior: 'allow'
      }
    }

    return {
      allowed: true,
      requiresApproval: true,
      behavior: 'ask'
    }
  }
}
