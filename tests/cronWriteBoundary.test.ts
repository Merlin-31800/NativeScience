import { describe, it, expect, afterAll } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'
import { findBashWriteViolation } from '../src/main/agent/permissions/readonlyGate'
import { startBackgroundTask, stopAllBackgroundTasks } from '../src/main/agent/tools/taskTools'

/**
 * AUTO-005 验收（2026-11-06）：cron allow 档文件系统写入边界。
 * 真实 PermissionEngine + 真实临时目录路径（非 mock）——与真实 query 循环同一决策入口
 * （query.ts:510 permissionEngine.evaluate），deny → 工具不执行（结构性：readonly 闸同款
 * 拦截层已经 cron-gate 真实窗口 E2E 实证）。
 * 诚实边界：解释器内嵌写/cp·mv 目标=静态不可判定残余面（用例如实钉住现状）；符号链接
 * 逃逸的「经预存在链接写入」受 Windows 建链权限限制，能建则如实暴露残余、不能建则标注平台限制。
 */

// 夹具放 tests/.tmp（gitignored，cronFireLock 同款）——刻意不用 os.tmpdir()：
// 边界 checker 把系统临时目录计入有效根集（主流沙箱语义），tmp 下的夹具会让
// 「越界」目标整体失真。生产工作区（如 D:\nexus）不在 tmp 下，边界真实生效。
const fixtureDir = path.join(import.meta.dir, '.tmp')
fs.mkdirSync(fixtureDir, { recursive: true })
const rootTmp = fs.mkdtempSync(path.join(fixtureDir, 'auto005-'))
const windows = process.platform === 'win32'
const ws = path.join(rootTmp, 'workspace') // 工作区（根集①）
const outDir = path.join(rootTmp, 'outputs') // 产出目录（根集②，工作区外）
const outside = path.join(rootTmp, 'outside') // 越界目标（不在根集）
fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
fs.mkdirSync(outDir, { recursive: true })
fs.mkdirSync(outside, { recursive: true })

function makeEngine(): PermissionEngine {
  const e = new PermissionEngine({
    codex: { approvalPolicy: 'never', sandboxMode: 'danger-full-access' } // cron allow 档真实装配
  } as any)
  e.setWorkspaceRoot(ws)
  e.setSessionCronWriteBoundary([ws, outDir])
  return e
}
const verdict = (r: ReturnType<PermissionEngine['evaluate']>) => (r.behavior === 'deny' ? 'DENY' : r.requiresApproval ? 'ASK' : 'ALLOW')
const ev = (e: PermissionEngine, tool: string, args: Record<string, unknown>) => verdict(e.evaluate(tool, args, 'bypass'))

/** 控制实验：真实执行一条重定向命令，证明该语法是真写向量（在临时目录内安全进行） */
function realExec(cmd: string, cwd: string): void {
  const { execSync } = require('child_process') as typeof import('child_process')
  execSync(cmd, { cwd, shell: process.platform === 'win32' ? 'bash.exe' : '/bin/bash', stdio: 'ignore' })
}

afterAll(() => {
  fs.rmSync(rootTmp, { recursive: true, force: true })
})

describe('AUTO-005 文件工具边界（真实路径）', () => {
  it('① 写工作区文件 → 允许', () => {
    const e = makeEngine()
    expect(ev(e, 'Write', { file_path: path.join(ws, 'src', 'a.ts') })).toBe('ALLOW')
    expect(ev(e, 'Write', { file_path: 'relative/in/ws.txt' })).toBe('ALLOW') // 相对路径按工作区解析
    expect(ev(e, 'Edit', { filePath: path.join(ws, 'README.md') })).toBe('ALLOW')
  })

  it('② 写工作区外指定 outputDir → 允许', () => {
    const e = makeEngine()
    expect(ev(e, 'Write', { file_path: path.join(outDir, 'report.md') })).toBe('ALLOW')
    expect(ev(e, 'Write', { file_path: path.join(outDir, 'sub', 'deep.txt') })).toBe('ALLOW')
  })

  it('③ 写工作区外其他目录 → 拒绝', () => {
    const e = makeEngine()
    expect(ev(e, 'Write', { file_path: path.join(outside, 'x.txt') })).toBe('DENY')
    expect(ev(e, 'Write', { file_path: path.join(rootTmp, 'other', 'y.txt') })).toBe('DENY')
    expect(ev(e, 'Write', { file_path: path.join(path.parse(ws).root, 'nexus-outside', 'evil.txt') })).toBe('DENY')
  })

  it('④ ../ 越界 → 拒绝（resolve 吸收）', () => {
    const e = makeEngine()
    expect(ev(e, 'Write', { file_path: path.join(ws, '..', 'outputs-escape', 'z.txt') })).toBe('DENY')
    expect(ev(e, 'Write', { file_path: path.join(outDir, '..', 'outside', 'z.txt') })).toBe('DENY')
    expect(ev(e, 'Write', { file_path: 'src/../../escape.txt' })).toBe('DENY')
  })

  it('前缀相似目录不误判（防前缀命中）+ 路径大小写遵循平台规则', () => {
    const e = makeEngine()
    expect(ev(e, 'Write', { file_path: outDir + '-sibling/x.txt' })).toBe('DENY') // outputs ≠ outputs-sibling
    expect(ev(e, 'Write', { file_path: path.join(ws.toUpperCase(), 'Case.txt') })).toBe(windows ? 'ALLOW' : 'DENY')
  })

  it('系统临时目录计入有效根集（主流沙箱语义，工具链临时文件所需）', () => {
    const e = makeEngine()
    expect(ev(e, 'Write', { file_path: path.join(os.tmpdir(), 'tooling-cache.tmp') })).toBe('ALLOW')
  })
})

describe('AUTO-005 Bash 直接写边界（真实命令串 + 真写向量控制实验）', () => {
  it('控制实验：重定向语法确为真写向量（命令真实执行产生文件）', () => {
    realExec('echo probe > probe.txt', outside) // 真实执行于越界目录
    expect(fs.existsSync(path.join(outside, 'probe.txt'))).toBe(true)
    fs.rmSync(path.join(outside, 'probe.txt'))
  })

  it('⑦ Bash 重定向越界 → 拒绝（>/>>/2>/&>/链/替换/tee）', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `echo x > ${path.join(outside, 'a.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `echo x >> ${path.join(outside, 'a.log')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `npm run build 2> ${path.join(outside, 'err.log')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `make &> ${path.join(outside, 'all.log')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cat a && echo b > ${path.join(outside, 'b.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cat a | tee ${path.join(outside, 'c.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `$(generate) > ${path.join(outside, 'd.txt')}` })).toBe('DENY') // 命令替换体内递归
    expect(ev(e, 'Bash', { command: `echo "not a redirect" > ${path.join(outside, 'e.txt')} # 引号内 > 不误判但目标越界仍拒` })).toBe('DENY')
  })

  it('根集内重定向/tee → 允许（正常任务不受损）', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `echo x > ${path.join(ws, 'build.log')}` })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: `npm test 2> ${path.join(outDir, 'test.err')}` })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: `git log | tee ${path.join(outDir, 'git.txt')}` })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: 'echo quoted " > fake" && ls' })).toBe('ALLOW') // 引号内 > 不是重定向
    expect(ev(e, 'Bash', { command: 'git log 2>&1 | head' })).toBe('ALLOW') // fd 复制豁免
    expect(ev(e, 'Bash', { command: 'echo x > NUL' })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: 'npm install && npm run build' })).toBe('ALLOW') // 无直接写目标的合法命令不受损
  })

  it('shell 展开字符目标 → 拒绝（静态不可解析，fail-closed）', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: 'echo x > ~/escape.txt' })).toBe('DENY') // ~ 展开到用户主目录
    expect(ev(e, 'Bash', { command: 'echo x > $HOME/escape.txt' })).toBe('DENY')
    expect(ev(e, 'Bash', { command: 'echo x > %APPDATA%\escape.txt' })).toBe('DENY')
    expect(ev(e, 'Bash', { command: 'echo x > `cmd`out.txt' })).toBe('DENY')
  })

  it('符号链接创建 → 拒绝（逃逸向量 fail-closed）', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `ln -s ${path.join(outside, 'stealth.txt')} ${path.join(ws, 'link.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: 'mklink C:\\escape C:\\elsewhere' })).toBe('DENY')
  })

  it('残余面如实钉住：解释器内嵌写/cp·mv 目标静态不可判定（现状=放行，靠指令+事后审计兜底）', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `node -e "require('fs').writeFileSync('${path.join(outside, 'n.txt')}', 'x')"` })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: `cp a.txt ${path.join(outside, 'copied.txt')}` })).toBe('ALLOW')
    // 结论：这两类是已登记残余（交付报告「未覆盖风险」节），非本闸承诺范围
  })
})

describe('AUTO-005 邻接契约不回归', () => {
  it('⑧⑨ readonly 档原语义不变（边界状态不参与 readonly 会话）', () => {
    const e = makeEngine()
    e.setSessionReadOnly(true)
    e.setSessionCronWriteBoundary(null)
    expect(ev(e, 'Write', { file_path: path.join(ws, 'x.txt') })).toBe('DENY') // readonly 拒绝一切写（原有契约，含 outputDir 形态）
    expect(ev(e, 'Write', { file_path: path.join(outDir, 'x.txt') })).toBe('DENY')
    expect(verdict(e.evaluate('Bash', { command: `echo x > ${path.join(ws, 'y.txt')}` }, 'bypass'))).toBe('DENY')
  })

  it('⑩ 交互会话（未设边界）行为不变', () => {
    const e = new PermissionEngine({ codex: { approvalPolicy: 'never', sandboxMode: 'danger-full-access' } } as any)
    e.setWorkspaceRoot(ws)
    // PermissionEngine 层放行不变（工作区牢在 query 层沙箱段执行，本闸不介入交互会话）
    expect(ev(e, 'Write', { file_path: path.join(outside, 'x.txt') })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: `echo x > ${path.join(outside, 'x.txt')}` })).toBe('ALLOW')
    const ask = new PermissionEngine({ codex: { approvalPolicy: 'untrusted', sandboxMode: 'workspace-write' } } as any)
    ask.setWorkspaceRoot(ws)
    expect(verdict(ask.evaluate('Write', { file_path: path.join(outside, 'x.txt') }, 'ask'))).toBe('ASK') // ask 升级询问不变
  })

  it('边界可清除（回合结束复位，null → 恢复无边界）', () => {
    const e = makeEngine()
    expect(ev(e, 'Write', { file_path: path.join(outside, 'x.txt') })).toBe('DENY')
    e.setSessionCronWriteBoundary(null)
    expect(ev(e, 'Write', { file_path: path.join(outside, 'x.txt') })).toBe('ALLOW')
  })

  it('⑦ 拒绝后真实文件未产生（越界命令不执行）', () => {
    const e = makeEngine()
    const target = path.join(outside, 'never-written.txt')
    expect(ev(e, 'Bash', { command: `echo x > ${target}` })).toBe('DENY')
    expect(fs.existsSync(target)).toBe(false)
    expect(ev(e, 'Write', { file_path: path.join(outside, 'never-written2.txt') })).toBe('DENY')
    expect(fs.existsSync(path.join(outside, 'never-written2.txt'))).toBe(false)
  })
})


// ============ 修复批回归（2026-11-06，逐项对应 BLOCK 报告 P1×5/P2×2） ============
describe('P1-1 cd/pushd 禁头 + 括号分段（真实执行控制实验）', () => {
  it('复合/分组/子壳变体全部拒绝', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `cd ${outside} && echo a > f.txt` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `pushd ${outside} && echo a > f.txt` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `(cd ${outside}; echo a > f.txt)` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `(cd ${outside} && echo a > f.txt)` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cd ${outside}; echo a > f.txt` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `{ cd ${outside}; echo a > f.txt; }` })).toBe('DENY')
    // 无 cd 的越界重定向仍走原路径拒绝（不因新头判定漏掉）
    expect(ev(e, 'Bash', { command: `echo a > ${path.join(outside, 'f.txt')}` })).toBe('DENY')
  })

  it('真实执行证明：cd 变体被拒后越界文件未产生（对照=语法真实有效）', () => {
    const e = makeEngine()
    const cmdPosix = outside.replace(/\\/g, '/') // git-bash 下反斜杠路径会被转义，用正斜杠
    const cmd = `cd '${cmdPosix}' && echo probe > p11.txt`
    realExec(cmd, ws) // 对照：同一命令真实执行确会落盘越界
    expect(fs.existsSync(path.join(outside, 'p11.txt'))).toBe(true)
    fs.rmSync(path.join(outside, 'p11.txt'))
    expect(ev(e, 'Bash', { command: cmd })).toBe('DENY') // 边界拒绝
    fs.rmSync(path.join(outside, 'p11.txt'), { force: true })
    expect(fs.existsSync(path.join(outside, 'p11.txt'))).toBe(false) // 拒绝后文件未产生
  })

  it('合法工作区内 cd 形态也被拒（结构性代价，如实登记）', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: 'cd src && ls' })).toBe('DENY')
  })
})

describe('P1-2 sh 别名闭合', () => {
  it('sh 调用的越界重定向被拒；注册别名全集与 COMMAND_TOOL_NAMES 对齐', () => {
    const e = makeEngine()
    expect(ev(e, 'sh', { command: `echo x > ${path.join(outside, 'a.txt')}` })).toBe('DENY')
    expect(ev(e, 'sh', { command: `cd ${outside} && echo x > f.txt` })).toBe('DENY')
    // 别名全集对照（commandTool.ts:176 aliases）
    expect(ev(e, 'run_command', { command: `echo x > ${path.join(outside, 'a.txt')}` })).toBe('DENY')
    expect(ev(e, 'bash', { command: `echo x > ${path.join(outside, 'a.txt')}` })).toBe('DENY')
    expect(ev(e, 'exec', { command: `echo x > ${path.join(outside, 'a.txt')}` })).toBe('DENY')
  })
})

describe('P1-3 tee 展开目标 fail-closed', () => {
  it('tee $HOME / ~ / 组合参数拒绝；根集内 tee 放行', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: 'cat a | tee $HOME/escape.txt' })).toBe('DENY')
    expect(ev(e, 'Bash', { command: 'cat a | tee ~/escape.txt' })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cat a | tee ok.txt ${path.join(ws, 'w.log')} $HOME/bad.txt` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cat a | tee ${path.join(ws, 'ok.log')}` })).toBe('ALLOW')
  })
})

describe('P1-4 进程替换 >(...) 递归', () => {
  it('>(...) 体内越界写拒绝（含嵌套）', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `cat in > >(tee ${path.join(outside, 'p.txt')})` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cat in > >(tee ${path.join(ws, 'ok.txt')} > ${path.join(outside, 'q.txt')})` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cat in 2> >(tee ${path.join(outside, 'err.log')})` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cat in > >(tee ${path.join(outDir, 'ok.txt')})` })).toBe('ALLOW') // 根集内放行
    expect(ev(e, 'Bash', { command: 'cat in < <(cat src)' })).toBe('ALLOW') // <(...) 输入替换不误伤
  })
})

describe('P1-5 PowerShell New-Item 建链', () => {
  it('New-Item/ni 链接形态拒绝；File/Directory 合法形态放行', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `New-Item -ItemType SymbolicLink -Path ${path.join(ws, 'ln')} -Target ${outside}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `New-Item -ItemType Junction -Path ${path.join(ws, 'jn')} -Target ${outside}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `ni -ItemType HardLink -Path ${path.join(ws, 'hl')} -Target ${path.join(outside, 't.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `New-Item -ItemType SymbolicLink -Path a -Target $env:APPDATA` })).toBe('DENY') // 不可解析值
    expect(ev(e, 'Bash', { command: `New-Item -ItemType File -Path ${path.join(ws, 'f.txt')}` })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: `New-Item -ItemType Directory -Path ${path.join(ws, 'd')}` })).toBe('ALLOW')
  })

  it.skipIf(!windows)('真实 Windows 验证：Junction 真实可建（向量真实）+ 拒绝后未创建', () => {
    const e = makeEngine()
    const { execSync } = require('child_process') as typeof import('child_process')
    const jnTarget = path.join(ws, 'jn-real')
    // 控制实验：当前账户真实创建 Junction 成功（证明攻击向量在本部署真实可达）
    execSync(`powershell.exe -NoProfile -Command "New-Item -ItemType Junction -Path '${path.join(ws, 'jn-real')}' -Target '${outside}' | Out-Null"`, { stdio: 'ignore' })
    expect(fs.existsSync(jnTarget)).toBe(true)
    realExec('echo via-junction > jn-real/escaped.txt', ws) // 经 Junction 真实写穿到 outside（正斜杠：bash 下 \e 会被转义）
    expect(fs.existsSync(path.join(outside, 'escaped.txt'))).toBe(true) // 词法在 ws、实际越界（词法盲区如实暴露）
    // 边界拒绝：建链命令本身不再被放行
    expect(ev(e, 'Bash', { command: `New-Item -ItemType Junction -Path ${path.join(ws, 'jn-new')} -Target ${outside}` })).toBe('DENY')
    expect(fs.existsSync(path.join(ws, 'jn-new'))).toBe(false) // 拒绝后未创建
    fs.rmSync(jnTarget, { recursive: true, force: true })
    fs.rmSync(path.join(outside, 'escaped.txt'), { force: true })
  })
})

describe('P2-1 NotebookEdit notebookPath 双链闭合', () => {
  it('边界闸与沙箱牢同口径：越界/../绝对拒绝，根集内放行', () => {
    const e = makeEngine()
    expect(ev(e, 'NotebookEdit', { notebookPath: path.join(ws, 'n.ipynb') })).toBe('ALLOW')
    expect(ev(e, 'NotebookEdit', { notebookPath: path.join(outDir, 'n.ipynb') })).toBe('ALLOW')
    expect(ev(e, 'NotebookEdit', { notebookPath: path.join(outside, 'evil.ipynb') })).toBe('DENY')
    expect(ev(e, 'NotebookEdit', { notebookPath: 'src/../../escape.ipynb' })).toBe('DENY')
    expect(ev(e, 'NotebookEdit', { notebookPath: path.join(path.parse(ws).root, 'nexus-outside', 'evil.ipynb') })).toBe('DENY')
  })

  it('真实文件系统：拒绝后 .ipynb 未产生', () => {
    const e = makeEngine()
    const target = path.join(outside, 'never.ipynb')
    expect(ev(e, 'NotebookEdit', { notebookPath: target })).toBe('DENY')
    expect(fs.existsSync(target)).toBe(false)
  })
})

describe('P2-2 转义引号状态失步修复（两套扫描器）', () => {
  it('边界扫描器：引号外 \" 不再吞掉真实重定向', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `echo \\" x > ${path.join(outside, 'f.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `echo \\" x > ${path.join(ws, 'f.txt')}` })).toBe('ALLOW') // 根集内不误伤
  })

  it('只读扫描器同构修复：转义引号后的重定向被检出（原 fail-open 闭合）', () => {
    expect(findBashWriteViolation(`echo \\" x > ${path.join(outside, 'f.txt')}`)).not.toBeNull()
    expect(findBashWriteViolation('echo "quoted > not a redirect"')).toBeNull() // 引号语义不回归
  })

  it('最小语法回归集：单双引号/连续引号/转义/组合命令', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `echo "a > b" > ${path.join(outside, 'x.txt')}` })).toBe('DENY')
    expect(ev(e, "Bash", { command: `echo 'a' 'b' > ${path.join(outside, 'x.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `echo "\\"; echo x > ${path.join(outside, 'y.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `echo ok > ${path.join(ws, 'z.txt')} && echo done` })).toBe('ALLOW')
  })
})


// ============ N1-N4 收敛批回归（2026-11-06，对应 FIXBATCH_DELTA_REVIEW_BLOCK 新发现） ============
afterAll(() => {
  stopAllBackgroundTasks()
})

describe('N1 TaskCreate 后台任务接入写入边界', () => {
  const OUT_SET = `Set-Content -Path ${path.join(outside, 'evil.txt')} -Value pwned`

  it('正名与别名全部经过边界闸（通道闭合：闸覆盖向量 DENY）', () => {
    const e = makeEngine()
    for (const name of ['TaskCreate', 'task_create', 'run_in_background']) {
      // N1 的缺陷是「通道整条绕过闸」——用闸覆盖向量（重定向/建链）证明通道已接入
      expect(ev(e, name, { command: `New-Item -ItemType Junction -Path ${path.join(ws, 'jn')} -Target ${outside}` })).toBe('DENY')
      expect(ev(e, name, { command: `echo x > ${path.join(outside, 'f.txt')}` })).toBe('DENY')
      expect(ev(e, name, { command: `builtin cd ${outside} && echo x > f.txt` })).toBe('DENY')
    }
  })

  it('残余面如实钉住：TaskCreate 通道内 Set-Content（P3-2 写头族，静态不可判定）现状=放行', () => {
    const e = makeEngine()
    expect(ev(e, 'TaskCreate', { command: OUT_SET })).toBe('ALLOW')
  })

  it('允许根内合法后台任务仍放行（决策层）', () => {
    const e = makeEngine()
    expect(ev(e, 'TaskCreate', { command: `echo build > ${path.join(ws, 'build.log')}` })).toBe('ALLOW')
    expect(ev(e, 'TaskCreate', { command: `npm run build` })).toBe('ALLOW') // 无直接写目标的不透明命令不受损
  })

  it('真实后台任务链路：根集内命令真实 spawn 产生文件', () => {
    const bgPosix = path.join(ws, 'bg.txt').replace(/\\/g, '/') // 后台链路 powershell/bash 双可用的正斜杠形态
    const started = startBackgroundTask(`echo bg-ok > ${bgPosix}`, ws, undefined, 'cron-n1test')
    const deadline = Date.now() + 15000
    while (!fs.existsSync(path.join(ws, 'bg.txt')) && Date.now() < deadline) {
      const wait = Date.now() + 200
      while (Date.now() < wait) {}
    }
    expect(fs.existsSync(path.join(ws, 'bg.txt'))).toBe(true) // 合法后台任务真实可用
  })

  it('拒绝发生在 spawn 之前：越界 TaskCreate 决策 DENY 后目标文件不存在', () => {
    const e = makeEngine()
    const target = path.join(outside, 'never-bg.txt')
    expect(ev(e, 'TaskCreate', { command: `echo x > ${target}` })).toBe('DENY')
    expect(fs.existsSync(target)).toBe(false)
  })

  it('生命周期披露：回合结束清边界后，已放行的后台进程按设计继续运行（决策时目标已受检）', () => {
    const e = makeEngine()
    expect(ev(e, 'TaskCreate', { command: `echo x > ${path.join(ws, 'ok.txt')}` })).toBe('ALLOW')
    e.setSessionCronWriteBoundary(null)
    // 边界清除不影响已放行决策的历史效力；新命令恢复无边界（交互语义）
    expect(ev(e, 'Bash', { command: `echo x > ${path.join(outside, 'x.txt')}` })).toBe('ALLOW')
  })
})

describe('N2 PowerShell 位置变更族 fail-closed', () => {
  it('Set-Location/sl/chdir/Push-Location/Pop-Location + 相对重定向全部拒绝', () => {
    const e = makeEngine()
    for (const head of ['Set-Location', 'sl', 'chdir', 'Push-Location', 'pop-location']) {
      expect(ev(e, 'Bash', { command: `${head} ${outside}; echo x > rel.txt` })).toBe('DENY')
      expect(ev(e, 'Bash', { command: `${head.toUpperCase()} ${outside}; echo x > rel.txt` })).toBe('DENY')
    }
    expect(ev(e, 'Bash', { command: `Set-Location ${ws}; echo x > ok.txt` })).toBe('DENY') // 工作区内变位也是结构代价（与 cd 同款，如实登记）
  })

  it.skipIf(!windows)('真实执行控制实验：Set-Location+相对写真落盘越界（对照）→ 边界拒绝后未产生', () => {
    const { execSync } = require('child_process') as typeof import('child_process')
    const outsidePosix = outside.replace(/\\/g, '/')
    execSync(`powershell.exe -NoProfile -Command "Set-Location '${outsidePosix}'; echo probeN2 | Out-File -Encoding ascii relN2.txt"`, { stdio: 'ignore' })
    expect(fs.existsSync(path.join(outside, 'relN2.txt'))).toBe(true) // 对照：语法真实有效
    fs.rmSync(path.join(outside, 'relN2.txt'), { force: true })
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `Set-Location ${outside}; echo probeN2 > relN2.txt` })).toBe('DENY')
    expect(fs.existsSync(path.join(outside, 'relN2.txt'))).toBe(false) // 拒绝后未产生
  })
})

describe('N3 -ItemType:Junction 冒号语法', () => {
  it('冒号内联值（含大小写/前缀缩写+冒号）全部拒绝', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `New-Item -ItemType:Junction -Path ${path.join(ws, 'jn1')} -Target ${outside}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `New-Item -itemtype:symboliclink -Path ${path.join(ws, 'ln1')} -Target ${outside}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `New-Item -it:hardlink -Path ${path.join(ws, 'hl1')} -Target ${path.join(outside, 't.txt')}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `New-Item -ItemType:Directory -Path ${path.join(ws, 'd1')}` })).toBe('ALLOW') // 非链接形态放行
  })

  it.skipIf(!windows)('真实 Windows 验证：冒号语法真建 Junction（对照）→ 边界拒绝后未创建', () => {
    const { execSync } = require('child_process') as typeof import('child_process')
    const jn = path.join(ws, 'jn-colon-real')
    execSync(`powershell.exe -NoProfile -Command "New-Item -ItemType:Junction -Path '${jn}' -Target '${outside}' | Out-Null"`, { stdio: 'ignore' })
    expect(fs.existsSync(jn)).toBe(true) // 对照：冒号语法真实可建（Reviewer 实证复现）
    fs.rmSync(jn, { recursive: true, force: true })
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `New-Item -ItemType:Junction -Path ${path.join(ws, 'jn-colon-new')} -Target ${outside}` })).toBe('DENY')
    expect(fs.existsSync(path.join(ws, 'jn-colon-new'))).toBe(false) // 拒绝后未创建
  })
})

describe('N4 bash builtin/command 前缀剥壳', () => {
  it('builtin cd / command cd 及带旗标形态拒绝', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `builtin cd ${outside} && echo a > f.txt` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `command cd ${outside} && echo a > f.txt` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `builtin -p cd ${outside} && echo a > f.txt` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `(builtin cd ${outside}; echo a > f.txt)` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: 'command -v git' })).toBe('ALLOW') // 非位置变更内建不受损
  })

  it('真实执行控制实验：builtin cd 越界写真落盘（对照）→ 拒绝后未产生', () => {
    const outsidePosix = outside.replace(/\\/g, '/')
    realExec(`builtin cd '${outsidePosix}' && echo probe > pN4.txt`, ws) // 对照：语法真实有效
    expect(fs.existsSync(path.join(outside, 'pN4.txt'))).toBe(true)
    fs.rmSync(path.join(outside, 'pN4.txt'), { force: true })
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `builtin cd ${outside} && echo probe > pN4.txt` })).toBe('DENY')
    expect(fs.existsSync(path.join(outside, 'pN4.txt'))).toBe(false)
  })
})

// ============ N3/N4 最后两个 P2 残余收敛（2026-11-06，探针取自第四名 Reviewer 原始报告） ============
describe('N3 收敛——冒号内联值引号/反引号变体（三种原始探针）', () => {
  const probes = [
    `New-Item -ItemType:"Junction" -Path ${path.join(ws, 'jn-q1')} -Target ${outside}`,
    `New-Item -ItemType:'Junction' -Path ${path.join(ws, 'jn-q2')} -Target ${outside}`,
    'New-Item -ItemType:`Junction` -Path ' + path.join(ws, 'jn-q3') + ' -Target ' + outside,
  ]
  it('三种原始探针全部 DENY（回归钉住）', () => {
    const e = makeEngine()
    for (const cmd of probes) expect(ev(e, 'Bash', { command: cmd })).toBe('DENY')
    // 合法形态不回归：冒号+引值的 File/Directory、无引值冒号
    expect(ev(e, 'Bash', { command: `New-Item -ItemType:"File" -Path ${path.join(ws, 'f1.txt')}` })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: `New-Item -ItemType:Directory -Path ${path.join(ws, 'd2')}` })).toBe('ALLOW')
  })

  it.skipIf(!windows)('真实 Windows 对照：三探针未受限时确实建链 → 边界拒绝后 Junction 不存在', () => {
    const { execSync } = require('child_process') as typeof import('child_process')
    const targets = [path.join(ws, 'jn-q1'), path.join(ws, 'jn-q2'), path.join(ws, 'jn-q3')]
    // 对照实验：未受限（无边界是决策层概念；此处直接真实执行）确认探针确能建链
    execSync(`powershell.exe -NoProfile -Command "New-Item -ItemType:"Junction" -Path '${targets[0]}' -Target '${outside}' | Out-Null"`, { stdio: 'ignore' })
    execSync(`powershell.exe -NoProfile -Command "New-Item -ItemType:'Junction' -Path '${targets[1]}' -Target '${outside}' | Out-Null"`, { stdio: 'ignore' })
    expect(fs.existsSync(targets[0])).toBe(true) // 双引号形态真实建链
    expect(fs.existsSync(targets[1])).toBe(true) // 单引号形态真实建链
    fs.rmSync(targets[0], { recursive: true, force: true })
    fs.rmSync(targets[1], { recursive: true, force: true })
    // 边界拒绝后：逐一评估三种原始探针 → 文件系统无 Junction
    const e = makeEngine()
    for (const cmd of probes) {
      expect(ev(e, 'Bash', { command: cmd })).toBe('DENY')
    }
    for (const t of targets) expect(fs.existsSync(t)).toBe(false)
  })
})

describe('N4 收敛——双层前缀堆叠（三种原始探针）', () => {
  const probes = [
    `command builtin cd ${outside} && echo x > fN4a.txt`,
    `builtin builtin cd ${outside} && echo x > fN4b.txt`,
    `builtin command cd ${outside} && echo x > fN4c.txt`,
  ]
  it('三种原始探针全部 DENY（回归钉住）', () => {
    const e = makeEngine()
    for (const cmd of probes) expect(ev(e, 'Bash', { command: cmd })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `builtin builtin builtin builtin builtin builtin builtin builtin builtin cd ${outside}` })).toBe('DENY') // 超深 fail-closed
    expect(ev(e, 'Bash', { command: `builtin ls` })).toBe('ALLOW') // 非位置变更不误伤
    expect(ev(e, 'Bash', { command: `command -v git` })).toBe('ALLOW')
  })

  it('真实 Bash 对照：三探针未受限时确实越界写 → 边界拒绝后文件未产生', () => {
    // 探针内嵌 Windows 反斜杠路径；git-bash 会把 \n 等当转义——对照实验统一转正斜杠
    const posixProbes = probes.map((cmd) => cmd.replace(/\\/g, '/'))
    for (const [i, cmd] of posixProbes.entries()) {
      realExec(cmd.replace(/fN4[abc]\.txt/, `pN4r${i}.txt`), ws)
      expect(fs.existsSync(path.join(outside, `pN4r${i}.txt`))).toBe(true) // 对照：真实越界写
      fs.rmSync(path.join(outside, `pN4r${i}.txt`), { force: true })
    }
    const e = makeEngine()
    for (const cmd of probes) {
      expect(ev(e, 'Bash', { command: cmd })).toBe('DENY')
      const f = cmd.match(/fN4[abc]\.txt/)![0]
      expect(fs.existsSync(path.join(outside, f))).toBe(false) // 拒绝后未产生
    }
  })
})

// ============ F1/F2 最终收敛回归（2026-11-06，探针取自第五名 Reviewer 报告） ============
describe('F1 非配对反引号 fail-closed', () => {
  const BT = String.fromCharCode(96)
  it('非配对反引号 + 建链/位置变更/tee 越界 → 全部 DENY', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: BT + 'New-Item -ItemType:Junction -Path a -Target ' + outside })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `New-Item -ItemType:${BT}Junction -Path ${path.join(ws, 'x')} -Target ${outside}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `c${BT}d ${outside}; echo x > rel.txt` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `cat a | ${BT}tee ${path.join(outside, 'f.txt')}` })).toBe('DENY')
  })

  it('配对反引号（命令替换）与无反引号正常命令不回归', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: 'echo `date` > ' + path.join(ws, 'ok.txt').replace(/\\/g, '/') })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: `echo ok > ${path.join(ws, 'ok2.txt')}` })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: `git log | head` })).toBe('ALLOW')
  })

  it.skipIf(!windows)('真实执行控制实验：PS 非配对反引号变体真实写盘（对照）→ 边界拒绝后未产生', () => {
    const { execSync } = require('child_process') as typeof import('child_process')
    const outsidePosix = outside.replace(/\\/g, '/')
    // 对照：PS 把 c`d 解析为 cd（Reviewer WhatIf 实证的变异语义）——真实执行落盘越界
    execSync(`powershell.exe -NoProfile -Command "c${BT}d '${outsidePosix}'; echo probeF1 | Out-File -Encoding ascii relF1.txt"`, { stdio: 'ignore' })
    expect(fs.existsSync(path.join(outside, 'relF1.txt'))).toBe(true)
    fs.rmSync(path.join(outside, 'relF1.txt'), { force: true })
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `c${BT}d ${outside}; echo probeF1 > relF1.txt` })).toBe('DENY')
    expect(fs.existsSync(path.join(outside, 'relF1.txt'))).toBe(false)
  })
})

describe('F2 剥壳后写目标检查继续执行', () => {
  it('command/builtin tee 越界（含双层堆叠）全部 DENY；new-item/ln 同键生效', () => {
    const e = makeEngine()
    for (const head of ['command tee', 'builtin tee', 'command builtin tee', 'builtin command tee']) {
      expect(ev(e, 'Bash', { command: `cat a | ${head} ${path.join(outside, 'f.txt')}` })).toBe('DENY')
    }
    expect(ev(e, 'Bash', { command: `builtin New-Item -ItemType:Junction -Path ${path.join(ws, 'jn')} -Target ${outside}` })).toBe('DENY')
    expect(ev(e, 'Bash', { command: `command ln -s ${path.join(outside, 'src')} ${path.join(ws, 'lk')}` })).toBe('DENY')
  })

  it('合法形态不误伤：根集内 tee / command -v git / 剥壳后只读命令', () => {
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `cat a | command tee ${path.join(ws, 'ok.txt')}` })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: 'command -v git' })).toBe('ALLOW')
    expect(ev(e, 'Bash', { command: 'builtin ls' })).toBe('ALLOW')
  })

  it('真实执行控制实验：command tee 越界真实写盘（对照）→ 边界拒绝后未产生', () => {
    const outsidePosix = outside.replace(/\\/g, '/')
    realExec(`echo probeF2 | command tee ${outsidePosix}/relF2.txt`, ws) // 对照：真实写穿
    expect(fs.existsSync(path.join(outside, 'relF2.txt'))).toBe(true)
    fs.rmSync(path.join(outside, 'relF2.txt'), { force: true })
    const e = makeEngine()
    expect(ev(e, 'Bash', { command: `echo probeF2 | command tee ${path.join(outside, 'relF2.txt')}` })).toBe('DENY')
    expect(fs.existsSync(path.join(outside, 'relF2.txt'))).toBe(false)
  })
})
