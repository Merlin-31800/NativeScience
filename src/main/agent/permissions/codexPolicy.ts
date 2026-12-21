import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/**
 * Codex 权限语义引擎（1:1 对齐 openai/codex codex-rs，2026-10 main 分支撑证）。
 * 纯函数模块：策略枚举、文件系统沙箱策略、execpolicy 前缀规则、危险命令启发、
 * 决策矩阵与用户批准决策。文件路径锚点：
 *
 * - AskForApproval 枚举与语义：codex-rs/protocol/src/protocol.rs（UnlessTrusted/
 *   OnRequest[吸收旧 "on-failure" serde alias]/Never；granular 为 nexus 未实现的细化配置）
 * - SandboxMode：codex-rs/protocol/src/config_types.rs（read-only 默认 / workspace-write /
 *   danger-full-access）
 * - FileSystemSandboxPolicy：codex-rs/protocol/src/permissions.rs（Restricted/Unrestricted；
 *   "deny beats write, and write beats read"；PROTECTED_METADATA_PATH_NAMES 只读 carve-out）
 * - execpolicy 规则：codex-rs/execpolicy/src/{parser,policy,rule,decision}.rs
 *   （prefix_rule(pattern, decision, match, not_match)；宿主差异：Codex 用 Starlark DSL，
 *   nexus 用等价 JSON 结构）
 * - 危险命令启发：codex-rs/shell-command/src/command_safety/is_dangerous_command.rs
 *   （rm force 旗标精确逻辑 / sudo·env·trap 递归 / 包装深度 8 fail-closed）
 * - 未命中兜底矩阵：codex-rs/core/src/exec_policy.rs
 *   render_decision_for_unmatched_command_for_platform
 * - 默认需求矩阵：codex-rs/core/src/tools/sandboxing.rs default_exec_approval_requirement
 * - ReviewDecision：codex-rs/protocol/src/protocol.rs（Approved/ApprovedForSession/
 *   ApprovedExecpolicyAmendment/Denied{rejection}/Abort/TimedOut）
 * - 会话缓存：codex-rs/core/src/tools/sandboxing.rs ApprovalStore
 * - 规则写回：codex-rs/core/src/exec_policy.rs append_amendment_and_update →
 *   $CODEX_HOME/rules/default.rules（nexus 等价 <workspace>/.nexus/rules/default.rules JSONL）
 */

// ---------------------------------------------------------------------------
// 1. 策略枚举（protocol.rs AskForApproval / config_types.rs SandboxMode）
// ---------------------------------------------------------------------------

export type AskForApproval = 'untrusted' | 'on-request' | 'never'
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/**
 * 归一化（对齐 Codex serde 行为）：旧值 "on-failure" 反序列化为 on-request；
 * 未知值 fail-closed 到 on-request（Codex 默认值即 #[default] OnRequest）。
 * 注意 Codex 禁止用户显式配置 "untrusted"（config/mod.rs:3954
 * UnsupportedUntrustedApprovalPolicyError）——untrusted 只能由项目信任级别推导。
 */
export function normalizeApprovalPolicy(raw: unknown): AskForApproval {
  if (raw === 'untrusted') return 'untrusted'
  if (raw === 'never') return 'never'
  if (raw === 'on-request' || raw === 'on-failure' || raw === 'on_failure' || raw === 'onRequest') return 'on-request'
  return 'on-request'
}

export function normalizeSandboxMode(raw: unknown): SandboxMode {
  if (raw === 'read-only' || raw === 'readOnly' || raw === 'readonly') return 'read-only'
  if (raw === 'workspace-write' || raw === 'workspaceWrite') return 'workspace-write'
  if (raw === 'danger-full-access' || raw === 'dangerFullAccess') return 'danger-full-access'
  return 'read-only' // SandboxMode::default()
}

// ---------------------------------------------------------------------------
// 2. 文件系统沙箱策略（permissions.rs FileSystemSandboxPolicy）
// ---------------------------------------------------------------------------

export type FileSystemAccessMode = 'read' | 'write' | 'deny'
export type FileSystemSandboxKind = 'restricted' | 'unrestricted'

/** permissions.rs PROTECTED_METADATA_PATH_NAMES：可写根内这些目录自动降级只读。 */
export const PROTECTED_METADATA_PATH_NAMES = ['.git', '.agents', '.codex', '.aws'] as const

export interface FileSystemSandboxPolicy {
  kind: FileSystemSandboxKind
  /** restricted 模式下的可写根（绝对路径）；unrestricted 模式忽略。 */
  writableRoots: string[]
  workspaceRoot: string
  /** 构建时的沙箱模式（区分 read-only 与 workspace-write 的拒绝文案）。 */
  mode: SandboxMode
}

export function buildFileSystemSandboxPolicy(
  mode: SandboxMode,
  options: { workspaceRoot: string; writableRoots?: string[]; excludeTempDir?: boolean }
): FileSystemSandboxPolicy {
  if (mode === 'danger-full-access') {
    // DangerFullAccess → unrestricted()（permissions.rs From<&SandboxPolicy>）
    return { kind: 'unrestricted', writableRoots: [], workspaceRoot: options.workspaceRoot, mode }
  }
  const roots: string[] = []
  if (mode === 'workspace-write') {
    // workspace-write：cwd（workspace）+ writable_roots + 每用户 temp 目录
    roots.push(path.resolve(options.workspaceRoot))
    for (const root of options.writableRoots ?? []) roots.push(path.resolve(root))
    if (!options.excludeTempDir) roots.push(path.resolve(os.tmpdir()))
  }
  return { kind: 'restricted', writableRoots: roots, workspaceRoot: path.resolve(options.workspaceRoot), mode }
}

/** 归一为 Windows 语义比较（反斜杠分隔 + 大小写不敏感）——nexus 目标平台为 win32；
 * POSIX 大小写敏感路径不适用此近似（已声明的宿主假设）。 */
function normalizeForCompare(target: string): string {
  return path.resolve(target).replace(/\//g, '\\').toLowerCase()
}

function pathContains(root: string, target: string): boolean {
  const r = normalizeForCompare(root)
  const t = normalizeForCompare(target)
  return t === r || t.startsWith(r + '\\')
}

/** 目标路径段中是否命中保护元数据目录名（.git/.agents/.codex/.aws）。 */
export function hitsProtectedMetadata(target: string): boolean {
  const segments = path.resolve(target).split(/[\\/]/)
  // 首段（盘符/根挂载点）不算：保护的是仓库内的元数据目录，不含根本身
  for (const segment of segments.slice(1)) {
    if ((PROTECTED_METADATA_PATH_NAMES as readonly string[]).includes(segment.toLowerCase())) return true
  }
  return false
}

/** can_write_local_path_with_cwd：unrestricted 全可写；restricted 需在可写根内且不命中保护元数据。 */
export function canWriteLocalPath(policy: FileSystemSandboxPolicy, target: string): boolean {
  if (policy.kind === 'unrestricted') return true
  if (!policy.writableRoots.some((root) => pathContains(root, target))) return false
  if (hitsProtectedMetadata(target)) return false
  return true
}

/** can_read_local_path：Codex 沙箱读默认全盘（deny 条目优先——nexus 附加敏感文件层在 SandboxGuard）。 */
export function canReadLocalPath(_policy: FileSystemSandboxPolicy, _target: string): boolean {
  return true
}

// ---------------------------------------------------------------------------
// 3. execpolicy 前缀规则引擎（execpolicy/src/{parser,policy,rule,decision}.rs）
//    宿主差异：Codex 用 Starlark DSL；nexus 用等价 JSON。规则语义逐条对齐：
//    prefix_rule(pattern=[...], decision=..., match/not_match, justification)
// ---------------------------------------------------------------------------

export type PolicyDecision = 'allow' | 'prompt' | 'forbidden'
/** PatternToken：单 token 或交替集合（["git", ["push","pull"]]）。 */
export type PatternToken = string | string[]

export interface PrefixRule {
  pattern: PatternToken[]
  decision: PolicyDecision
  /** 正/负向内容匹配（Codex match/not_match：命令参数中必须出现/不得出现）。 */
  match?: string[][]
  notMatch?: string[][]
  justification?: string
}

/** PrefixRule::matches（rule.rs）：逐 token 匹配命令前缀；交替集合命中任一即通过。 */
export function prefixRuleMatches(rule: PrefixRule, commandTokens: string[]): { matched: boolean; consumedArgs: string[] } {
  const consumedArgs: string[] = []
  if (rule.pattern.length > commandTokens.length) return { matched: false, consumedArgs }
  for (let i = 0; i < rule.pattern.length; i++) {
    const token = rule.pattern[i]
    const arg = commandTokens[i]
    if (typeof token === 'string') {
      if (token !== arg) return { matched: false, consumedArgs }
    } else {
      if (!token.includes(arg)) return { matched: false, consumedArgs }
    }
    consumedArgs.push(arg)
  }
  return { matched: true, consumedArgs }
}

/**
 * Policy::check（policy.rs → Evaluation::from_matches）：按命令首词取规则（多映射），
 * 逐条 matches，聚合取最严格命中（forbidden > prompt > allow——上游按 decision 取
 * max，同级别依迭代顺序；nexus 附加"同级别取更长前缀"的确定性决胜，属声明的增强）。
 * 注意：Codex 的 match=/not_match= 是**加载期示例断言**（rule.rs validate_*_examples），
 * 运行时 PrefixRule 不做内容过滤——nexus 同语义：形状校验在 loadPrefixRules，此处不过滤。
 */
export function checkPrefixRules(
  commandTokens: string[],
  rules: PrefixRule[]
): { decision: PolicyDecision | null; matchedRule?: PrefixRule } {
  if (commandTokens.length === 0) return { decision: null }
  const program = commandTokens[0]
  const candidates = rules.filter((rule) => {
    const first = rule.pattern[0]
    return typeof first === 'string' ? first === program : first.includes(program)
  })

  const rank: Record<PolicyDecision, number> = { allow: 1, prompt: 2, forbidden: 3 }
  let best: { rule: PrefixRule; length: number } | undefined
  for (const rule of candidates) {
    const { matched } = prefixRuleMatches(rule, commandTokens)
    if (!matched) continue
    const length = rule.pattern.length
    if (
      !best ||
      rank[rule.decision] > rank[best.rule.decision] ||
      (rank[rule.decision] === rank[best.rule.decision] && length > best.length)
    ) {
      best = { rule, length }
    }
  }
  if (!best) return { decision: null }
  return { decision: best.rule.decision, matchedRule: best.rule }
}

// ---------------------------------------------------------------------------
// 4. 危险命令启发（shell-command/src/command_safety/is_dangerous_command.rs）
// ---------------------------------------------------------------------------

export interface DangerousCommandMatch {
  kind: 'forced-rm' | 'other'
  reason: string
}

export const MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH = 8

/** rm_args_include_force_option（精确旗标语义）：`--` 之前的 --force 或去 `-` 后含 `f` 的短旗标组合
 * （Codex flags.contains('f')：任意位置含 f，含数字组合如 -x1f；rm -r 不算）。 */
function rmArgsIncludeForceOption(args: string[]): boolean {
  let i = 0
  for (; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') return false // `--` 之后全是文件名，不算旗标
    if (arg.startsWith('--')) {
      if (arg === '--force') return true
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      if (arg.replace(/^-+/, '').includes('f')) return true
    }
  }
  return false
}

/** executable_name_lookup_key 语义：绝对路径首词按 basename 归一（/bin/rm → rm）；
 * Windows 剥离可执行后缀 .exe/.cmd/.bat/.com（is_dangerous_command.rs:124-131）。 */
function programBasename(program: string): string {
  const normalized = program.replace(/[\\/]+$/, '')
  const base = normalized.split(/[\\/]/).pop() ?? normalized
  const lower = base.toLowerCase()
  for (const suffix of ['.exe', '.cmd', '.bat', '.com']) {
    if (lower.endsWith(suffix)) return lower.slice(0, -suffix.length)
  }
  return lower
}

export function shellSplitLight(command: string): string[] {
  return command.trim().split(/\s+/).filter(Boolean)
}

/**
 * 脚本体按分隔符切分为独立命令段（`;` `&&` `||` `|` 换行），逐段递归判定——
 * 近似 Codex tree-sitter 对脚本内**所有命令节点**的扫描面（其单测覆盖
 * `printf x | rm -rf`、`if…then rm --force`、`for…do rm -r -f` 等多语句形态）。
 * 段首的控制关键字（then/else/do/if/while/for…）会被剥离——if/while 的条件与
 * do 后的循环体在 shell 中都是真实执行的命令节点。
 */
const SHELL_CONTROL_KEYWORDS = new Set([
  'then', 'else', 'do', 'fi', 'done', 'elif', 'in', 'if', 'while', 'until', 'for', 'case', 'esac', '{', '}', '!',
])

function stripLeadingShellKeywords(segment: string): string {
  const tokens = segment.trim().split(/\s+/)
  let i = 0
  while (i < tokens.length && SHELL_CONTROL_KEYWORDS.has(tokens[i])) i++
  return tokens.slice(i).join(' ')
}

function scriptSegments(script: string): string[] {
  // 单 & 是 cmd 的命令分隔符（bash 后台符同理，切分只增不减 token，不产生漏判）
  return script
    .split(/;|&&|\|\||\||&|\r?\n/)
    .map((segment) => stripLeadingShellKeywords(segment))
    .filter(Boolean)
}

/** 提取 -c/-lc 之后的首个引号脚本体（bash -lc "rm -rf ..." 的字面量扫描近似）。 */
function extractScriptBody(args: string[]): string | undefined {
  let i = 0
  // 跳过 shell 选项（-l/-i/-e/-x 等）直到 -c/-lc
  while (i < args.length) {
    const arg = args[i]
    if (arg === '-c' || arg === '-lc' || arg === '-rc') {
      const next = args[i + 1]
      if (next === undefined) return undefined
      // 引号包裹：剥离首尾引号；裸串：整体即脚本体
      if (/^['"]/.test(next) && next.length >= 2 && next.endsWith(next[0])) {
        return next.slice(1, -1)
      }
      if (/^['"]/.test(next)) {
        // 跨 token 引号：拼到闭合
        const quote = next[0]
        const parts = [next]
        for (let j = i + 2; j < args.length; j++) {
          parts.push(args[j])
          if (args[j].endsWith(quote)) break
        }
        let joined = parts.join(' ').slice(1)
        if (joined.endsWith(quote)) joined = joined.slice(0, -1)
        return joined
      }
      return next
    }
    if (arg.startsWith('-') && arg.length > 1) {
      i++
      continue
    }
    return undefined
  }
  return undefined
}

/**
 * PowerShell/CMD 包装体提取（windows_dangerous_commands.rs 递归语义的 token 近似）：
 * 上游跳过旗标后对 -Command 脚本体做 tree-sitter 结构化解析；nexus 等价降级为
 * 剥引号 → 按分隔符切段 → 逐段递归 isDangerousCommand。
 */
function unquoteJoin(parts: string[]): string {
  if (parts.length === 0) return ''
  let joined = parts.join(' ')
  if (/^['"]/.test(joined) && joined.length >= 2 && joined.endsWith(joined[0])) {
    joined = joined.slice(1, -1)
  }
  return joined
}

/** -EncodedCommand 的 base64 脚本体解码（解码失败返回 undefined，交由上层矩阵兜底）。 */
function tryDecodeBase64Script(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    return Buffer.from(raw, 'base64').toString('utf-8')
  } catch {
    return undefined
  }
}

/**
 * is_dangerous_command（1:1 语义）：
 * - rm 带 force 旗标 → ForcedRm（"rm -f style commands are not permitted. Use a safer approach"）
 * - sudo <cmd> / env [VAR=..] cmd / trap 'action' → 跳过包装递归检查内层命令
 * - 包装深度超过 8 → 按危险处理（fail-closed，对齐 MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH）
 * - PowerShell（-Command/-c 脚本体、-EncodedCommand base64）与 cmd（/c//k//r 后体）
 *   包装递归（windows_dangerous_commands.rs is_dangerous_powershell/is_dangerous_cmd）
 * - Windows：Remove-Item/-Force、rd|del /s /q 等（结构化 PowerShell 解析为宿主差异，
 *   nexus 用 token 近似并记录差异）
 */
export function isDangerousCommand(command: string, depth = 0): DangerousCommandMatch | null {
  if (depth > MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH) {
    return { kind: 'other', reason: 'Command wrapping exceeds maximum analysis depth' }
  }
  const tokens = shellSplitLight(command)
  if (tokens.length === 0) return null
  // executable_name_lookup_key：绝对路径首词 basename 归一（/bin/rm → rm）
  const program = programBasename(tokens[0])
  const args = tokens.slice(1)

  if (program === 'rm') {
    if (rmArgsIncludeForceOption(args)) {
      return { kind: 'forced-rm', reason: 'rm -f style commands are not permitted. Use a safer approach' }
    }
    return null
  }
  // git 破坏性子命令（2026-11-04 对齐 ZCode guarded git 规则集：上游 Codex 未覆盖）。
  // token 近似：reset --hard / clean -f / push 强推 / checkout·restore 丢弃工作树 /
  // stash clear / worktree remove -f；-h/--help 一律豁免。
  if (program === 'git') {
    const lower = args.map((a) => a.toLowerCase())
    if (lower.some((a) => a === '-h' || a === '--help')) return null
    const subIdx = lower.findIndex((a) => !a.startsWith('-'))
    const sub = subIdx >= 0 ? lower[subIdx] : undefined
    const rest = subIdx >= 0 ? lower.slice(subIdx + 1) : []
    if (sub === 'reset' && rest.some((a) => a === '--hard')) {
      return { kind: 'other', reason: 'git reset --hard discards working tree changes' }
    }
    if (
      sub === 'clean' &&
      rest.some((a) => a === '-f' || a === '-x' || a === '-fd' || a === '-fx') &&
      !rest.some((a) => a === '-n' || a === '--dry-run')
    ) {
      return { kind: 'other', reason: 'git clean -f discards untracked files' }
    }
    if (
      sub === 'push' &&
      rest.some((a) => a === '-f' || a === '--force' || a === '--force-with-lease' || a === '--mirror' || a.startsWith('+'))
    ) {
      return { kind: 'other', reason: 'forced git push overwrites remote history' }
    }
    if (sub === 'checkout' && (rest.some((a) => a === '-f') || rest.includes('.') || rest.includes('./') || rest.includes(':/'))) {
      return { kind: 'other', reason: 'git checkout discards working tree changes' }
    }
    if (sub === 'restore' && !rest.some((a) => a === '--staged') && (rest.includes('.') || rest.includes('./') || rest.includes(':/'))) {
      return { kind: 'other', reason: 'git restore discards working tree changes' }
    }
    if (sub === 'stash' && rest[0] === 'clear') {
      return { kind: 'other', reason: 'git stash clear drops all stashes' }
    }
    if (sub === 'worktree' && rest[0] === 'remove' && rest.some((a) => a === '-f' || a === '--force')) {
      return { kind: 'other', reason: 'git worktree remove -f discards the worktree' }
    }
    return null
  }
  // shell 包装（bash/sh/zsh/dash/ksh/pwsh -c/-lc/-rc）：提取脚本体，按分隔符切分为
  // 独立命令段逐段递归扫描（近似 parse_shell_lc_literal_commands 的多命令节点扫描面）
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(program)) {
    const script = extractScriptBody(args)
    if (script !== undefined && script.trim()) {
      for (const segment of scriptSegments(script)) {
        const inner = isDangerousCommand(segment, depth + 1)
        if (inner) return inner
      }
    }
    return null
  }
  // PowerShell 包装（is_dangerous_powershell）：-Command/-c 后的脚本体逐段递归；
  // -EncodedCommand（含 -e/-ec 短名）base64 解码后扫描（上游不解码，nexus 从严）
  if (program === 'powershell' || program === 'pwsh') {
    let i = 0
    while (i < args.length) {
      const flag = args[i].toLowerCase()
      if (flag === '-command' || flag === '-c' || flag === '-encodedcommand' || flag === '-e' || flag === '-ec') {
        const script =
          flag === '-command' || flag === '-c'
            ? unquoteJoin(args.slice(i + 1))
            : tryDecodeBase64Script(args[i + 1])
        if (script !== undefined && script.trim()) {
          for (const segment of scriptSegments(script)) {
            const inner = isDangerousCommand(segment, depth + 1)
            if (inner) return inner
          }
        }
        return null
      }
      if (flag.startsWith('-')) {
        i++
        continue
      }
      return null // 无 -Command 形态：脚本路径/交互式等，token 级不可靠，交上层矩阵
    }
    return null
  }
  // cmd 包装（is_dangerous_cmd）：上游跳过 / 开头旗标至 /c//r/-c；/k 同为执行入口，从严纳入
  if (program === 'cmd') {
    let i = 0
    while (i < args.length) {
      const flag = args[i].toLowerCase()
      if (flag === '/c' || flag === '/r' || flag === '/k' || flag === '-c') {
        const body = unquoteJoin(args.slice(i + 1))
        if (body.trim()) {
          for (const segment of scriptSegments(body)) {
            const inner = isDangerousCommand(segment, depth + 1)
            if (inner) return inner
          }
        }
        return null
      }
      if (flag.startsWith('/') || flag.startsWith('-')) {
        i++
        continue
      }
      return null
    }
    return null
  }
  // sudo <cmd>：递归检查内层命令
  if (program === 'sudo') {
    if (args.length === 0) return null
    return isDangerousCommand(args.join(' '), depth + 1)
  }
  // env [VAR=value... | -i/--ignore-environment/-- | cmd]：跳过赋值与旗标后递归
  if (program === 'env') {
    let i = 0
    while (i < args.length) {
      const arg = args[i]
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg) || arg === '-i' || arg === '--ignore-environment' || arg === '--') {
        i++
        continue
      }
      break
    }
    if (i >= args.length) return null
    return isDangerousCommand(args.slice(i).join(' '), depth + 1)
  }
  // trap 'action with args' signals：把引号内的完整 action 当一条命令递归
  if (program === 'trap' && args.length > 0) {
    const first = args[0]
    if (/^['"]/.test(first)) {
      const quote = first[0]
      const parts = [first]
      if (!(first.length >= 2 && first.endsWith(quote))) {
        for (let i = 1; i < args.length; i++) {
          parts.push(args[i])
          if (args[i].endsWith(quote)) break
        }
      }
      let joined = parts.join(' ').slice(1) // 去首引号
      if (joined.endsWith(quote)) joined = joined.slice(0, -1) // 去尾引号
      if (joined) return isDangerousCommand(joined, depth + 1)
    }
    return null
  }
  // Windows 危险形态（token 近似；对齐 windows_dangerous_commands.rs 的判定面）
  if (['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir'].includes(program)) {
    if (args.some((a) => a.toLowerCase() === '-force' || a.toLowerCase() === '/f')) {
      return { kind: 'other', reason: 'forced deletion commands are not permitted. Use a safer approach' }
    }
    const hasS = args.some((a) => a.toLowerCase() === '/s')
    const hasQ = args.some((a) => a.toLowerCase() === '/q')
    if ((program === 'rd' || program === 'rmdir') && hasS && hasQ) {
      return { kind: 'other', reason: 'recursive forced deletion commands are not permitted. Use a safer approach' }
    }
  }
  // Windows 破坏性磁盘/系统命令（nexus 增补 2026-11-02 R2：上游未覆盖 format/diskpart 等）
  if (
    ['format', 'diskpart', 'bcdedit', 'bootrec', 'mkfs', 'mkfs.ext2', 'mkfs.ext3', 'mkfs.ext4', 'mkfs.vfat', 'mkfs.ntfs', 'fdisk'].includes(program)
  ) {
    return { kind: 'other', reason: 'disk/system destructive commands are not permitted' }
  }
  if (program === 'cipher' && args.some((a) => a.toLowerCase() === '/w')) {
    return { kind: 'other', reason: 'cipher /w wipe commands are not permitted' }
  }
  if (program === 'vssadmin' && args.some((a) => a.toLowerCase() === 'delete')) {
    return { kind: 'other', reason: 'vssadmin delete commands are not permitted' }
  }
  if (program === 'dd' && args.some((a) => a.toLowerCase().startsWith('of=') && !/^of=\/dev\/(null|stdout|stderr)/i.test(a))) {
    return { kind: 'other', reason: 'dd raw write commands are not permitted' }
  }
  // ShellExecute 型：start/start-process/invoke-item + URL
  if (['start', 'start-process', 'invoke-item', 'explorer', 'mshta', 'rundll32'].includes(program)) {
    const hasUrl = args.some((a) => /^https?:\/\//i.test(a) || /\.(com|cn|net|org|exe|bat)\b/i.test(a))
    if (hasUrl) return { kind: 'other', reason: 'launching external resources via shell handlers is not permitted' }
  }
  return null
}

// ---------------------------------------------------------------------------
// 5. 决策矩阵（exec_policy.rs render_decision_for_unmatched_command_for_platform +
//    tools/sandboxing.rs default_exec_approval_requirement）
// ---------------------------------------------------------------------------

export type ExecDecision = 'allow' | 'prompt' | 'forbidden'

/**
 * 未命中 execpolicy 规则时的兜底矩阵（render_decision_for_unmatched_command_for_platform）：
 * - 危险命令命中 → Never: Forbidden，其余 Prompt
 * - Never → Allow（依赖沙箱兜底）
 * - UnlessTrusted → Prompt（未信任项目：无规则即问）
 * - OnRequest → Allow（注：Codex 在 restricted + 模型显式 require_escalated 时 Prompt；
 *   nexus 无 override 标志位，该分支不可达——宿主差异已记录）
 */
export function renderDecisionForUnmatchedCommand(
  policy: AskForApproval,
  _fsPolicy: FileSystemSandboxPolicy,
  dangerousMatch: DangerousCommandMatch | null
): ExecDecision {
  if (dangerousMatch) {
    return policy === 'never' ? 'forbidden' : 'prompt'
  }
  switch (policy) {
    case 'never':
      return 'allow'
    case 'untrusted':
      return 'prompt'
    case 'on-request':
      return 'allow'
  }
}

/** prompt_is_rejected_by_policy（exec_policy.rs:218）：Never 下任何 prompt 都是策略冲突。 */
export function promptIsRejectedByPolicy(policy: AskForApproval): string | null {
  return policy === 'never' ? 'approval policy disallowed approval prompt' : null
}

export type ExecApprovalRequirement =
  | { kind: 'skip'; bypassSandbox: boolean }
  | { kind: 'needs-approval'; reason?: string }
  | { kind: 'forbidden'; reason: string }

/**
 * default_exec_approval_requirement（tools/sandboxing.rs）：
 * Never 不问；OnRequest 仅受限文件系统时问；UnlessTrusted 恒问。
 */
export function defaultExecApprovalRequirement(
  policy: AskForApproval,
  fsPolicy: FileSystemSandboxPolicy
): ExecApprovalRequirement {
  const needsApproval =
    policy === 'never' ? false : policy === 'untrusted' ? true : fsPolicy.kind === 'restricted'
  if (needsApproval) return { kind: 'needs-approval' }
  return { kind: 'skip', bypassSandbox: false }
}

/** wants_no_sandbox_approval（Approvable trait）：失败升级重问的资格。 */
export function wantsNoSandboxApproval(policy: AskForApproval): boolean {
  return policy === 'untrusted'
}

// ---------------------------------------------------------------------------
// 6. 补丁安全（safety.rs assess_patch_safety + apply_patch 文案）
// ---------------------------------------------------------------------------

export type SafetyCheck = 'auto-approve' | 'ask-user' | { reject: string }

/**
 * assess_patch_safety（safety.rs）：
 * - UnlessTrusted → AskUser
 * - 所有路径可写 → AutoApprove（Never 也不例外——拒绝只发生在写被阻止时）
 * - 写被阻止：read-only 沙箱文案 / 越界文案（逐字对齐）；on-request → AskUser（升级）
 */
export function assessPatchSafety(
  fsPolicy: FileSystemSandboxPolicy,
  targets: string[],
  policy: AskForApproval
): SafetyCheck {
  if (policy === 'untrusted') return 'ask-user'
  const allWritable = targets.every((t) => canWriteLocalPath(fsPolicy, t))
  if (allWritable) return 'auto-approve'
  if (policy === 'never') {
    return fsPolicy.mode === 'read-only'
      ? { reject: 'writing is blocked by read-only sandbox; rejected by user approval settings' }
      : { reject: 'writing outside of the project; rejected by user approval settings' }
  }
  return 'ask-user'
}

// ---------------------------------------------------------------------------
// 7. 用户批准决策（protocol.rs ReviewDecision）+ 会话缓存（ApprovalStore）
// ---------------------------------------------------------------------------

export type ReviewDecision =
  | { type: 'approved' }
  | { type: 'approved-for-session' }
  | { type: 'approved-execpolicy-amendment'; prefix: string[] }
  | { type: 'denied'; rejection: string }
  | { type: 'abort' }

/** ApprovalStore（tools/sandboxing.rs）：key = 规范化命令；ApprovedForSession 逐 key 写入。 */
export class ApprovalStore {
  private cache = new Map<string, ReviewDecision>()

  static commandKey(command: string, cwd: string): string {
    return `${command.trim().replace(/\s+/g, ' ')}@@${path.resolve(cwd)}`
  }

  getCached(key: string): ReviewDecision | undefined {
    return this.cache.get(key)
  }

  record(key: string, decision: ReviewDecision): void {
    if (decision.type === 'approved-for-session' || decision.type === 'approved-execpolicy-amendment') {
      this.cache.set(key, decision)
    }
  }

  isApprovedForSession(key: string): boolean {
    const cached = this.cache.get(key)
    return cached?.type === 'approved-for-session' || cached?.type === 'approved-execpolicy-amendment'
  }

  clear(): void {
    this.cache.clear()
  }
}

// ---------------------------------------------------------------------------
// 8. 规则文件（execpolicy 规则目录 + append_amendment_and_update 写回语义）
//    宿主差异：Codex $CODEX_HOME/rules/default.rules（Starlark 行）；nexus
//    <workspace>/.nexus/rules/default.rules（JSONL，一行一条 prefix_rule）。
// ---------------------------------------------------------------------------

export function rulesFilePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.nexus', 'rules', 'default.rules')
}

export function loadPrefixRules(workspaceRoot: string): { rules: PrefixRule[]; error?: string } {
  const file = rulesFilePath(workspaceRoot)
  try {
    if (!fs.existsSync(file)) return { rules: [] }
    const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/)
    const rules: PrefixRule[] = []
    const errors: string[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const parsed = JSON.parse(trimmed) as PrefixRule
      if (!Array.isArray(parsed.pattern) || !parsed.decision) {
        errors.push(`invalid rule (missing pattern/decision): ${trimmed.slice(0, 80)}`)
        continue
      }
      // match/not_match 加载期示例断言（rule.rs validate_*_examples 语义）：形状必须是 string[][]
      for (const key of ['match', 'notMatch'] as const) {
        const value = (parsed as any)[key]
        if (value === undefined) continue
        const valid =
          Array.isArray(value) &&
          value.every((group: unknown) => Array.isArray(group) && group.every((s: unknown) => typeof s === 'string'))
        if (!valid) {
          errors.push(`rule ${JSON.stringify(parsed.pattern)}: ${key} must be string[][]`)
          delete (parsed as any)[key]
        }
      }
      rules.push(parsed)
    }
    return errors.length > 0 ? { rules, error: errors.join('; ') } : { rules }
  } catch (err: any) {
    return { rules: [], error: String(err?.message ?? err) }
  }
}

/** blocking_append_allow_prefix_rule + policy.add_prefix_rule 热更新（append_amendment_and_update）。 */
export function appendAllowPrefixRule(workspaceRoot: string, prefix: string[]): void {
  const file = rulesFilePath(workspaceRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const rule: PrefixRule = { pattern: prefix, decision: 'allow' }
  fs.appendFileSync(file, JSON.stringify(rule) + '\n', 'utf-8')
}

/**
 * BANNED_PREFIX_SUGGESTIONS（exec_policy.rs L57 起）：过宽前缀禁止提议为 amendment
 * （精确前缀匹配：['git'] 整体禁；['git','status'] 不在禁列）。
 * 与上游关系：上游清单已全量合入（/bin/* 绝对路径形、Rscript/julia/lua/fish/php/
 * osascript/py/pypy/pythonw、powershell.exe/pwsh -EncodedCommand/-File 等变体）；
 * 另含 nexus 更严的超集项（ruby/perl/make/cargo/go/java/npx/npm/node -p 等，
 * lowercase 比较亦为已声明的更严偏差）。
 */
export const BANNED_PREFIX_SUGGESTIONS: string[][] = [
  ['bash'], ['sh'], ['zsh'], ['dash'], ['ksh'],
  ['bash', '-c'], ['bash', '-lc'], ['sh', '-c'], ['sh', '-lc'], ['zsh', '-c'], ['zsh', '-lc'],
  ['dash', '-c'], ['ksh', '-c'],
  ['/bin/bash'], ['/bin/bash', '-c'], ['/bin/bash', '-lc'],
  ['/bin/sh'], ['/bin/sh', '-c'], ['/bin/sh', '-lc'],
  ['/bin/zsh'], ['/bin/zsh', '-c'], ['/bin/zsh', '-lc'],
  ['node'], ['node', '-e'], ['node', '-p'], ['nodejs'], ['nodejs', '-e'],
  ['python'], ['python3'], ['python', '-c'], ['python', '-'], ['python3', '-c'], ['python3', '-'],
  ['py'], ['py', '-3'], ['pypy'], ['pypy3'], ['pythonw'], ['pyw'],
  ['powershell'], ['pwsh'], ['powershell', '-command'], ['pwsh', '-command'],
  ['powershell', '-encodedcommand'], ['powershell', '-file'], ['powershell', '-c'],
  ['pwsh', '-encodedcommand'], ['pwsh', '-file'], ['pwsh', '-c'], ['pwsh', '-e'], ['pwsh', '-ec'], ['pwsh', '-f'],
  ['powershell.exe'], ['powershell.exe', '-command'], ['powershell.exe', '-encodedcommand'], ['powershell.exe', '-file'], ['powershell.exe', '-c'],
  ['cmd'], ['cmd', '/c'], ['cmd', '/k'],
  ['git'], ['env'], ['deno'], ['deno', 'run'], ['deno', 'eval'],
  ['bun'], ['bun', 'run'], ['bun', '-e'], ['npm'], ['npm', 'run'], ['npx'], ['yarn'], ['pnpm'], ['pnpm', 'run'],
  ['ruby'], ['ruby', '-e'], ['perl'], ['perl', '-e'], ['make'], ['cargo'], ['go'], ['java'],
  ['rscript'], ['julia'], ['julia', '-e'], ['lua'], ['lua', '-e'],
  ['fish'], ['fish', '-c'], ['php'], ['php', '-r'], ['osascript'], ['rm'],
]

/** 拟议 amendment 的前缀不得精确命中禁止清单（过宽 = 等于放行任意脚本）。 */
export function canProposeExecpolicyAmendment(prefix: string[]): boolean {
  if (prefix.length === 0) return false
  const lower = prefix.map((t) => t.toLowerCase())
  return !BANNED_PREFIX_SUGGESTIONS.some(
    (banned) => banned.length === lower.length && banned.every((t, i) => t === lower[i])
  )
}

// ---------------------------------------------------------------------------
// 9. 命令 → 完整评估入口（create_exec_approval_requirement_for_parsed_commands）
// ---------------------------------------------------------------------------

export interface ExecPolicyEvaluation {
  decision: ExecDecision
  matchedRule?: PrefixRule
  dangerousMatch?: DangerousCommandMatch | null
}

export function evaluateCommand(
  command: string,
  options: {
    policy: AskForApproval
    fsPolicy: FileSystemSandboxPolicy
    rules: PrefixRule[]
  }
): ExecPolicyEvaluation {
  const tokens = shellSplitLight(command)
  const dangerousMatch = isDangerousCommand(command)
  const { decision: ruleDecision, matchedRule } = checkPrefixRules(tokens, options.rules)
  if (ruleDecision) {
    if (ruleDecision === 'forbidden') {
      return { decision: 'forbidden', matchedRule, dangerousMatch }
    }
    if (ruleDecision === 'prompt') {
      // prompt_is_rejected_by_policy：Never 下 prompt 升级为 forbidden
      const rejected = promptIsRejectedByPolicy(options.policy)
      if (rejected) return { decision: 'forbidden', matchedRule, dangerousMatch }
      return { decision: 'prompt', matchedRule, dangerousMatch }
    }
    return { decision: 'allow', matchedRule, dangerousMatch }
  }
  return {
    decision: renderDecisionForUnmatchedCommand(options.policy, options.fsPolicy, dangerousMatch),
    matchedRule: undefined,
    dangerousMatch,
  }
}
