import { describe, expect, test, beforeEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { z } from 'zod'
import {
  ApprovalStore,
  appendAllowPrefixRule,
  assessPatchSafety,
  buildFileSystemSandboxPolicy,
  canProposeExecpolicyAmendment,
  canWriteLocalPath,
  checkPrefixRules,
  defaultExecApprovalRequirement,
  evaluateCommand,
  hitsProtectedMetadata,
  isDangerousCommand,
  loadPrefixRules,
  normalizeApprovalPolicy,
  normalizeSandboxMode,
  prefixRuleMatches,
  promptIsRejectedByPolicy,
  renderDecisionForUnmatchedCommand,
  rulesFilePath,
  wantsNoSandboxApproval,
  PROTECTED_METADATA_PATH_NAMES,
  MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH,
} from '../src/main/agent/permissions/codexPolicy'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import { query } from '../src/agent/core/query'
import { ToolRegistry } from '../src/main/agent/tools/ToolRegistry'
import type { ILLMProvider, LLMMessage } from '../src/main/agent/providers/LLMProvider'

/**
 * Codex 权限对齐测试。锚点：
 * - AskForApproval serde：'on-failure' 反序列化为 on-request；默认 OnRequest
 * - SandboxMode 默认 read-only；workspace-write = cwd + writable_roots + temp
 * - permissions.rs：deny>write>read；PROTECTED_METADATA_PATH_NAMES 只读 carve-out
 * - is_dangerous_command.rs：rm force 旗标精确逻辑（rm -r 不算、rm -- -f 不算）、
 *   sudo/env/trap 递归、深度 8 fail-closed
 * - render_decision_for_unmatched_command_for_platform / default_exec_approval_requirement 矩阵
 * - safety.rs 拒绝文案逐字
 * - ApprovalStore（with_cached_approval）与 append_amendment_and_update 写回
 */

let workspace: string
/** tmpdir 本身在 workspace-write 可写集内；越界断言用 tmp 之外的目标。 */
let outsideWorkspace: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-codex-perm-'))
  outsideWorkspace = path.join(path.parse(os.tmpdir()).root, 'codex-perm-test-outside.txt')
})

describe('Codex — 策略枚举归一化', () => {
  test('"on-failure" 旧名 → on-request（serde alias）；未知 → 默认 on-request', () => {
    expect(normalizeApprovalPolicy('on-failure')).toBe('on-request')
    expect(normalizeApprovalPolicy('on_request')).toBe('on-request')
    expect(normalizeApprovalPolicy('untrusted')).toBe('untrusted')
    expect(normalizeApprovalPolicy('never')).toBe('never')
    expect(normalizeApprovalPolicy('garbage')).toBe('on-request')
    expect(normalizeApprovalPolicy(undefined)).toBe('on-request')
  })

  test('SandboxMode 默认 read-only；别名兼容', () => {
    expect(normalizeSandboxMode(undefined)).toBe('read-only')
    expect(normalizeSandboxMode('workspace-write')).toBe('workspace-write')
    expect(normalizeSandboxMode('dangerFullAccess')).toBe('danger-full-access')
    expect(normalizeSandboxMode('???')).toBe('read-only')
  })
})

describe('Codex — FileSystemSandboxPolicy（permissions.rs）', () => {
  test('PROTECTED_METADATA_PATH_NAMES = .git/.agents/.codex/.aws', () => {
    expect([...PROTECTED_METADATA_PATH_NAMES]).toEqual(['.git', '.agents', '.codex', '.aws'])
  })

  test('workspace-write：workspace + 额外根 + temp 可写；read-only 写集为空；danger 全开', () => {
    const extra = path.join(workspace, 'out')
    const ww = buildFileSystemSandboxPolicy('workspace-write', { workspaceRoot: workspace, writableRoots: [extra] })
    expect(ww.kind).toBe('restricted')
    expect(canWriteLocalPath(ww, path.join(workspace, 'src', 'a.ts'))).toBe(true)
    expect(canWriteLocalPath(ww, path.join(extra, 'b.txt'))).toBe(true)
    expect(canWriteLocalPath(ww, path.join(os.tmpdir(), 't.txt'))).toBe(true)
    expect(canWriteLocalPath(ww, outsideWorkspace)).toBe(false)

    const ro = buildFileSystemSandboxPolicy('read-only', { workspaceRoot: workspace })
    expect(canWriteLocalPath(ro, path.join(workspace, 'a.ts'))).toBe(false)

    const full = buildFileSystemSandboxPolicy('danger-full-access', { workspaceRoot: workspace })
    expect(full.kind).toBe('unrestricted')
    expect(canWriteLocalPath(full, 'C:\\Windows\\evil.bat')).toBe(true)
  })

  test('保护元数据 carve-out：可写根内 .git/.agents 等仍不可写', () => {
    const ww = buildFileSystemSandboxPolicy('workspace-write', { workspaceRoot: workspace })
    expect(canWriteLocalPath(ww, path.join(workspace, '.git', 'config'))).toBe(false)
    expect(canWriteLocalPath(ww, path.join(workspace, '.agents', 'skills', 'x', 'SKILL.md'))).toBe(false)
    expect(hitsProtectedMetadata(path.join(workspace, '.aws', 'credentials'))).toBe(true)
    expect(hitsProtectedMetadata(path.join(workspace, 'src', 'git.ts'))).toBe(false)
  })
})

describe('Codex — execpolicy 前缀规则（rule.rs/policy.rs）', () => {
  test('prefixRuleMatches：单 token 与交替集合（["git", ["push","pull"]]）', () => {
    const rule = { pattern: ['git', ['push', 'pull']] as any[], decision: 'allow' as const }
    expect(prefixRuleMatches(rule, ['git', 'push', 'origin']).matched).toBe(true)
    expect(prefixRuleMatches(rule, ['git', 'pull']).matched).toBe(true)
    expect(prefixRuleMatches(rule, ['git', 'status']).matched).toBe(false)
    expect(prefixRuleMatches(rule, ['git']).matched).toBe(false)
  })

  test('checkPrefixRules：forbidden 压倒 allow；同级别取更长前缀；match/notMatch 不参与运行时（加载期断言语义）', () => {
    const rules = [
      { pattern: ['git'], decision: 'allow' as const },
      { pattern: ['git', 'push'], decision: 'prompt' as const, justification: 'push needs review' },
      { pattern: ['npm', 'install'], decision: 'prompt' as const, notMatch: [['--dry-run']] },
    ]
    expect(checkPrefixRules(['git', 'status'], rules).decision).toBe('allow')
    expect(checkPrefixRules(['git', 'push'], rules).decision).toBe('prompt')
    expect(checkPrefixRules(['npm', 'install'], rules).decision).toBe('prompt')
    // Codex main：match/not_match 为加载期示例断言，运行时不做内容过滤
    expect(checkPrefixRules(['npm', 'install', '--dry-run'], rules).decision).toBe('prompt')
    expect(checkPrefixRules(['bun', 'test'], rules).decision).toBe(null)
  })

  test('规则文件 JSONL 往返：appendAllowPrefixRule → loadPrefixRules', () => {
    expect(fs.existsSync(rulesFilePath(workspace))).toBe(false)
    appendAllowPrefixRule(workspace, ['git', 'status'])
    appendAllowPrefixRule(workspace, ['bun', 'test'])
    const { rules } = loadPrefixRules(workspace)
    expect(rules.length).toBe(2)
    expect(rules[0]).toEqual({ pattern: ['git', 'status'], decision: 'allow' })
    expect(checkPrefixRules(['git', 'status'], rules).decision).toBe('allow')
  })

  test('amendment 提议禁止过宽前缀（BANNED_PREFIX_SUGGESTIONS）', () => {
    expect(canProposeExecpolicyAmendment(['git'])).toBe(false)
    expect(canProposeExecpolicyAmendment(['node'])).toBe(false)
    expect(canProposeExecpolicyAmendment(['bash', '-lc'])).toBe(false) // 包装器前缀同样过宽
    expect(canProposeExecpolicyAmendment([])).toBe(false)
    expect(canProposeExecpolicyAmendment(['git', 'status'])).toBe(true)
    // 审查补齐的上游条目：任意脚本执行器/裸 rm 前缀同样禁止持久化
    expect(canProposeExecpolicyAmendment(['rm'])).toBe(false)
    expect(canProposeExecpolicyAmendment(['php', '-r'])).toBe(false)
    expect(canProposeExecpolicyAmendment(['lua', '-e'])).toBe(false)
    expect(canProposeExecpolicyAmendment(['cmd', '/c'])).toBe(false)
    expect(canProposeExecpolicyAmendment(['/bin/bash'])).toBe(false)
    expect(canProposeExecpolicyAmendment(['powershell', '-encodedcommand'])).toBe(false)
    expect(canProposeExecpolicyAmendment(['pypy3'])).toBe(false)
  })
})

describe('Codex — 危险命令启发（is_dangerous_command.rs）', () => {
  test('rm force 旗标精确语义', () => {
    expect(isDangerousCommand('rm -f a.txt')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('rm -rf /tmp/x')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('rm --force a')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('rm -fr a')?.kind).toBe('forced-rm')
    // 短旗标 contains("f") 语义（任意位置含 f，含数字组合）
    expect(isDangerousCommand('rm -x1f x')?.kind).toBe('forced-rm')
    // rm -r（无 f）不算；`--` 之后的 -f 是文件名不算
    expect(isDangerousCommand('rm -r /tmp/x')).toBe(null)
    expect(isDangerousCommand('rm -- -f')).toBe(null)
    expect(isDangerousCommand('rm a.txt')).toBe(null)
  })

  test('审查整改：basename 归一、shell 包装脚本体、env 旗标（四个 fail-open 缺口）', () => {
    // /bin/rm 绝对路径 → basename 归一后命中
    expect(isDangerousCommand('/bin/rm -f /tmp/x')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('C:\\Windows\\System32\\rundll32 http://x.com')?.kind).toBe('other')
    // bash -lc/-c 引号脚本体递归扫描
    expect(isDangerousCommand('bash -lc "rm -rf /tmp/example"')?.kind).toBe('forced-rm')
    expect(isDangerousCommand("sh -c 'rm -f x'")?.kind).toBe('forced-rm')
    expect(isDangerousCommand('bash -c "echo hi"')).toBe(null)
    // env 跳过 -i/--ignore-environment/-- 旗标
    expect(isDangerousCommand('env -i rm -f x')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('env --ignore-environment rm -f x')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('env CI=1 rm -f x')?.kind).toBe('forced-rm')
  })

  test('复审整改：多语句/控制流脚本逐段扫描 + Windows 可执行后缀剥离', () => {
    // 多语句：非首语句的危险命令也要命中（Codex tree-sitter 全命令节点扫描面）
    expect(isDangerousCommand('bash -lc "echo hi; rm -rf /tmp/x"')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('bash -c "if test -d /x; then rm -rf /x; fi"')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('sh -c "printf x | rm -rf /tmp/y"')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('bash -c "for f in *.log; do rm -f $f; done"')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('bash -lc "cd /tmp && rm -f stale.txt"')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('bash -c "echo clean && ls -la"')).toBe(null)
    // Windows 后缀剥离（is_dangerous_command.rs:124-131）
    expect(isDangerousCommand('rm.exe -f x')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('C:\\Windows\\rm.cmd -f x')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('rm.bat -f x')?.kind).toBe('forced-rm')
  })

  test('sudo/env/trap 包装递归；深度超限 fail-closed', () => {
    expect(isDangerousCommand('sudo rm -f /etc/hosts')?.kind).toBe('forced-rm')
    expect(isDangerousCommand('env CI=1 rm -f x')?.kind).toBe('forced-rm')
    expect(isDangerousCommand("trap 'rm -f x' INT")?.kind).toBe('forced-rm')
    expect(MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH).toBe(8)
    let deep = 'rm -f x'
    for (let i = 0; i < 10; i++) deep = `sudo ${deep}`
    expect(isDangerousCommand(deep)?.kind).toBe('other')
  })

  test('Windows 危险形态（token 近似）', () => {
    expect(isDangerousCommand('Remove-Item -Force C:\\x')?.kind).toBe('other')
    expect(isDangerousCommand('rd /s /q C:\\temp')?.kind).toBe('other')
    expect(isDangerousCommand('del /f C:\\x.txt')?.kind).toBe('other')
    expect(isDangerousCommand('start http://evil.example.com')?.kind).toBe('other')
    expect(isDangerousCommand('Get-ChildItem')).toBe(null)
  })

  test('审查整改：PowerShell/CMD 包装体递归（is_dangerous_powershell/is_dangerous_cmd）', () => {
    // powershell -Command/-c 脚本体：强制删除不再因双重包装漏检（原 fail-open 缺口）
    expect(isDangerousCommand('powershell -Command "Remove-Item -Force C:\\x"')?.kind).toBe('other')
    expect(isDangerousCommand('pwsh -Command "Remove-Item -Recurse -Force C:\\x"')?.kind).toBe('other')
    expect(isDangerousCommand('powershell -c Remove-Item -Force C:\\x')?.kind).toBe('other')
    // 多语句：分段后逐段递归
    expect(isDangerousCommand('powershell -Command "Write-Host hi; Remove-Item -Force C:\\x"')?.kind).toBe('other')
    // -EncodedCommand base64 脚本体（nexus 从严：解码后扫描）
    const encoded = Buffer.from('Remove-Item -Force C:\\x', 'utf-8').toString('base64')
    expect(isDangerousCommand(`powershell -EncodedCommand ${encoded}`)?.kind).toBe('other')
    // cmd /c（含 /k 从严）与 & 分隔的多命令
    expect(isDangerousCommand('cmd /c "rd /s /q C:\\temp"')?.kind).toBe('other')
    expect(isDangerousCommand('cmd /k del /f C:\\x.txt')?.kind).toBe('other')
    expect(isDangerousCommand('cmd /c echo hi & del /f C:\\x.txt')?.kind).toBe('other')
    // 包装内安全命令不误报
    expect(isDangerousCommand('powershell -Command "Get-ChildItem C:\\"')).toBe(null)
    expect(isDangerousCommand('cmd /c dir C:\\')).toBe(null)
    // 无 -Command 形态（脚本路径等）不递归，交上层矩阵
    expect(isDangerousCommand('powershell -File script.ps1')).toBe(null)
  })
})

describe('Codex — 决策矩阵', () => {
  // 注意：workspace 由 beforeEach 赋值，策略必须在用例内构建（describe 体在收集期执行）
  const restrictedOf = () => buildFileSystemSandboxPolicy('workspace-write', { workspaceRoot: workspace })
  const unrestrictedOf = () => buildFileSystemSandboxPolicy('danger-full-access', { workspaceRoot: workspace })
  const dangerous = isDangerousCommand('rm -f x')

  test('render_decision_for_unmatched_command_for_platform', () => {
    const restricted = restrictedOf()
    const unrestricted = unrestrictedOf()
    // 危险命令：Never→Forbidden，其余→Prompt
    expect(renderDecisionForUnmatchedCommand('never', restricted, dangerous)).toBe('forbidden')
    expect(renderDecisionForUnmatchedCommand('on-request', restricted, dangerous)).toBe('prompt')
    expect(renderDecisionForUnmatchedCommand('untrusted', restricted, dangerous)).toBe('prompt')
    // 非危险：Never→Allow（沙箱兜底）；untrusted→Prompt；on-request→Allow
    expect(renderDecisionForUnmatchedCommand('never', restricted, null)).toBe('allow')
    expect(renderDecisionForUnmatchedCommand('untrusted', restricted, null)).toBe('prompt')
    expect(renderDecisionForUnmatchedCommand('on-request', restricted, null)).toBe('allow')
    expect(renderDecisionForUnmatchedCommand('on-request', unrestricted, null)).toBe('allow')
  })

  test('default_exec_approval_requirement', () => {
    const restricted = restrictedOf()
    const unrestricted = unrestrictedOf()
    expect(defaultExecApprovalRequirement('never', restricted).kind).toBe('skip')
    expect(defaultExecApprovalRequirement('untrusted', unrestricted).kind).toBe('needs-approval')
    expect(defaultExecApprovalRequirement('on-request', restricted).kind).toBe('needs-approval')
    expect(defaultExecApprovalRequirement('on-request', unrestricted).kind).toBe('skip')
  })

  test('prompt_is_rejected_by_policy / wants_no_sandbox_approval', () => {
    expect(promptIsRejectedByPolicy('never')).toContain('disallowed')
    expect(promptIsRejectedByPolicy('on-request')).toBe(null)
    expect(promptIsRejectedByPolicy('untrusted')).toBe(null)
    expect(wantsNoSandboxApproval('untrusted')).toBe(true)
    expect(wantsNoSandboxApproval('never')).toBe(false)
    expect(wantsNoSandboxApproval('on-request')).toBe(false)
  })
})

describe('Codex — 补丁安全（safety.rs）', () => {
  const wwOf = () => buildFileSystemSandboxPolicy('workspace-write', { workspaceRoot: workspace })
  const roOf = () => buildFileSystemSandboxPolicy('read-only', { workspaceRoot: workspace })

  test('untrusted → ask；全可写 → auto-approve', () => {
    const ww = wwOf()
    expect(assessPatchSafety(ww, [path.join(workspace, 'a.ts')], 'untrusted')).toBe('ask-user')
    expect(assessPatchSafety(ww, [path.join(workspace, 'a.ts')], 'on-request')).toBe('auto-approve')
  })

  test('Never 下写拒绝文案逐字对齐', () => {
    const ww = wwOf()
    const ro = roOf()
    expect(assessPatchSafety(ro, [path.join(workspace, 'a.ts')], 'never')).toEqual({
      reject: 'writing is blocked by read-only sandbox; rejected by user approval settings',
    })
    // on-request 越界写 → ask（升级询问）
    expect(assessPatchSafety(ww, [outsideWorkspace], 'on-request')).toBe('ask-user')
    expect(assessPatchSafety(ww, [outsideWorkspace], 'never')).toEqual({
      reject: 'writing outside of the project; rejected by user approval settings',
    })
  })
})

describe('Codex — ApprovalStore（with_cached_approval）与 ReviewDecision', () => {
  test('ApprovedForSession 缓存命中；单次 Approved 不缓存', () => {
    const store = new ApprovalStore()
    const key = ApprovalStore.commandKey('git  status', workspace)
    expect(store.isApprovedForSession(key)).toBe(false)
    store.record(key, { type: 'approved' })
    expect(store.isApprovedForSession(key)).toBe(false)
    store.record(key, { type: 'approved-for-session' })
    expect(store.isApprovedForSession(key)).toBe(true)
    // key 规范化：多空格折叠 + cwd 绝对化
    expect(ApprovalStore.commandKey('git   status', workspace)).toBe(key)
  })
})

describe('Codex — PermissionEngine codex 路径（evaluate 矩阵）', () => {
  function makeEngine(approvalPolicy: string, sandboxMode: string) {
    const engine = new PermissionEngine({
      rules: [],
      codex: { approvalPolicy, sandboxMode },
    })
    engine.setWorkspaceRoot(workspace)
    return engine
  }

  test('on-request/workspace-write：常规命令放行、危险命令询问、写内放行、写外询问', () => {
    const engine = makeEngine('on-request', 'workspace-write')
    expect(engine.evaluate('run_command', { CommandLine: 'bun test' }, 'ask').behavior).toBe('allow')
    expect(engine.evaluate('run_command', { CommandLine: 'rm -f /tmp/x' }, 'ask').behavior).toBe('ask')
    expect(engine.evaluate('Write', { filePath: path.join(workspace, 'a.ts') }, 'ask').behavior).toBe('allow')
    expect(engine.evaluate('Write', { filePath: outsideWorkspace }, 'ask').behavior).toBe('ask')
  })

  test('回归守护：plan 模式写硬 deny（不被 Codex 矩阵的 ask 稀释）', () => {
    const engine = makeEngine('on-request', 'read-only') // plan 预设
    const result = engine.evaluate('Write', { filePath: path.join(workspace, 'a.ts') }, 'plan')
    expect(result.allowed).toBe(false)
    expect(result.behavior).toBe('deny')
    expect(result.reason).toContain('plan mode')
    // 读工具仍放行
    expect(engine.evaluate('view_file', { path: path.join(workspace, 'a.ts') }, 'plan').behavior).toBe('allow')
  })

  test('回归守护：plan 模式敏感路径写也 deny（独立审查发现的敏感写绕行缺口）', () => {
    const engine = makeEngine('on-request', 'read-only') // plan 预设
    const result = engine.evaluate('Write', { filePath: path.join(workspace, '.env.local') }, 'plan')
    expect(result.allowed).toBe(false)
    expect(result.behavior).toBe('deny')
    expect(result.reason).toContain('plan mode')
  })

  test('回归守护：敏感写与写矩阵对真实参数名 file_path 均生效（键遗漏的第二/三处）', () => {
    const engine = makeEngine('on-request', 'workspace-write')
    // 敏感写（ask 模式）：.env 用真实参数名也要触发 ask 而非矩阵 auto-approve
    const sensitive = engine.evaluate('Write', { file_path: path.join(workspace, '.env.production') }, 'ask')
    expect(sensitive.behavior).toBe('ask')
    // 写矩阵：越界 file_path 要走升级询问而非旧 mode 默认放行
    const outside = engine.evaluate('Write', { file_path: outsideWorkspace }, 'ask')
    expect(outside.behavior).toBe('ask')
    // 工作区内 file_path 正常放行
    expect(engine.evaluate('Write', { file_path: path.join(workspace, 'ok.ts') }, 'ask').behavior).toBe('allow')
  })

  test('回归守护：带路径限定符的规则能匹配真实参数名 file_path（独立审查发现的键遗漏）', () => {
    const engine = new PermissionEngine({
      rules: [{ ruleStr: 'Edit(src/**)', behavior: 'allow', source: 'session' }],
      codex: { approvalPolicy: 'untrusted', sandboxMode: 'workspace-write' },
    })
    engine.setWorkspaceRoot(workspace)
    // 真实写工具参数名是 file_path（cc 正名）——规则必须能命中
    const inSrc = engine.evaluate('Edit', { file_path: path.join(workspace, 'src', 'a.ts') }, 'ask')
    expect(inSrc.behavior).toBe('allow')
    expect(inSrc.matchingRule?.ruleStr).toBe('Edit(src/**)')
    // 规则未覆盖但仍在工作区可写根内：走矩阵 auto-approve（matchingRule 为空证明非规则放行）
    const uncovered = engine.evaluate('Edit', { file_path: path.join(workspace, 'docs', 'a.ts') }, 'ask')
    expect(uncovered.behavior).toBe('allow')
    expect(uncovered.matchingRule).toBeUndefined()
    // 真正越界（可写根外）：混合姿态 ask（升级询问）
    const outside = engine.evaluate('Edit', { file_path: outsideWorkspace }, 'ask')
    expect(outside.behavior).toBe('ask')
  })

  test('回归守护：默认 ask 预设保留 acceptEdits 语义（工作区内写自动放行）', () => {
    const engine = makeEngine('untrusted', 'workspace-write') // 默认 ask 预设
    expect(engine.evaluate('Write', { filePath: path.join(workspace, 'src', 'a.ts') }, 'ask').behavior).toBe('allow')
    expect(engine.evaluate('Edit', { filePath: path.join(workspace, 'b.ts') }, 'ask').behavior).toBe('allow')
    // 命令仍按 untrusted 姿态询问；越界写仍询问（升级）
    expect(engine.evaluate('run_command', { CommandLine: 'bun test' }, 'ask').behavior).toBe('ask')
    expect(engine.evaluate('Write', { filePath: outsideWorkspace }, 'ask').behavior).toBe('ask')
  })

  test('回归守护：bypass 预设（never+danger）写全放行；危险命令仍 Forbidden（对齐 Codex full-access/yolo 语义）', () => {
    const engine = makeEngine('never', 'danger-full-access')
    expect(engine.evaluate('Write', { filePath: 'C:\\Anywhere\\x.ts' }, 'bypass').behavior).toBe('allow')
    const rm = engine.evaluate('run_command', { CommandLine: 'rm -f x' }, 'bypass')
    expect(rm.behavior).toBe('deny')
    expect(rm.reason).toContain('rm -f style commands')
  })

  test('never：危险命令 forbidden（rm 文案逐字）、写内拒绝（read-only 文案）、MCP 拒绝（文案逐字）', () => {
    const engine = makeEngine('never', 'read-only')
    const rm = engine.evaluate('run_command', { CommandLine: 'rm -f x' }, 'ask')
    expect(rm.allowed).toBe(false)
    expect(rm.reason).toBe('rm -f style commands are not permitted. Use a safer approach')

    const write = engine.evaluate('Write', { filePath: path.join(workspace, 'a.ts') }, 'ask')
    expect(write.allowed).toBe(false)
    expect(write.reason).toBe('writing is blocked by read-only sandbox; rejected by user approval settings')

    const mcp = engine.evaluate('mcp__github__create_issue', {}, 'ask')
    expect(mcp.allowed).toBe(false)
    expect(mcp.reason).toBe('MCP tool call requires approval, but approval policy is never')
  })

  test('execpolicy 规则文件：allow 规则免审（amendment 语义）', () => {
    appendAllowPrefixRule(workspace, ['git', 'status'])
    const engine = makeEngine('untrusted', 'workspace-write')
    // 未信任策略：无规则 → ask；规则 allow → 直接放行
    expect(engine.evaluate('run_command', { CommandLine: 'npm install' }, 'ask').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'git status' }, 'ask').behavior).toBe('allow')
  })

  test('旧路径兼容：未配置 codex 时保持 cc 模式默认', () => {
    const engine = new PermissionEngine()
    engine.setWorkspaceRoot(workspace)
    expect(engine.hasCodexPolicy()).toBe(false)
    expect(engine.evaluate('view_file', { path: 'a.ts' }, 'ask').behavior).toBe('allow')
    expect(engine.evaluate('run_command', { CommandLine: 'bun test' }, 'ask').behavior).toBe('ask')
  })
})

describe('Codex — query HITL 集成（ApprovalStore 会话缓存 + amendment 写回）', () => {
  test('approved-for-session 后同命令不再询问；amendment 写回规则文件', async () => {
    const registry = new ToolRegistry()
    registry.registerTool({
      name: 'run_command',
      description: 'run a command',
      parameters: z.object({ CommandLine: z.string() }),
      isReadOnly: () => false,
      requiresApproval: () => true,
      execute: async () => 'ok',
    })

    const verdicts = [
      { approved: true, decision: 'approved-for-session' as const },
      { approved: true, decision: 'approved-execpolicy-amendment' as const, rulePrefix: ['npm', 'install'] },
    ]
    let approvalCalls = 0
    let step = 0
    const provider: ILLMProvider = {
      async chatStream(_messages: LLMMessage[]) {
        step += 1
        // step1 'npm install'（问→session 批准）；step2 同命令（缓存放行，不再问）；
        // step3 变体（问→amendment 批准并写回规则）；step4 同变体（缓存放行）；step5 结束
        const commands = ['npm install', 'npm install', 'npm install --verbose', 'npm install --verbose']
        const command = commands[step - 1]
        return {
          fullThinking: '',
          fullContent: '',
          toolCalls: command ? [{ id: `c${step}`, name: 'run_command', arguments: { CommandLine: command } }] : [],
        }
      },
    }

    const approvalStore = new ApprovalStore()
    const events: any[] = []
    const stream = query({
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'install deps' }],
      toolRegistry: registry,
      provider,
      workspaceRoot: workspace,
      permissionMode: 'ask',
      approvalStore,
      onApprovalRequired: async () => {
        approvalCalls += 1
        return verdicts[Math.min(approvalCalls - 1, verdicts.length - 1)] as any
      },
    })
    const terminal = await (async () => {
      while (true) {
        const next = await stream.next()
        if (next.done) return next.value
        events.push(next.value)
      }
    })()

    expect(terminal.reason).toBe('completed')
    expect(approvalCalls).toBe(2) // 第 1 次问（session 批准）；第 2 次问（不同命令 → amendment）；第 3 次同命令被缓存放行
    // amendment 已写回规则文件且可加载
    const { rules } = loadPrefixRules(workspace)
    expect(rules.some((r) => r.pattern[0] === 'npm' && r.pattern[1] === 'install')).toBe(true)
  }, 20000)
})

describe('Codex — 沙箱读写分离（query gate 集成）', () => {
  function makeGuard(ws: string) {
    const { SandboxGuard } = require('../src/main/agent/sandbox/SandboxGuard')
    return new SandboxGuard({ workspaceRoot: ws })
  }

  test('SandboxGuard 单元：readOnly 跳过工作区牢、敏感文件保护仍生效', () => {
    const guard = makeGuard(workspace)
    const outside = outsideWorkspace
    expect(guard.validateFileTarget(outside).passed).toBe(false) // 写仍拦
    expect(guard.validateFileTarget(outside, { readOnly: true }).passed).toBe(true) // 读全盘
    expect(guard.validateFileTarget(path.join(os.homedir(), '.ssh', 'id_rsa'), { readOnly: true }).passed).toBe(false)
    expect(guard.validateFileTarget('weird\0path', { readOnly: true }).passed).toBe(false)
  })

  test('query e2e：只读工具工作区外读取放行（Codex 读全盘语义）', async () => {
    const registry = new ToolRegistry()
    registry.registerTool({
      name: 'view_file',
      description: 'read a file',
      parameters: z.object({ file_path: z.string() }),
      isReadOnly: () => true,
      execute: async (args: any) => `CONTENT-OF:${args.file_path}`,
    })
    const outside = outsideWorkspace
    let step = 0
    const provider: ILLMProvider = {
      async chatStream() {
        step += 1
        return {
          fullThinking: '',
          fullContent: '',
          toolCalls: step === 1 ? [{ id: 'c1', name: 'view_file', arguments: { file_path: outside } }] : [],
        }
      },
    }
    const guard = makeGuard(workspace)
    const engine = new PermissionEngine({ codex: { approvalPolicy: 'untrusted', sandboxMode: 'workspace-write' } })
    engine.setWorkspaceRoot(workspace)
    const events: any[] = []
    const stream = query({
      messages: [{ role: 'user', content: 'read outside file' }],
      toolRegistry: registry,
      provider,
      workspaceRoot: workspace,
      sandboxGuard: guard,
      permissionEngine: engine,
      permissionMode: 'ask',
    })
    const terminal = await (async () => {
      while (true) {
        const next = await stream.next()
        if (next.done) return next.value
        events.push(next.value)
      }
    })()
    expect(terminal.reason).toBe('completed')
    const completed = events.find((e) => e.type === 'tool_call_complete')
    expect(completed?.result?.output).toContain('CONTENT-OF:')
  }, 20000)

  test('query e2e：受限模式越界写升级询问（ask→批准执行）；never 越界矩阵拒绝（文案逐字）', async () => {
    const registry = new ToolRegistry()
    registry.registerTool({
      name: 'Edit',
      description: 'edit a file',
      parameters: z.object({ file_path: z.string() }),
      isReadOnly: () => false,
      execute: async (args: any) => `EDITED:${args.file_path}`,
    })
    const outside = outsideWorkspace
    const guard = makeGuard(workspace)

    // 场景 A：on-request + workspace-write → 越界写升级 ask → 用户批准 → 执行
    let step = 0
    let asked = 0
    const providerA: ILLMProvider = {
      async chatStream() {
        step += 1
        return { fullThinking: '', fullContent: '', toolCalls: step === 1 ? [{ id: 'c1', name: 'Edit', arguments: { file_path: outside } }] : [] }
      },
    }
    const engineA = new PermissionEngine({ codex: { approvalPolicy: 'on-request', sandboxMode: 'workspace-write' } })
    engineA.setWorkspaceRoot(workspace)
    const eventsA: any[] = []
    const streamA = query({
      messages: [{ role: 'user', content: 'edit outside' }],
      toolRegistry: registry,
      provider: providerA,
      workspaceRoot: workspace,
      sandboxGuard: guard,
      permissionEngine: engineA,
      permissionMode: 'ask',
      onApprovalRequired: async () => {
        asked += 1
        return true
      },
    })
    const terminalA = await (async () => {
      while (true) {
        const next = await streamA.next()
        if (next.done) return next.value
        eventsA.push(next.value)
      }
    })()
    expect(terminalA.reason).toBe('completed')
    expect(asked).toBe(1) // 升级询问发生（而非沙箱硬拦）
    expect(eventsA.find((e) => e.type === 'tool_call_complete')?.result?.output).toContain('EDITED:')

    // 场景 B：never + workspace-write → 越界写被矩阵拒绝，文案逐字
    const engineB = new PermissionEngine({ codex: { approvalPolicy: 'never', sandboxMode: 'workspace-write' } })
    engineB.setWorkspaceRoot(workspace)
    let stepB = 0
    const providerB: ILLMProvider = {
      async chatStream() {
        stepB += 1
        return { fullThinking: '', fullContent: '', toolCalls: stepB === 1 ? [{ id: 'c2', name: 'Edit', arguments: { file_path: outside } }] : [] }
      },
    }
    const eventsB: any[] = []
    const streamB = query({
      messages: [{ role: 'user', content: 'edit outside' }],
      toolRegistry: registry,
      provider: providerB,
      workspaceRoot: workspace,
      sandboxGuard: guard,
      permissionEngine: engineB,
      permissionMode: 'bypass',
    })
    const terminalB = await (async () => {
      while (true) {
        const next = await streamB.next()
        if (next.done) return next.value
        eventsB.push(next.value)
      }
    })()
    const completedB = eventsB.find((e) => e.type === 'tool_call_complete')
    expect(completedB?.result?.error).toContain('writing outside of the project; rejected by user approval settings')
  }, 30000)
})
