import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  viewFileTool,
  writeToFileTool,
  replaceFileContentTool,
  estimateReadTokens,
  findEditCandidates,
} from '../src/main/agent/tools/fileTools'
import { grepTool } from '../src/main/agent/tools/globGrepTools'
import { clearFileStates } from '../src/main/agent/tools/fileState'

/**
 * 基础工具 P1 第一批契约测试（审查报告 §九 P1 清单 + §十一 修复记录）：
 * - P1-5 Edit 七级匹配阶梯（行号前缀/escape/unicode/行修剪/缩进/块锚；replace_all 砍宽匹配）
 * - P1-6 Read CJK 加权 token 估算 + 25K 部分视图（85% 预算 + 续读提示；partialView 不满足 read-before-write）
 * - P1-7 file_unchanged 去重 + Write/Edit freshness 后缀 + 写后视图登记
 * - P1-9 Grep type 参数（TYPE_EXTENSION_MAP 扩展名映射，与 glob 联合）
 */

let workspace = ''
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p1fix-'))
  clearFileStates()
})
afterEach(() => {
  clearFileStates()
  fs.rmSync(workspace, { recursive: true, force: true })
})

const ctx = () => ({ workspaceRoot: workspace }) as any

describe('P1-6 token 估算与部分视图', () => {
  it('estimateReadTokens：CJK×2 + 其余×1 除以 3（中文不再低估）', () => {
    expect(estimateReadTokens('中中中a')).toBe(3) // ceil((3*2+1)/3)
    expect(estimateReadTokens('abcd')).toBe(2) // ceil(4/3)
    expect(estimateReadTokens('')).toBe(0)
  })

  it('初读超 25K token → 部分视图 + 续读提示；重读同视图不短路', async () => {
    // 45000 个中文字符（450 行 × 100 字）≈ 30000 tokens > 25000；字节 135KB < 256KB
    const lines: string[] = []
    for (let i = 0; i < 450; i++) lines.push('中'.repeat(100))
    const p = path.join(workspace, 'cjk-big.txt')
    fs.writeFileSync(p, lines.join('\n'), 'utf-8')

    const out = await viewFileTool.execute!({ file_path: 'cjk-big.txt' } as any, ctx())
    const text = String(out)
    // 45000 中文字符 + 449 换行 → ceil((90000+449)/3) = 30150 tokens
    expect(text).toContain('too large to display in full (30150 estimated tokens, limit 25000)')
    expect(text).toContain('Showing a partial view of lines 1-')
    expect(text).toContain('Use Read with offset ')
    expect(text).toContain(' and limit 2000 to continue, or use a search tool')
    expect(text.startsWith('1\t')).toBe(true) // 部分体仍带行号
    // 部分视图不进视图缓存：再读同视图仍是部分视图（不是 Wasted call）
    const again = await viewFileTool.execute!({ file_path: 'cjk-big.txt' } as any, ctx())
    expect(String(again)).toContain('too large to display in full')
    // 部分前缀在 85% 预算内（21250 tokens ≈ 31875 字 ≈ 318 行）
    const m = text.match(/partial view of lines 1-(\d+) of 450/)
    expect(Number(m![1])).toBeGreaterThanOrEqual(300)
    expect(Number(m![1])).toBeLessThanOrEqual(330)
  })

  it('partialView 不满足 read-before-write；补范围读后放行', async () => {
    const lines: string[] = []
    for (let i = 0; i < 450; i++) lines.push('中'.repeat(100))
    fs.writeFileSync(path.join(workspace, 'p.txt'), lines.join('\n'), 'utf-8')
    await viewFileTool.execute!({ file_path: 'p.txt' } as any, ctx())
    await expect(
      writeToFileTool.execute!({ file_path: 'p.txt', content: 'x' } as any, ctx())
    ).rejects.toThrow('has not been read yet')
    // 范围读（模型主动控制截断）→ 记录非 partial → 可写
    await viewFileTool.execute!({ file_path: 'p.txt', offset: 1, limit: 10 } as any, ctx())
    await writeToFileTool.execute!({ file_path: 'p.txt', content: 'x' } as any, ctx())
    expect(fs.readFileSync(path.join(workspace, 'p.txt'), 'utf-8')).toBe('x')
  })

  it('非初读（offset>1）超 token 上限 → 仍抛错不降级', async () => {
    const lines: string[] = []
    for (let i = 0; i < 450; i++) lines.push('中'.repeat(100))
    fs.writeFileSync(path.join(workspace, 'q.txt'), lines.join('\n'), 'utf-8')
    await expect(
      viewFileTool.execute!({ file_path: 'q.txt', offset: 2 } as any, ctx())
    ).rejects.toThrow('exceeds maximum allowed tokens (25000)')
  })

  it('B-1 单行超预算 → 首行字符前缀部分视图（ZCode pla 回退文案）', async () => {
    // 单行 100000 字符（无换行）→ 33334 tokens > 25000；行前缀二分为 0 → 字符前缀回退
    fs.writeFileSync(path.join(workspace, 'oneline.txt'), 'x'.repeat(100_000), 'utf-8')
    const out = await viewFileTool.execute!({ file_path: 'oneline.txt' } as any, ctx())
    const text = String(out)
    expect(text).toContain('too large to display in full (33334 estimated tokens, limit 25000)')
    expect(text).toContain(
      'Showing a partial view of the first line because the first line alone exceeds the token budget.'
    )
    expect(text).toContain('Use Read with a smaller range or use a search tool to find a specific section.')
    // 部分体带行号且在 85% 预算内（≈63750 字符）
    expect(text.startsWith('1\tx')).toBe(true)
    const bodyLen = text.split('\n')[0].length
    expect(bodyLen).toBeGreaterThan(60_000)
    expect(bodyLen).toBeLessThan(67_000)
    // 单行部分视图同样不满足 read-before-write
    await expect(
      writeToFileTool.execute!({ file_path: 'oneline.txt', content: 'x' } as any, ctx())
    ).rejects.toThrow('has not been read yet')
  })
})

describe('P1-7 file_unchanged 去重 + freshness 后缀', () => {
  it('同视图重读 → Wasted call；变更后不短路；不同视图不短路', async () => {
    fs.writeFileSync(path.join(workspace, 'd.txt'), 'hello\n', 'utf-8')
    const first = await viewFileTool.execute!({ file_path: 'd.txt' } as any, ctx())
    expect(String(first)).toContain('1\thello')
    const second = await viewFileTool.execute!({ file_path: 'd.txt' } as any, ctx())
    expect(String(second)).toBe('Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.')
    // 不同视图（offset+limit）不受影响
    const ranged = await viewFileTool.execute!(
      { file_path: 'd.txt', offset: 1, limit: 1 } as any,
      ctx()
    )
    expect(String(ranged)).toContain('1\thello')
    // 外部变更后重读 → 不短路
    fs.writeFileSync(path.join(workspace, 'd.txt'), 'hello world\n', 'utf-8')
    const after = await viewFileTool.execute!({ file_path: 'd.txt' } as any, ctx())
    expect(String(after)).toContain('1\thello world')
  })

  it('Write/Edit 成功文案带 freshness 后缀；写后重读同视图短路', async () => {
    fs.writeFileSync(path.join(workspace, 'f.txt'), 'v1', 'utf-8')
    await viewFileTool.execute!({ file_path: 'f.txt' } as any, ctx())
    const w = await writeToFileTool.execute!({ file_path: 'f.txt', content: 'v2' } as any, ctx())
    expect(String(w)).toContain('(file state is current in your context — no need to Read it back)')
    const reread = await viewFileTool.execute!({ file_path: 'f.txt' } as any, ctx())
    expect(String(reread)).toBe('Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.')

    fs.writeFileSync(path.join(workspace, 'g.txt'), 'alpha beta\n', 'utf-8')
    await viewFileTool.execute!({ file_path: 'g.txt' } as any, ctx())
    const e = await replaceFileContentTool.execute!(
      { file_path: 'g.txt', old_string: 'alpha', new_string: 'gamma' } as any,
      ctx()
    )
    expect(String(e)).toContain('(file state is current in your context — no need to Read it back)')
  })
})

describe('P1-5 Edit 七级匹配阶梯', () => {
  const setup = (content: string) => {
    const p = path.join(workspace, 'e.txt')
    fs.writeFileSync(p, content, 'utf-8')
    return p
  }
  const edit = (oldStr: string, newStr: string, replaceAll = false) =>
    replaceFileContentTool.execute!(
      { file_path: 'e.txt', old_string: oldStr, new_string: newStr, replace_all: replaceAll } as any,
      ctx()
    )

  it('line_number_prefix_stripped：N\\t 与 N: 两种前缀都能命中', async () => {
    setup('alpha\nbeta\ngamma\n')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    await edit('1\talpha\n2\tbeta', 'X\nY')
    expect(fs.readFileSync(path.join(workspace, 'e.txt'), 'utf-8')).toBe('X\nY\ngamma\n')

    setup('alpha\nbeta\n')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    await edit('1: alpha\n2: beta', 'P\nQ')
    expect(fs.readFileSync(path.join(workspace, 'e.txt'), 'utf-8')).toBe('P\nQ\n')
  })

  it('escape_normalized：字面 \\n/\\t 命中真实字符；替换文本同样反转义', async () => {
    setup('line1\nline2 end')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    await edit('line1\\nline2', 'A\\tB')
    // old 的字面 \n 命中真实换行；new 的 \t 反转义为真实 TAB
    expect(fs.readFileSync(path.join(workspace, 'e.txt'), 'utf-8')).toBe('A\tB end')
  })

  it('unicode_escape_normalized：\\uXXXX 命中中文字符', async () => {
    setup('标题：中文内容')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    await edit('\\u4e2d\\u6587\\u5185\\u5bb9', '替换后')
    expect(fs.readFileSync(path.join(workspace, 'e.txt'), 'utf-8')).toBe('标题：替换后')
  })

  it('line_trimmed：行首尾空白差异可命中，替换作用于原始片段', async () => {
    setup('  foo  \nbar\n')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    await edit('foo\nbar', 'X\nY')
    expect(fs.readFileSync(path.join(workspace, 'e.txt'), 'utf-8')).toBe('X\nY\n')
  })

  it('indentation_flexible：缩进深浅差异命中（去公共缩进签名）', async () => {
    setup('    if (x) {\n        return\n    }')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    // 均匀平移：内容 [4,8,4]、搜索 [2,6,2]——去公共缩进后签名同为 [0,4,0]
    await edit('  if (x) {\n      return\n  }', 'if (x) {\n  return\n}')
    expect(fs.readFileSync(path.join(workspace, 'e.txt'), 'utf-8')).toBe('if (x) {\n  return\n}')
  })

  it('block_anchor：首尾行精确 + 内部行相似度 ≥0.8 命中；差异过大不命中', async () => {
    setup('function compute(input) {\n  const a = process(input)\n  return value + 1\n  // tail\n}')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    // 中间行 1 字符差异 → 相似度 ~0.94 ≥ 0.8 → 命中
    await edit(
      'function compute(input) {\n  const a = process(input)\n  return value + 2\n  // tail\n}',
      'REPLACED'
    )
    expect(fs.readFileSync(path.join(workspace, 'e.txt'), 'utf-8')).toBe('REPLACED')

    setup('function compute(input) {\n  const a = process(input)\n  return value + 1\n  // tail\n}')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    // 中间行完全不同 → 相似度 < 0.8 → 不命中
    await expect(
      edit(
        'function compute(input) {\n  completely different text here!!\n  return value + 1\n  // tail\n}',
        'REPLACED'
      )
    ).rejects.toThrow('String to replace not found')
  })

  it('replace_all 跳过宽匹配：仅缩进差异的多处命中在 replace_all 下不命中', async () => {
    setup('  alpha\n  beta\n\n    alpha\n    beta\n')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    await expect(edit('alpha\nbeta', 'X\nY', true)).rejects.toThrow('String to replace not found')
  })

  it('A-1 替换串 $&/$$ 注入回归：函数形式替换保留字面（旧实现静默损坏）', async () => {
    setup('price: foo here\n')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    await edit('foo', 'cost $& and $$ total')
    expect(fs.readFileSync(path.join(workspace, 'e.txt'), 'utf-8')).toBe(
      'price: cost $& and $$ total here\n'
    )
  })

  it('E 策略锁定：均匀缩进平移 → line_trimmed（更宽且在前级）；内部行差异 → block_anchor', () => {
    // 内容 [4,8,4]、搜索 [2,6,2]：trim 相等必先于 dedent 签名命中
    // （dedent 签名相等 ⇒ trim 相等，indentation_flexible 与 ZCode 同为被遮蔽的防御级）
    const indent = findEditCandidates(
      '    if (x) {\n        return\n    }',
      '  if (x) {\n      return\n  }',
      false
    )
    expect(indent?.strategy).toBe('line_trimmed')
    // 内部行 1 字符差异（相似度 ~0.94）→ 首尾行相等兜底命中 block_anchor
    const anchor = findEditCandidates(
      'function compute(input) {\n  const a = process(input)\n  return value + 1\n  // tail\n}',
      'function compute(input) {\n  const a = process(input)\n  return value + 2\n  // tail\n}',
      false
    )
    expect(anchor?.strategy).toBe('block_anchor')
  })

  it('exact 优先级保留：精确命中不走阶梯；多处精确命中仍报歧义', async () => {
    setup('x y x\n')
    await viewFileTool.execute!({ file_path: 'e.txt' } as any, ctx())
    await expect(edit('x', 'z')).rejects.toThrow('Found 2 matches of the string to replace')
  })
})

describe('P1-9 Grep type 参数', () => {
  const fixture = () => {
    const mk = (rel: string, content: string) => {
      const p = path.join(workspace, rel)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, content, 'utf-8')
    }
    mk('a.ts', 'needleTS\n')
    mk('b.py', 'needlePY\n')
    mk('c.md', 'needleMD\n')
    mk('sub/d.tsx', 'needleTSX\n')
    mk('e.zz', 'needleZZ\n')
  }

  it('type=ts → .ts/.tsx 命中，不含 .py/.md', async () => {
    fixture()
    const out = await grepTool.execute!({ pattern: 'needle', type: 'ts' } as any, ctx())
    const text = String(out)
    expect(text).toContain('a.ts')
    expect(text).toContain('sub/d.tsx')
    expect(text).not.toContain('b.py')
    expect(text).not.toContain('c.md')
  })

  it('type=未知类型 → 回退 *.<type> 扩展名', async () => {
    fixture()
    const out = await grepTool.execute!({ pattern: 'needle', type: 'zz' } as any, ctx())
    expect(String(out)).toContain('e.zz')
    expect(String(out)).not.toContain('a.ts')
  })

  it('type 与 glob 联合（rg --glob union 语义）', async () => {
    fixture()
    const out = await grepTool.execute!(
      { pattern: 'needle', type: 'ts', glob: '*.py' } as any,
      ctx()
    )
    const text = String(out)
    expect(text).toContain('a.ts')
    expect(text).toContain('b.py')
  })
})
