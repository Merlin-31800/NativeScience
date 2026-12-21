import type { PermissionMode } from '@shared/types'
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
  // Registry discovery only. Each discovered tool is still checked when invoked.
  'tool_search',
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
  'write_to_file',
  'replace_file_content',
  'edit',
  'write_file',
  'create_file',
  'edit_file',
  'str_replace',
  'docx_apply_ops',
  'docx_create',
  'docx_export_pdf',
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
  'docx_edit_note',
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

  /** 只读会话硬门开关（能力维度；由 host 为「只读」自动化任务回合设置） */
  public setSessionReadOnly(v: boolean): void {
    this.sessionReadOnly = v
  }

  /** cron 会话闸门开关（A7；由 host 为无人值守 cron-* 会话回合设置，回合结束清除） */
  public setSessionCronContext(v: boolean): void {
    this.sessionCronContext = v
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
    mode: PermissionMode = 'ask'
  ): EvaluationResult {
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

    // Reuse an existing workspace read permission for local manuscript images.
    // Keep the normal prompt for external files and explicit inspection rules.
    if (mode === 'ask' && toolName === 'view_image' && this.canInspectWorkspaceImage(args.path)) {
      return { allowed: true, requiresApproval: false, behavior: 'allow' }
    }

    // 3. Fall back to permissionMode defaults
    return this.evaluateModeDefaults(toolName, mode)
  }

  private canInspectWorkspaceImage(input: unknown): boolean {
    if (typeof input !== 'string' || !/\.(png|jpe?g)$/i.test(input) ||
        !path.isAbsolute(this.workspaceRoot) || input.split(/[\\/]/).includes('..')) return false
    const root = path.resolve(this.workspaceRoot)
    const file = path.resolve(root, input)
    const relative = path.relative(root, file)
    if (path.isAbsolute(relative) || !relative || relative.startsWith('..' + path.sep) ||
        relative.includes(':') || root.startsWith('\\\\')) return false
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 5 * 1024 * 1024 ||
          path.relative(fs.realpathSync(root), fs.realpathSync(file)) !== relative) return false
      for (const target of new Set([input, file, relative, relative.split(path.sep).join('/')])) {
        const read = this.evaluate('Read', { file_path: target }, 'ask')
        if (!read.allowed || read.requiresApproval || this.rules.some(rule =>
          rule.behavior !== 'allow' && matchesPermissionRule(parsePermissionRule(rule.ruleStr), 'view_image', { path: target })
        )) return false
      }
      return true
    } catch {
      return false
    }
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
      const target = (toolName === 'docx_export_pdf' ? args.outputPath :
        args.file_path || args.filePath || args.TargetFile || args.AbsolutePath || args.path) as string | undefined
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
