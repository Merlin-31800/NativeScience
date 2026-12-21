import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/**
 * R7 Skill 根阶梯（对齐 zcode resolveDefaultSkillRoots 优先级语义，精简版）：
 * 优先级从高到低（同名解析 first-wins，按路径去重共存）：
 *   1. 项目根：从 workspaceRoot 向上走到 git worktree root（近者优先），
 *      每级目录贡献 `.agents/skills` → `.claude/skills`（兼容）
 *   2. 用户根：`~/.nexus/skills` → `~/.agents/skills`
 * 未找到 git root 时只扫描 workspaceRoot 本级（避免扫到盘符根）。
 */

export interface SkillRoot {
  dir: string
  scope: 'project' | 'user'
  source: 'agents' | 'claude' | 'nexus'
  /** 数字越小优先级越高（对齐 zcode priority step 语义）。 */
  priority: number
}

export function findWorktreeRoot(start: string): string {
  let current = path.resolve(start)
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(start)
    current = parent
  }
}

export function resolveSkillRoots(workspaceRoot: string): SkillRoot[] {
  const roots: SkillRoot[] = []
  let priority = 0

  const worktree = findWorktreeRoot(workspaceRoot)
  const chain: string[] = []
  let current = path.resolve(workspaceRoot)
  while (true) {
    chain.push(current)
    if (current === worktree) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  // 近者优先：workspaceRoot 本级最优先
  for (const dir of chain) {
    roots.push({ dir: path.join(dir, '.agents', 'skills'), scope: 'project', source: 'agents', priority: priority++ })
    roots.push({ dir: path.join(dir, '.claude', 'skills'), scope: 'project', source: 'claude', priority: priority++ })
  }

  roots.push({ dir: path.join(os.homedir(), '.nexus', 'skills'), scope: 'user', source: 'nexus', priority: priority++ })
  roots.push({ dir: path.join(os.homedir(), '.agents', 'skills'), scope: 'user', source: 'agents', priority: priority++ })
  return roots
}
