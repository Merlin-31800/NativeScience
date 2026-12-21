import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { grepTool } from '../src/main/agent/tools/globGrepTools'
import {
  runCommandTool,
  resolveShellConfig,
  parseSimpleReadCommand,
  persistedCwdFile,
} from '../src/main/agent/tools/commandTool'
import { replaceFileContentTool } from '../src/main/agent/tools/fileTools'
import { clearFileStates } from '../src/main/agent/tools/fileState'

/**
 * 基础工具 P1 第二批契约测试（审查报告 §十二 修复记录）：
 * - P1-9b Grep -o（only-matching，同行多匹配逐条）与 multiline（跨行匹配）
 * - P1-11 Bash 持久 cwd（成功命令回写 pwd；cd 跨调用保持）
 * - P1-12 Bash 非零退出走正常结果通道（首行 Exit code: N，ZCode 语义）
 * - P1-13 Bash read-state 回填（cat/head/tail/sed 单文件读；管道/重定向不回填）
 * - shell 覆盖（NEXUS_BASH_SHELL）与回填解析器单元
 */

let workspace = ''
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-b2-'))
  clearFileStates()
})
afterEach(() => {
  clearFileStates()
  fs.rmSync(workspace, { recursive: true, force: true })
})

const ctx = () => ({ workspaceRoot: workspace }) as any

describe('P1-9b Grep -o 与 multiline', () => {
  it('-o：同行多匹配逐条输出，不输出整行', async () => {
    fs.writeFileSync(path.join(workspace, 'o.txt'), 'aaa bbb aaa\nbbb\n', 'utf-8')
    const out = await grepTool.execute!(
      { pattern: 'a+', '-o': true, output_mode: 'content' } as any,
      ctx()
    )
    const text = String(out)
    expect(text).toContain('o.txt:1:aaa')
    // 两个 aaa 都是独立条目（旧实现按行只会有一条）
    expect(text.match(/o\.txt:1:aaa/g)?.length).toBe(2)
    expect(text).not.toContain('bbb')
  })

  it('-o + count：按匹配行数计数（rg -c / ZCode 非 content 模式仅 -c）', async () => {
    fs.writeFileSync(path.join(workspace, 'c.txt'), 'aaa bbb aaa\n', 'utf-8')
    const out = await grepTool.execute!(
      { pattern: 'a+', '-o': true, output_mode: 'count' } as any,
      ctx()
    )
    expect(String(out)).toContain('c.txt:1')
  })

  it('-o 零宽匹配不产出条目（rg 只输出非空匹配段）', async () => {
    fs.writeFileSync(path.join(workspace, 'zw.txt'), 'xyz\n', 'utf-8')
    const out = await grepTool.execute!(
      { pattern: 'a*', '-o': true, output_mode: 'content' } as any,
      ctx()
    )
    expect(String(out)).toBe('No matches found')
  })

  it('-o 与 -C 组合：匹配段逐条 + 上下文整行', async () => {
    fs.writeFileSync(path.join(workspace, 'oc.txt'), 'l1\nhit here\nl3\nhit again\n', 'utf-8')
    const out = await grepTool.execute!(
      { pattern: 'hit', '-o': true, '-C': 1, output_mode: 'content' } as any,
      ctx()
    )
    const text = String(out)
    expect(text).toContain('oc.txt:2:hit') // 匹配段（非整行 "hit here"）
    expect(text).toContain('oc.txt:1:l1') // 上下文整行
    expect(text).toContain('oc.txt:3:l3')
    expect(text).toContain('oc.txt:4:hit')
  })

  it('multiline：跨行匹配命中（默认模式搜不到）', async () => {
    fs.writeFileSync(path.join(workspace, 'ml.txt'), 'start\nmiddle\nend\n', 'utf-8')
    const noFlag = await grepTool.execute!(
      { pattern: 'start.*end', output_mode: 'files_with_matches' } as any,
      ctx()
    )
    expect(String(noFlag)).toBe('No files found')
    const withFlag = await grepTool.execute!(
      { pattern: 'start.*end', multiline: true, output_mode: 'content' } as any,
      ctx()
    )
    const text = String(withFlag)
    expect(text).toContain('ml.txt:1:')
    expect(text).toContain('middle') // 跨行匹配体包含中间行
    expect(text).toContain('Found 1 match')
  })
})

describe('P1-11/12 Bash 持久 cwd 与退出通道', () => {
  it('cd 跨调用保持（成功命令回写 pwd）', async () => {
    fs.mkdirSync(path.join(workspace, 'sub'))
    await runCommandTool.execute!({ command: 'cd sub' } as any, ctx())
    const pwd = await runCommandTool.execute!({ command: 'pwd' } as any, ctx())
    expect(String(pwd)).toContain('sub')
    // cwd 文件内容即持久目录
    const saved = fs.readFileSync(persistedCwdFile(workspace), 'utf-8').trim()
    expect(saved).toContain('sub')
  }, 30_000)

  it('cd 失败不回写 cwd（wrapper 门控：$? 非 0 不持久）', async () => {
    fs.mkdirSync(path.join(workspace, 'sub'))
    await runCommandTool.execute!({ command: 'cd sub' } as any, ctx())
    // cd 到不存在目录：PS Set-Location 报错 → $? false；POSIX cd 失败 → $? 非 0
    await runCommandTool.execute!({ command: 'cd no-such-dir' } as any, ctx())
    const pwd = await runCommandTool.execute!({ command: 'pwd' } as any, ctx())
    expect(String(pwd)).toContain('sub')
  }, 45_000)

  it('非零退出走正常结果通道：resolve + 首行 Exit code: N（ZCode 语义，旧实现 reject）', async () => {
    const out = await runCommandTool.execute!({ command: 'exit 3' } as any, ctx())
    expect(String(out).startsWith('Exit code: 3')).toBe(true)
    const ok = await runCommandTool.execute!({ command: 'echo nexus-b2-ok' } as any, ctx())
    expect(String(ok).startsWith('Exit code: 0')).toBe(true)
    expect(String(ok)).toContain('nexus-b2-ok')
  }, 30_000)
})

describe('P1-13 Bash read-state 回填', () => {
  it('cat 单文件读回填：随后 Edit 无需 Read（旧实现报 has not been read yet）', async () => {
    fs.writeFileSync(path.join(workspace, 'bf.txt'), 'alpha beta\n', 'utf-8')
    await runCommandTool.execute!({ command: 'cat bf.txt' } as any, ctx())
    await replaceFileContentTool.execute!(
      { file_path: 'bf.txt', old_string: 'alpha', new_string: 'gamma' } as any,
      ctx()
    )
    expect(fs.readFileSync(path.join(workspace, 'bf.txt'), 'utf-8')).toBe('gamma beta\n')
  }, 30_000)

  it('管道/重定向不回填', async () => {
    fs.writeFileSync(path.join(workspace, 'np.txt'), 'alpha beta\n', 'utf-8')
    const piped =
      process.platform === 'win32' ? 'cat np.txt | Out-Null' : 'cat np.txt | wc -l'
    await runCommandTool.execute!({ command: piped } as any, ctx())
    await expect(
      replaceFileContentTool.execute!(
        { file_path: 'np.txt', old_string: 'alpha', new_string: 'gamma' } as any,
        ctx()
      )
    ).rejects.toThrow('has not been read yet')
  }, 30_000)

  it('C-1 负例：读失败（非零退出/零输出）不伪造已读', async () => {
    fs.writeFileSync(path.join(workspace, 'nf.txt'), 'alpha beta\n', 'utf-8')
    await runCommandTool.execute!({ command: 'cat no-such-file.txt' } as any, ctx())
    await expect(
      replaceFileContentTool.execute!(
        { file_path: 'nf.txt', old_string: 'alpha', new_string: 'gamma' } as any,
        ctx()
      )
    ).rejects.toThrow('has not been read yet')
  }, 30_000)
})

describe('shell 覆盖与回填解析器单元', () => {
  it('resolveShellConfig：NEXUS_BASH_SHELL 按 basename 判型；默认平台 shell', () => {
    expect(resolveShellConfig('C:/tools/pwsh.exe').flavor).toBe('powershell')
    expect(resolveShellConfig('/usr/bin/zsh').flavor).toBe('posix')
    expect(resolveShellConfig('cmd.exe').flavor).toBe('cmd')
    const def = resolveShellConfig(undefined)
    expect(def.flavor).toBe(process.platform === 'win32' ? 'powershell' : 'posix')
    expect(resolveShellConfig('  ').shell).toBe(def.shell) // 空白视为未设置
  })

  it('parseSimpleReadCommand：按 shell 方言收窄，识别保守读形态，拒绝旗标/多文件/复合命令', () => {
    // posix（默认方言）
    expect(parseSimpleReadCommand('cat f.txt')).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand('cat -n f.txt')).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand('head -n 5 f.txt')).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand('head -5 f.txt')).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand('tail -n 3 f.txt')).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand("sed -n '2,5p' f.txt")).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand('sed -n 2p f.txt')).toEqual({ file: 'f.txt' })
    // powershell：cat/type 为 Get-Content 别名，无 -n；head/tail/sed 不存在
    expect(parseSimpleReadCommand('cat f.txt', 'powershell')).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand('type f.txt', 'powershell')).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand('head -n 5 f.txt', 'powershell')).toBeNull()
    expect(parseSimpleReadCommand('cat -n f.txt', 'powershell')).toBeNull()
    // cmd：仅 type
    expect(parseSimpleReadCommand('type f.txt', 'cmd')).toEqual({ file: 'f.txt' })
    expect(parseSimpleReadCommand('cat f.txt', 'cmd')).toBeNull()
    // 拒绝面（posix）
    expect(parseSimpleReadCommand('type f.txt')).toBeNull() // bash 内 type 为查询 builtin，非读文件
    expect(parseSimpleReadCommand('cat a b')).toBeNull() // 多文件
    expect(parseSimpleReadCommand('cat -b f.txt')).toBeNull() // 未知旗标（ZCode 遇未知旗标即放弃）
    expect(parseSimpleReadCommand('head -q f.txt')).toBeNull()
    expect(parseSimpleReadCommand('sed -i s/a/b/ f.txt')).toBeNull() // 就地写
    expect(parseSimpleReadCommand('cat a | grep x')).toBeNull() // 管道
    expect(parseSimpleReadCommand('cat a > b')).toBeNull() // 重定向
    expect(parseSimpleReadCommand('cat a && cat b')).toBeNull() // 链式
    expect(parseSimpleReadCommand('echo x')).toBeNull() // 非读命令
    expect(parseSimpleReadCommand('cat $(ls)')).toBeNull() // 命令替换
  })
})
