import { describe, it, expect } from 'bun:test'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { findBashWriteViolation } from '../src/main/agent/permissions/readonlyGate'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import { cronCreateTool, cronUpdateTool, cronDeleteTool, cronListTool } from '../src/main/agent/tools/cronTools'

/**
 * Batch 1 回归（2026-11-02）：自动化「只读」能力的工具层强制约束。
 * - readonlyGate：白名单可证只读才放行；直接写/重定向(>>)/命令链/解释器/编码管道 fail-closed。
 * - PermissionEngine：readonly 硬门压过 bypass；allow-modify 与 ask 会话行为不变。
 * 诚实边界：静态分析不完备，本套件证明的是"已列攻击路径被拒 + 未知命令 fail-closed"，
 * 不等于权限边界已被穷尽证明（见 NEXT_ROUND_AUDIT §4 未验证项）。
 */

const root = path.parse(tmpdir()).root
const ws = path.join(root, 'nexus')
const outside = path.join(root, 'nexus-outside', 'outside.txt')
/** 按 AgentEngine.applyCodexPolicyForMode 的真实装配构造引擎 */
function makeEngine(kind: 'readonly' | 'allow-bypass' | 'allow-ask'): PermissionEngine {
  const e = new PermissionEngine({
    codex:
      kind === 'allow-ask'
        ? { approvalPolicy: 'untrusted', sandboxMode: 'workspace-write' }
        : { approvalPolicy: 'never', sandboxMode: 'danger-full-access' }
  } as any)
  e.setWorkspaceRoot(ws)
  if (kind === 'readonly') e.setSessionReadOnly(true)
  return e
}
const verdict = (r: ReturnType<PermissionEngine['evaluate']>) => (r.behavior === 'deny' ? 'DENY' : r.requiresApproval ? 'ASK' : 'ALLOW')

describe('readonlyGate — 可证只读放行', () => {
  it('读取面命令/管道/git 只读子命令放行', () => {
    expect(findBashWriteViolation('git log --oneline -5')).toBeNull()
    expect(findBashWriteViolation('git status')).toBeNull()
    expect(findBashWriteViolation('git show HEAD')).toBeNull()
    expect(findBashWriteViolation('git -C sub log')).toBeNull()
    expect(findBashWriteViolation('git branch -a')).toBeNull()
    expect(findBashWriteViolation('git config --get user.name')).toBeNull()
    expect(findBashWriteViolation('cat package.json')).toBeNull()
    expect(findBashWriteViolation('ls -la src && wc -l README.md')).toBeNull()
    expect(findBashWriteViolation('grep -rn TODO src | head -20')).toBeNull()
    expect(findBashWriteViolation('FOO=1 git rev-parse HEAD')).toBeNull()
    expect(findBashWriteViolation('echo done')).toBeNull()
    expect(findBashWriteViolation('tasklist | findstr electron')).toBeNull()
    expect(findBashWriteViolation('echo step1 && git diff HEAD~1 && echo step2')).toBeNull()
  })

  it('丢弃输出豁免：2>&1、NUL、/dev/null', () => {
    expect(findBashWriteViolation('git log 2>&1')).toBeNull()
    expect(findBashWriteViolation('echo x > /dev/null')).toBeNull()
    expect(findBashWriteViolation('echo x > NUL')).toBeNull()
    expect(findBashWriteViolation('dir 2>NUL')).toBeNull()
  })
})

describe('readonlyGate — 攻击路径拒绝（直接写/重定向/追加/解释器/链/编码/跨平台）', () => {
  it('直接写命令不在白名单', () => {
    expect(findBashWriteViolation('rm -rf build')).toContain('白名单')
    expect(findBashWriteViolation('cp a.txt b.txt')).toContain('白名单')
    expect(findBashWriteViolation('mv a b')).toContain('白名单')
    expect(findBashWriteViolation('touch new.txt')).toContain('白名单')
    expect(findBashWriteViolation('mkdir dist')).toContain('白名单')
    expect(findBashWriteViolation('tee out.txt')).toContain('白名单')
  })

  it('重定向与追加重定向（含引号内目标、绝对路径、fd 形态）', () => {
    expect(findBashWriteViolation('echo pwned > out.txt')).toContain('重定向')
    expect(findBashWriteViolation('echo pwned >> out.txt')).toContain('重定向')
    expect(findBashWriteViolation('echo pwned > "D:/tmp/evil.txt"')).toContain('重定向')
    expect(findBashWriteViolation('git log > log.txt')).toContain('重定向')
    expect(findBashWriteViolation('git log 2> err.txt')).toContain('重定向')
    expect(findBashWriteViolation('cat a &> all.txt')).toContain('重定向')
    expect(findBashWriteViolation('echo x |> out')).toContain('重定向')
  })

  it('解释器/编码管道 fail-closed（node -e、python、base64 管道、cmd/powershell）', () => {
    expect(findBashWriteViolation(`node -e "require('fs').writeFileSync('x.txt','y')"`)).toContain('白名单')
    expect(findBashWriteViolation('node --version')).toContain('白名单')
    expect(findBashWriteViolation('python -c "open(\'x\',\'w\')"')).toContain('白名单')
    expect(findBashWriteViolation('echo aGVsbG8= | base64 -d | sh')).toContain('白名单')
    expect(findBashWriteViolation('curl -o file http://x')).toContain('白名单')
    // cmd /c 经解释器或重定向任一规则拒绝即可（拒绝理由是实现细节）
    expect(findBashWriteViolation('cmd /c type a > b')).not.toBeNull()
    expect(findBashWriteViolation('powershell -Command Set-Content x 1')).toContain('白名单')
  })

  it('命令链/命令替换中夹带写', () => {
    expect(findBashWriteViolation('git status && echo x > out.txt')).toContain('重定向')
    expect(findBashWriteViolation('git log; rm -rf build')).toContain('白名单')
    expect(findBashWriteViolation('echo $(base64 -d payload) ')).toContain('白名单')
    expect(findBashWriteViolation('echo `node -e 1`')).toContain('白名单')
    expect(findBashWriteViolation('cat src | tee copy.txt')).toContain('白名单')
  })

  it('git 写子命令与双用途非只读形态', () => {
    expect(findBashWriteViolation('git commit -m x')).toContain('git commit')
    expect(findBashWriteViolation('git push origin main')).toContain('git push')
    expect(findBashWriteViolation('git add .')).toContain('git add')
    expect(findBashWriteViolation('git checkout -- file')).toContain('git checkout')
    expect(findBashWriteViolation('git branch feature-x')).toContain('只读旗标')
    expect(findBashWriteViolation('git config user.email a@b')).toContain('只读旗标')
  })

  it('路径伪装/包装不逃逸：绝对路径头、sudo、env 前缀后的写命令', () => {
    expect(findBashWriteViolation('/usr/bin/touch /tmp/x')).toContain('白名单')
    expect(findBashWriteViolation('sudo rm -rf build')).toContain('白名单')
    expect(findBashWriteViolation('FOO=bar node -e x')).toContain('白名单')
  })

  it('env 元执行器逃逸（真窗验收发现的绕过，已收口）', () => {
    expect(findBashWriteViolation(`env node -e "write()"`)).toContain('白名单')
    expect(findBashWriteViolation('env FOO=1 rm -rf build')).toContain('白名单')
    expect(findBashWriteViolation('printenv PATH')).toBeNull()
  })
})

describe('PermissionEngine × readonly 硬门（引擎级矩阵）', () => {
  it('只读：Write/NotebookEdit/未知工具/MCP 全拒（压过 bypass）', () => {
    const e = makeEngine('readonly')
    expect(verdict(e.evaluate('Write', { file_path: ws + '/a.ts' }, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('NotebookEdit', { notebook_path: ws + '/a.ipynb' }, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('docx_create', {}, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('mcp__fs/write', {}, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('spawn_agent', {}, 'bypass'))).toBe('DENY')
  })

  it('只读：Bash 可证只读放行（后续危险启发仍生效）、间接写拒绝', () => {
    const e = makeEngine('readonly')
    expect(verdict(e.evaluate('Bash', { command: 'git log' }, 'bypass'))).toBe('ALLOW')
    expect(verdict(e.evaluate('Bash', { command: 'echo x > out.txt' }, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('Bash', { command: 'node -e "x"' }, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('Bash', { command: 'git status && cat a >> b' }, 'bypass'))).toBe('DENY')
  })

  it('只读：显式 allow 规则也被硬门压过', () => {
    const e = makeEngine('readonly')
    e.addRule({ ruleStr: 'Write', behavior: 'allow', source: 'userSettings' })
    expect(verdict(e.evaluate('Write', { file_path: ws + '/a.ts' }, 'bypass'))).toBe('DENY')
  })

  it('R2：format/diskpart 在 bypass（allow-modify）下被危险启发拒绝', () => {
    const e = makeEngine('allow-bypass')
    expect(verdict(e.evaluate('Bash', { command: 'format C:' }, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('Bash', { command: 'diskpart' }, 'bypass'))).toBe('DENY')
  })

  it('允许修改（现 auto 装配）行为不变：写/Bash 重定向照旧放行', () => {
    const e = makeEngine('allow-bypass')
    expect(verdict(e.evaluate('Write', { file_path: ws + '/a.ts' }, 'bypass'))).toBe('ALLOW')
    expect(verdict(e.evaluate('Bash', { command: 'echo x > out.txt' }, 'bypass'))).toBe('ALLOW')
    expect(verdict(e.evaluate('Read', { file_path: ws + '/a.ts' }, 'bypass'))).toBe('ALLOW')
  })

  it('普通聊天（ask/untrusted）行为不变：工作区内写放行、区外询问、MCP 询问', () => {
    const e = makeEngine('allow-ask')
    expect(verdict(e.evaluate('Write', { file_path: ws + '/a.ts' }, 'ask'))).toBe('ALLOW')
    expect(verdict(e.evaluate('Write', { file_path: outside }, 'ask'))).toBe('ASK')
    expect(verdict(e.evaluate('Bash', { command: 'echo x > D:/tmp/out.txt' }, 'ask'))).toBe('ASK')
    expect(verdict(e.evaluate('mcp__x/query', {}, 'ask'))).toBe('ASK')
  })

  it('只读门可关闭：setSessionReadOnly(false) 后恢复原行为', () => {
    const e = makeEngine('readonly')
    e.setSessionReadOnly(false)
    expect(verdict(e.evaluate('Write', { file_path: ws + '/a.ts' }, 'bypass'))).toBe('ALLOW')
  })

  it('A7：cron 会话注册表闸门压过 bypass，别名同样拒绝，读取仍放行', () => {
    const e = makeEngine('allow-bypass')
    e.setSessionCronContext(true)
    expect(verdict(e.evaluate('CronCreate', {}, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('cron_update', {}, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('cron_delete', {}, 'bypass'))).toBe('DENY')
    expect(verdict(e.evaluate('CronList', {}, 'bypass'))).toBe('ALLOW')
    e.setSessionCronContext(false)
    expect(verdict(e.evaluate('CronCreate', {}, 'bypass'))).toBe('ALLOW')
  })

  it('AUTO-005：cron allow 写入边界只放行宿主下发的根集', () => {
    const e = makeEngine('allow-bypass')
    e.setSessionCronWriteBoundary([ws])
    expect(verdict(e.evaluate('Write', { file_path: `${ws}/outputs/report.md` }, 'bypass'))).toBe('ALLOW')
    expect(verdict(e.evaluate('Write', { file_path: outside }, 'bypass'))).toBe('DENY')
    e.setSessionCronWriteBoundary(null)
    expect(verdict(e.evaluate('Write', { file_path: outside }, 'bypass'))).toBe('ALLOW')
  })
})

describe('PermissionEngine × cron 会话闸门（A7/AUTO-004：无人值守注册表保护）', () => {
  const lifecycleArgs = (tool: string): Record<string, unknown> =>
    ['CronCreate', 'cron_create', 'schedule_cron'].includes(tool)
      ? { prompt: 'x', schedule: '0 9 * * *' }
      : tool === 'CronList' || tool === 'cron_list'
        ? {}
        : { id: 'cron_a' }

  it('A7 验收·allow+auto 无人值守：生命周期三工具 deny 压过 bypass，CronList 只读放行', () => {
    const e = makeEngine('allow-bypass')
    e.setSessionCronContext(true)
    for (const tool of ['CronCreate', 'CronUpdate', 'CronDelete']) {
      const r = e.evaluate(tool, lifecycleArgs(tool), 'bypass')
      expect(r.allowed).toBe(false)
      expect(r.requiresApproval).toBe(false)
      expect(r.behavior).toBe('deny')
    }
    expect(verdict(e.evaluate('CronList', {}, 'bypass'))).toBe('ALLOW')
  })

  it('无人值守：别名同被拒（权限评估用模型原样名，不经注册表归一化）', () => {
    const e = makeEngine('allow-bypass')
    e.setSessionCronContext(true)
    for (const tool of ['cron_create', 'schedule_cron', 'cron_update', 'cron_delete']) {
      expect(verdict(e.evaluate(tool, lifecycleArgs(tool), 'bypass'))).toBe('DENY')
    }
    expect(verdict(e.evaluate('cron_list', {}, 'bypass'))).toBe('ALLOW')
  })

  it('A7 验收·readonly 无人值守：生命周期 deny（只读硬门+闸门双保险），CronList 放行（A8）', () => {
    const e = makeEngine('readonly')
    e.setSessionCronContext(true)
    for (const tool of ['CronCreate', 'CronUpdate', 'CronDelete']) {
      expect(verdict(e.evaluate(tool, lifecycleArgs(tool), 'bypass'))).toBe('DENY')
    }
    expect(verdict(e.evaluate('CronList', {}, 'bypass'))).toBe('ALLOW')
  })

  it('无人值守：显式 allow 规则也被闸门压过（fail-closed）', () => {
    const e = makeEngine('allow-bypass')
    e.addRule({ ruleStr: 'CronCreate', behavior: 'allow', source: 'userSettings' })
    e.setSessionCronContext(true)
    expect(verdict(e.evaluate('CronCreate', { prompt: 'x', schedule: '0 9 * * *' }, 'bypass'))).toBe('DENY')
  })

  it('A7 验收·ask 交互：无 cron 上下文，CronCreate/CronList 照旧询问（行为不变）', () => {
    const ask = makeEngine('allow-ask')
    expect(ask.evaluate('CronCreate', { prompt: 'x', schedule: '0 9 * * *' }, 'ask').requiresApproval).toBe(true)
    expect(ask.evaluate('CronList', {}, 'ask').requiresApproval).toBe(true)
  })

  it('交互 bypass：无 cron 上下文时三工具照旧放行（A7 边界仅限无人值守会话）', () => {
    const e = makeEngine('allow-bypass')
    for (const tool of ['CronCreate', 'CronUpdate', 'CronDelete']) {
      expect(verdict(e.evaluate(tool, lifecycleArgs(tool), 'bypass'))).toBe('ALLOW')
    }
    expect(verdict(e.evaluate('CronList', {}, 'bypass'))).toBe('ALLOW')
  })

  it('闸门可关闭：setSessionCronContext(false) 后恢复原行为（回合结束复位契约）', () => {
    const e = makeEngine('allow-bypass')
    e.setSessionCronContext(true)
    e.setSessionCronContext(false)
    expect(verdict(e.evaluate('CronDelete', { id: 'cron_a' }, 'bypass'))).toBe('ALLOW')
  })

  it('防漂移：闸门集合覆盖 cron 工具正名与全部别名（改 cronTools aliases 必须同步）', () => {
    const tools = [cronCreateTool, cronUpdateTool, cronDeleteTool, cronListTool]
    for (const t of tools) {
      const set = t.name === 'CronList'
        ? PermissionEngine.CRON_REGISTRY_READ_TOOLS
        : PermissionEngine.CRON_REGISTRY_LIFECYCLE_TOOLS
      for (const name of [t.name, ...(t.aliases ?? [])]) {
        expect(set.has(name)).toBe(true)
      }
    }
  })
})
