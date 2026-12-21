import { describe, it, expect } from 'bun:test'
import { resolveWithinWorkspace } from '../src/main/utils/workspacePath'
import * as path from 'node:path'

/**
 * 第二轮审查指出：`workspace:reveal-path` 的边界判定（本轮最重要的安全修复之一）
 * 此前**零自动化覆盖**。这里覆盖审查员实测的穿越向量。
 */
const WS = process.platform === 'win32' ? 'D:\\Agent' : '/work/agent'

describe('resolveWithinWorkspace:引用定位的工作区边界', () => {
  it('工作区内相对路径放行（含 ./ 与子目录）', () => {
    for (const rel of ['src/main/index.ts', './src/a.ts', 'src/deep/nested/b.ts']) {
      const out = resolveWithinWorkspace(rel, WS)
      expect(out).toBe(path.resolve(WS, rel))
    }
  })

  it('工作区内绝对路径放行', () => {
    const abs = path.resolve(WS, 'src/a.ts')
    expect(resolveWithinWorkspace(abs, WS)).toBe(abs)
  })

  it('.. 穿越一律拒绝（含多级与中段）', () => {
    for (const p of ['../escape.ts', '../../etc/passwd', 'a/../../x.ts', 'src/../../../x.ts']) {
      expect(resolveWithinWorkspace(p, WS)).toBeNull()
    }
  })

  it('UNC 两种写法都拒绝（showItemInFolder 会触发 SMB 认证）', () => {
    for (const p of ['\\\\server\\share\\a.ts', '//server/share/a.ts']) {
      expect(resolveWithinWorkspace(p, WS)).toBeNull()
    }
  })

  it('跨盘符 / \\\\?\\ 前缀 / 工作区根自身 拒绝', () => {
    if (process.platform === 'win32') {
      expect(resolveWithinWorkspace('C:\\Windows\\win.ini', WS)).toBeNull()
      expect(resolveWithinWorkspace('\\\\?\\D:\\Agent\\a.ts', WS)).toBeNull()
    } else {
      expect(resolveWithinWorkspace('/etc/passwd', WS)).toBeNull()
    }
    expect(resolveWithinWorkspace('.', WS)).toBeNull() // 工作区根不是文件
    expect(resolveWithinWorkspace('', WS)).toBeNull()
  })

  it('同前缀目录不被误判（D:\\AgentX 不是 D:\\Agent 之内）', () => {
    const sibling = process.platform === 'win32' ? 'D:\\AgentX\\a.ts' : '/work/agentX/a.ts'
    expect(resolveWithinWorkspace(sibling, WS)).toBeNull()
  })
})
