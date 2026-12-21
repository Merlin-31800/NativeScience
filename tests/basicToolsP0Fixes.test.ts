import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  viewFileTool,
  writeToFileTool,
  replaceFileContentTool,
} from '../src/main/agent/tools/fileTools'
import { globTool, grepTool, walkDirectory } from '../src/main/agent/tools/globGrepTools'
import { runCommandTool } from '../src/main/agent/tools/commandTool'
import {
  recordFileRead,
  assertReadBeforeWrite,
  clearFileStates,
} from '../src/main/agent/tools/fileState'

/**
 * 基础工具 P0 修复批契约测试（docs/codex-alignment/基础工具对齐审查.md §九）：
 * - P0-1 Read：offset+limit 分段读不做整文件 256KB 上限（流式窗口）
 * - P0-2 fileState：整读哈希精确判定 + 范围读前进方向 mtime/size 启发式
 * - P0-3 Glob/Grep：VCS-6 跳过面 + 无深度限 + 30s 截止；Grep 单文件目标（P1-8）
 * - P0-4 Bash：Buffer 累计一次性解码 + 1MiB/流收集上限如实标注
 */

let workspace = ''
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p0fix-'))
  clearFileStates()
})
afterEach(() => {
  clearFileStates()
  fs.rmSync(workspace, { recursive: true, force: true })
})

const ctx = () => ({ workspaceRoot: workspace }) as any

describe('P0-1 Read 分段读（流式窗口）', () => {
  const bigFile = () => {
    // 50000 行 × ~10 字节 ≈ 550KB > 256KB
    const lines: string[] = []
    for (let i = 1; i <= 50000; i++) lines.push(`line-${String(i).padStart(5, '0')}`)
    const p = path.join(workspace, 'big.log')
    fs.writeFileSync(p, lines.join('\n'), 'utf-8')
    return p
  }

  it('无 limit 整读 >256KB 仍拒绝（原上限保留）', async () => {
    bigFile()
    let thrown: any
    try {
      await viewFileTool.execute!({ file_path: 'big.log' } as any, ctx())
    } catch (e) {
      thrown = e
    }
    expect(String(thrown?.message)).toContain('exceeds maximum allowed size (262144 bytes)')
  })

  it('offset+limit 分段读大文件成功且行号正确（旧实现在此直接报错）', async () => {
    bigFile()
    const out = await viewFileTool.execute!(
      { file_path: 'big.log', offset: 10, limit: 5 } as any,
      ctx()
    )
    const outLines = String(out).split('\n')
    expect(outLines).toHaveLength(5)
    expect(outLines[0]).toBe('10\tline-00010')
    expect(outLines[4]).toBe('14\tline-00014')
  })

  it('offset 超界 + limit → 短文件提醒（真实总行数）', async () => {
    bigFile()
    const out = await viewFileTool.execute!(
      { file_path: 'big.log', offset: 99999, limit: 10 } as any,
      ctx()
    )
    expect(String(out)).toContain('shorter than the provided offset (99999)')
    expect(String(out)).toContain('It has 50000 lines')
  })

  it('CRLF 文件窗口读剥离 \\r', async () => {
    const p = path.join(workspace, 'crlf.txt')
    fs.writeFileSync(p, 'a\r\nb\r\nc\r\n', 'utf-8')
    const out = await viewFileTool.execute!(
      { file_path: 'crlf.txt', offset: 2, limit: 1 } as any,
      ctx()
    )
    expect(String(out)).toBe('2\tb')
  })

  it('A-1 行数口径一致：结尾换行不产生幻影空行（整读 vs 窗口读同口径）', async () => {
    const p = path.join(workspace, 'trailing.txt')
    fs.writeFileSync(p, 'a\nb\n', 'utf-8')
    const whole = await viewFileTool.execute!({ file_path: 'trailing.txt' } as any, ctx())
    expect(String(whole).split('\n')).toHaveLength(2) // 旧实现 3 行（含幻影空行）
    const beyond = await viewFileTool.execute!(
      { file_path: 'trailing.txt', offset: 3, limit: 5 } as any,
      ctx()
    )
    expect(String(beyond)).toContain('It has 2 lines')
    const wholeBeyond = await viewFileTool.execute!(
      { file_path: 'trailing.txt', offset: 3 } as any,
      ctx()
    )
    expect(String(wholeBeyond)).toContain('It has 2 lines')
  })

  it('A-2 空文件 + limit → 空文件提示（与整读同文案）', async () => {
    const p = path.join(workspace, 'empty.txt')
    fs.writeFileSync(p, '', 'utf-8')
    const out = await viewFileTool.execute!(
      { file_path: 'empty.txt', offset: 1, limit: 10 } as any,
      ctx()
    )
    expect(String(out)).toContain('the file exists but the contents are empty')
  })
})

describe('P0-2 fileState 陈旧检测', () => {
  it('快改拦截（无 sleep）：Read 后立即外部改内容 → Write 拒绝（旧 ±2s 容差漏检）', async () => {
    const p = path.join(workspace, 'fast.txt')
    fs.writeFileSync(p, 'v1', 'utf-8')
    await viewFileTool.execute!({ file_path: 'fast.txt' } as any, ctx())
    fs.writeFileSync(p, 'user-edited-longer-content', 'utf-8')
    let thrown: any
    try {
      await writeToFileTool.execute!({ file_path: 'fast.txt', content: 'v2' } as any, ctx())
    } catch (e) {
      thrown = e
    }
    expect(String(thrown?.message)).toContain('modified since read')
    expect(fs.readFileSync(p, 'utf-8')).toBe('user-edited-longer-content')
  })

  it('同尺寸快改拦截：内容哈希兜底（mtime 可能未推进）', async () => {
    const p = path.join(workspace, 'same-size.txt')
    fs.writeFileSync(p, 'aaaa', 'utf-8')
    await viewFileTool.execute!({ file_path: 'same-size.txt' } as any, ctx())
    fs.writeFileSync(p, 'bbbb', 'utf-8')
    let thrown: any
    try {
      await replaceFileContentTool.execute!(
        { file_path: 'same-size.txt', old_string: 'aaaa', new_string: 'cccc' } as any,
        ctx()
      )
    } catch (e) {
      thrown = e
    }
    expect(String(thrown?.message)).toContain('modified since read')
  })

  it('mtime 回落不误报：内容未变（utimes 设为 60s 前）→ 写放行（旧 ±2s 误报）', async () => {
    const p = path.join(workspace, 'backward.txt')
    fs.writeFileSync(p, 'stable-content', 'utf-8')
    await viewFileTool.execute!({ file_path: 'backward.txt' } as any, ctx())
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(p, past, past)
    await writeToFileTool.execute!({ file_path: 'backward.txt', content: 'new-content' } as any, ctx())
    expect(fs.readFileSync(p, 'utf-8')).toBe('new-content')
  })

  it('范围读启发式（无哈希记录）：前进 mtime 或 size 变化才判陈旧', async () => {
    const p = path.join(workspace, 'partial.txt')
    fs.writeFileSync(p, '0123456789', 'utf-8')
    // 模拟范围读记录（Read offset+limit 路径，无 contentHash）
    const st = fs.statSync(p)
    recordFileRead(p, st.mtimeMs, { size: st.size })

    await assertReadBeforeWrite(p, true, { mtimeMs: st.mtimeMs - 99_999, size: st.size }) // 回落放行
    await assertReadBeforeWrite(p, true, { mtimeMs: st.mtimeMs, size: st.size }) // 未变放行
    await expect(
      assertReadBeforeWrite(p, true, { mtimeMs: st.mtimeMs + 5_000, size: st.size })
    ).rejects.toThrow('modified since read') // 前进拒绝
    await expect(
      assertReadBeforeWrite(p, true, { mtimeMs: st.mtimeMs, size: st.size + 1 })
    ).rejects.toThrow('modified since read') // size 变化拒绝
  })

  it('B-1 无效 utf-8 字节哈希：替换符相同但字节不同 → 陈旧拒绝', async () => {
    const p = path.join(workspace, 'raw-bytes.bin.txt')
    fs.writeFileSync(p, Buffer.from([0x80, 0x81]), 'binary')
    await viewFileTool.execute!({ file_path: 'raw-bytes.bin.txt' } as any, ctx())
    // 两个无效字节解码后同为替换符；字符串哈希会碰撞，字节哈希必须区分
    fs.writeFileSync(p, Buffer.from([0x90, 0x91]), 'binary')
    let thrown: any
    try {
      await writeToFileTool.execute!({ file_path: 'raw-bytes.bin.txt', content: 'z' } as any, ctx())
    } catch (e) {
      thrown = e
    }
    expect(String(thrown?.message)).toContain('modified since read')
  })

  it('未读先写仍拒绝（error 6 语义保留）', async () => {
    const p = path.join(workspace, 'unread.txt')
    fs.writeFileSync(p, 'x', 'utf-8')
    await expect(
      writeToFileTool.execute!({ file_path: 'unread.txt', content: 'y' } as any, ctx())
    ).rejects.toThrow('has not been read yet')
  })
})

describe('P0-3 Glob/Grep 遍历面 + P1-8 单文件目标', () => {
  const fixture = () => {
    const mk = (rel: string, content: string) => {
      const p = path.join(workspace, rel)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, content, 'utf-8')
    }
    mk('node_modules/pkg/index.js', 'export const nm = "needle-nm"\n')
    mk('dist/bundle.js', '// needle-dist\n')
    mk('.svn/junk.js', '// needle-svn\n')
    mk('src/app.ts', '// needle-src\n')
    // 深度 11 层目录（旧 maxDepth=8 静默截断）
    mk('deep/a/b/c/d/e/f/g/h/i/j/target.ts', '// needle-deep\n')
  }

  it('Glob 找到 >8 层深处的文件（旧 maxDepth 漏）', async () => {
    fixture()
    const out = await globTool.execute!({ pattern: '**/target.ts' } as any, ctx())
    expect(String(out)).toContain('deep/a/b/c/d/e/f/g/h/i/j/target.ts')
  })

  it('Glob/Grep 命中 node_modules 与 dist（旧硬跳过漏），.svn 跳过', async () => {
    fixture()
    const globOut = await globTool.execute!({ pattern: '**/*.js' } as any, ctx())
    expect(String(globOut)).toContain('node_modules/pkg/index.js')
    expect(String(globOut)).toContain('dist/bundle.js')
    expect(String(globOut)).not.toContain('junk.js')

    const grepOut = await grepTool.execute!({ pattern: 'needle' } as any, ctx())
    expect(String(grepOut)).toContain('node_modules/pkg/index.js')
    expect(String(grepOut)).toContain('dist/bundle.js')
    expect(String(grepOut)).toContain('src/app.ts')
    expect(String(grepOut)).not.toContain('junk.js')
  })

  it('Grep path=单文件 → 命中（旧实现假阴性 No matches）', async () => {
    fixture()
    const out = await grepTool.execute!({ pattern: 'needle-src', path: 'src/app.ts' } as any, ctx())
    expect(String(out)).toContain('app.ts')
  })

  it('Grep path 不存在 → 专用报错（ZCode 文案）', async () => {
    await expect(
      grepTool.execute!({ pattern: 'x', path: 'no-such-dir' } as any, ctx())
    ).rejects.toThrow('must be a file or directory')
  })

  it('Glob path=文件 → 专用报错', async () => {
    fixture()
    await expect(
      globTool.execute!({ pattern: '*.ts', path: 'src/app.ts' } as any, ctx())
    ).rejects.toThrow('must be a directory')
  })

  it('walkDirectory 截止时间已过 → 超时错误（30s 超时护栏单测）', async () => {
    fixture()
    let thrown: any
    try {
      for await (const _f of walkDirectory(workspace, Date.now() - 1)) {
        // 不应产出任何结果
      }
    } catch (e) {
      thrown = e
    }
    expect(String(thrown?.message)).toContain('timed out')
  })

  it('Grep 无效正则 → 专用文案', async () => {
    await expect(
      grepTool.execute!({ pattern: '([unclosed' } as any, ctx())
    ).rejects.toThrow('Invalid grep regular expression')
  })
})

describe('P0-4 Bash 输出缓冲与落盘', () => {
  it('大输出（200K 字符）落盘完整、inline 30K 截断带指针（旧实现落盘仅 ~50K）', async () => {
    fs.writeFileSync(
      path.join(workspace, 'gen.js'),
      "process.stdout.write('x'.repeat(200000))",
      'utf-8'
    )
    const out = await runCommandTool.execute!({ command: 'bun gen.js' } as any, ctx())
    const text = String(out)
    expect(text.startsWith('Exit code: 0')).toBe(true)
    expect(text).toContain('truncated at 30000 of 200000 characters')
    expect(text).toContain('Full output persisted to: ')
    const m = text.match(/Full output persisted to: (.+?)\]/)
    expect(m).toBeTruthy()
    const persisted = fs.readFileSync(m![1], 'utf-8')
    expect(persisted.startsWith('STDOUT:')).toBe(true)
    expect(persisted.length).toBeGreaterThanOrEqual(200000) // 完整 200K x（旧实现 ~50K 封顶）
    expect(persisted.includes('x'.repeat(1000))).toBe(true)
    // inline 面截断：输出总长不失控
    expect(text.length).toBeLessThan(32_000)
  }, 60_000)

  it('收集层超过 Codex 1MiB 上限时只持久化 partial，并如实提示', async () => {
    fs.writeFileSync(
      path.join(workspace, 'gen-large.js'),
      "process.stdout.write('y'.repeat(1100000))",
      'utf-8'
    )
    const out = await runCommandTool.execute!({ command: 'bun gen-large.js' } as any, ctx())
    const text = String(out)
    expect(text).toContain('stream buffer capped at 1048576 bytes per stream')
    expect(text).toContain('Partial output persisted to: ')
    const m = text.match(/Partial output persisted to: (.+?)\]/)
    expect(m).toBeTruthy()
    const persisted = fs.readFileSync(m![1], 'utf-8')
    expect(persisted.startsWith('STDOUT:')).toBe(true)
    expect(persisted.length).toBeLessThan(1_050_000)
  }, 60_000)

  it('stdout 与 stderr 合计超过 1MiB 时仍受聚合上限约束', async () => {
    fs.writeFileSync(
      path.join(workspace, 'gen-two-streams.js'),
      "process.stdout.write('o'.repeat(700000)); process.stderr.write('e'.repeat(700000))",
      'utf-8'
    )
    const out = await runCommandTool.execute!({ command: 'bun gen-two-streams.js' } as any, ctx())
    const text = String(out)
    expect(text).toContain('Partial output persisted to: ')
    const m = text.match(/Partial output persisted to: (.+?)\]/)
    expect(m).toBeTruthy()
    const persisted = fs.readFileSync(m![1], 'utf-8')
    expect(persisted.length).toBeLessThan(1_050_000)
    expect(persisted).toContain('STDOUT:')
    expect(persisted).toContain('STDERR:')
  }, 60_000)
})
