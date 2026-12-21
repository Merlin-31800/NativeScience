import { isAbsolute, join, relative, resolve } from 'node:path'

/**
 * 把「chat 里引用到的路径」解析为**当前工作区内**的绝对路径；越界一律返回 null。
 *
 * 抽成纯函数是为了可测：第二轮审查指出 `workspace:reveal-path` 的边界判定
 * （本轮最重要的安全修复之一）此前**零自动化覆盖**。
 *
 * 拒绝：
 * - UNC（`\\server\share` / `//server/share`）——`showItemInFolder` 会触发 SMB 认证
 * - 任何解析后落在工作区之外的路径（含 `..` 穿越、跨盘符、`\\?\` 前缀）
 */
export function resolveWithinWorkspace(rawPath: string, workspace: string): string | null {
  if (typeof rawPath !== 'string' || !rawPath) return null
  // 正斜杠与反斜杠两种 UNC 写法都拒（反斜杠形态另有 isAbsolute(rel) 兜底）
  if (/^[\\/]{2}/.test(rawPath)) return null
  const base = resolve(workspace)
  const resolved = resolve(isAbsolute(rawPath) ? rawPath : join(base, rawPath))
  const rel = relative(base, resolved)
  if (!rel) return null // 工作区根自身不是文件
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  return resolved
}
