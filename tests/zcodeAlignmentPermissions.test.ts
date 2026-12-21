import { describe, expect, test, beforeEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { isDangerousCommand } from '../src/main/agent/permissions/codexPolicy'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import { normalizePermissionMode } from '../src/shared/types'

/**
 * 2026-11-04 ZCode 权限审批对齐（调研 → 三缺口修复）：
 * - G1 always-allow：后端 decision 消费由 codexPermissions.test.ts HITL 集成测试覆盖；
 *   UI 链路见 tests/dom/ApprovalCardAlwaysAllow.domtest.tsx
 * - G2 guarded 档：on-request + danger-full-access 预设 + git 破坏性子命令启发
 *   （危险 = 单次询问；bypass(never) 下同类命令是硬拒）
 * - G3 ask 档只读免提示：readonlyGate fail-closed 白名单豁免 untrusted 的 prompt 决策
 */

let workspace: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-zcode-align-'))
})

function makeEngine(
  approvalPolicy: 'untrusted' | 'on-request' | 'never',
  sandboxMode: 'workspace-write' | 'danger-full-access' | 'read-only'
) {
  const engine = new PermissionEngine({ rules: [], codex: { approvalPolicy, sandboxMode } })
  engine.setWorkspaceRoot(workspace)
  return engine
}

describe('G2 guarded 档（on-request + danger-full-access 预设）', () => {
  test('危险命令单次询问：rm -f / git reset --hard / push 强推 / clean -f', () => {
    const engine = makeEngine('on-request', 'danger-full-access')
    expect(engine.evaluate('run_command', { CommandLine: 'rm -f x' }, 'guarded').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'git reset --hard' }, 'guarded').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'git push -f origin main' }, 'guarded').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'git clean -fd' }, 'guarded').behavior).toBe('ask')
  })

  test('常规命令与写全部放行（bypass 语义），MCP 经模式默认放行', () => {
    const engine = makeEngine('on-request', 'danger-full-access')
    expect(engine.evaluate('run_command', { CommandLine: 'bun test' }, 'guarded').behavior).toBe('allow')
    expect(engine.evaluate('run_command', { CommandLine: 'git status' }, 'guarded').behavior).toBe('allow')
    expect(engine.evaluate('Write', { filePath: path.join(workspace, 'a.ts') }, 'guarded').behavior).toBe('allow')
    expect(engine.evaluate('mcp__github__create_issue', {}, 'guarded').behavior).toBe('allow')
  })

  test('对比守护：同一危险命令 guarded 询问、bypass(never) 硬拒', () => {
    const guarded = makeEngine('on-request', 'danger-full-access')
    expect(guarded.evaluate('run_command', { CommandLine: 'rm -f x' }, 'guarded').allowed).toBe(true)
    const bypass = makeEngine('never', 'danger-full-access')
    expect(bypass.evaluate('run_command', { CommandLine: 'rm -f x' }, 'bypass').allowed).toBe(false)
  })

  test('显式 deny 规则在 guarded 下仍最优先（fail-closed 顺序不变）', () => {
    const engine = new PermissionEngine({
      rules: [{ ruleStr: 'run_command(docker *)', behavior: 'deny', source: 'projectSettings' }],
      codex: { approvalPolicy: 'on-request', sandboxMode: 'danger-full-access' },
    })
    engine.setWorkspaceRoot(workspace)
    expect(engine.evaluate('run_command', { CommandLine: 'docker ps' }, 'guarded').behavior).toBe('deny')
  })
})

describe('git 破坏性子命令启发（isDangerousCommand 对齐 ZCode guarded git 规则）', () => {
  test('命中形态', () => {
    expect(isDangerousCommand('git reset --hard HEAD~3')).not.toBeNull()
    expect(isDangerousCommand('git push --force origin main')).not.toBeNull()
    expect(isDangerousCommand('git push origin +main')).not.toBeNull()
    expect(isDangerousCommand('git clean -fd')).not.toBeNull()
    expect(isDangerousCommand('git checkout .')).not.toBeNull()
    expect(isDangerousCommand('git restore .')).not.toBeNull()
    expect(isDangerousCommand('git stash clear')).not.toBeNull()
    expect(isDangerousCommand('git worktree remove -f wt')).not.toBeNull()
  })

  test('豁免与安全形态', () => {
    expect(isDangerousCommand('git status')).toBeNull()
    expect(isDangerousCommand('git log --oneline -5')).toBeNull()
    expect(isDangerousCommand('git push origin main')).toBeNull()
    expect(isDangerousCommand('git reset --soft HEAD~1')).toBeNull()
    expect(isDangerousCommand('git clean -n')).toBeNull()
    expect(isDangerousCommand('git push --help')).toBeNull()
    expect(isDangerousCommand('git restore --staged .')).toBeNull()
  })
})

describe('G3 ask 档只读免提示（readonlyGate 白名单豁免 untrusted prompt）', () => {
  test('可证只读命令免问', () => {
    const engine = makeEngine('untrusted', 'workspace-write')
    expect(engine.evaluate('run_command', { CommandLine: 'git status' }, 'ask').behavior).toBe('allow')
    expect(engine.evaluate('run_command', { CommandLine: 'ls -la' }, 'ask').behavior).toBe('allow')
    expect(engine.evaluate('run_command', { CommandLine: 'cat foo.txt' }, 'ask').behavior).toBe('allow')
    expect(engine.evaluate('run_command', { CommandLine: 'git log --oneline -5' }, 'ask').behavior).toBe('allow')
  })

  test('非只读仍询问：重定向 / 解释器 / 写形态 / 危险命令', () => {
    const engine = makeEngine('untrusted', 'workspace-write')
    expect(engine.evaluate('run_command', { CommandLine: 'echo hi > out.txt' }, 'ask').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'node -e "console.log(1)"' }, 'ask').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'sed -i "s/a/b/" f.txt' }, 'ask').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'bun test' }, 'ask').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'rm -f x' }, 'ask').behavior).toBe('ask')
    expect(engine.evaluate('run_command', { CommandLine: 'git push origin main' }, 'ask').behavior).toBe('ask')
  })
})

describe('PermissionMode 归一化（guarded 档）', () => {
  test('guarded 放行；未知值仍 fail-closed 到 ask', () => {
    expect(normalizePermissionMode('guarded')).toBe('guarded')
    expect(normalizePermissionMode('bypass')).toBe('bypass')
    expect(normalizePermissionMode('weird')).toBe('ask')
  })
})
