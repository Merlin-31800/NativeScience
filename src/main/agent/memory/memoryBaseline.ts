import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { ENTRYPOINT_NAME, MEMORY_SUMMARY_FILENAME, normalizeCanonicalPath } from './paths'
import { MEMORY_SUMMARY_MAX_BYTES } from './memorySummary'

/**
 * Codex memories Phase2 对齐（codex-rs/memories/write/src/phase2.rs）：
 * 整合代理跑在"以 memory root 为 git 工作区基线"的沙箱上——
 * 跑前 reset_memory_workspace_baseline 打基线，跑后 validate_consolidation_
 * artifacts 校验产物，失败即回滚（job::failed "failed_invalid_artifacts"）。
 *
 * nexus 落地：memoryDir 内建独立 .git（内联 identity，不碰全局 git config；
 * 若 customDir 位于用户仓库内，嵌套 .git 优先，绝不提交用户仓库）。
 * git 不可用时降级为"跳过校验"（ok:false），dream 本身不受阻（契约风险节）。
 */

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 10_000
const GIT_IDENTITY = ['-c', 'user.name=nexus-memory', '-c', 'user.email=memory@nexus.invalid']

export interface MemoryBaseline {
  ok: boolean
  head: string | null
  reason?: string
}

async function git(memoryDir: string, args: string[]): Promise<{ stdout: string; stderr: string } | null> {
  try {
    return await execFileAsync('git', args, { cwd: memoryDir, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
  } catch {
    return null
  }
}

/** True only when the repo that owns memoryDir is memoryDir's OWN .git (never a parent/user repo). */
async function ownsNestedRepo(memoryDir: string): Promise<boolean> {
  const resolved = await git(memoryDir, ['rev-parse', '--absolute-git-dir'])
  if (!resolved) return false
  return normalizeCanonicalPath(resolved.stdout.trim()) === normalizeCanonicalPath(path.join(memoryDir, '.git'))
}

/**
 * Creates (or reuses) the memoryDir-scoped repo and commits the pre-dream
 * state as the rollback baseline.
 */
export async function prepareMemoryBaseline(memoryDir: string): Promise<MemoryBaseline> {
  if (!(await ownsNestedRepo(memoryDir))) {
    if (!(await git(memoryDir, ['init', '--quiet']))) {
      return { ok: false, head: null, reason: 'git init failed (git missing or dir unwritable)' }
    }
  }
  // The consolidation lock is host-owned runtime state, not memory content.
  try {
    await fs.writeFile(path.join(memoryDir, '.gitignore'), '.consolidate-lock\n', { flag: 'w' })
  } catch { /* best effort */ }
  if (!(await git(memoryDir, [...GIT_IDENTITY, 'add', '-A']))) return { ok: false, head: null, reason: 'git add failed' }
  const commit = await git(memoryDir, [...GIT_IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', 'memory baseline'])
  if (!commit) return { ok: false, head: null, reason: 'git commit failed' }
  const head = await git(memoryDir, ['rev-parse', 'HEAD'])
  if (!head) return { ok: false, head: null, reason: 'git rev-parse failed' }
  return { ok: true, head: head.stdout.trim() }
}

export interface MemoryWorkspaceValidation {
  ok: boolean
  violations: string[]
}

/**
 * Post-dream artifact validation (Codex validate_consolidation_artifacts):
 * - memory_summary.md, when touched, stays within the injection budget;
 * - MEMORY.md must not be deleted;
 * - new untracked files are markdown (or dotfiles) — no junk artifacts.
 */
export async function validateMemoryWorkspace(memoryDir: string): Promise<MemoryWorkspaceValidation> {
  const status = await git(memoryDir, ['status', '--porcelain'])
  if (!status) return { ok: false, violations: ['git status failed'] }

  const violations: string[] = []
  for (const line of status.stdout.split('\n')) {
    if (!line.trim()) continue
    const xy = line.slice(0, 2)
    const entryPath = line.slice(3).split(' -> ').pop()!.replace(/^"|"$/g, '').trim()
    if (entryPath === MEMORY_SUMMARY_FILENAME) {
      try {
        const bytes = (await fs.stat(path.join(memoryDir, MEMORY_SUMMARY_FILENAME))).size
        if (bytes > MEMORY_SUMMARY_MAX_BYTES + 1) {
          violations.push(`${MEMORY_SUMMARY_FILENAME} is ${bytes} bytes (limit ${MEMORY_SUMMARY_MAX_BYTES})`)
        }
      } catch { /* deleted → falls through to the delete check below */ }
    }
    if (entryPath === ENTRYPOINT_NAME && (xy.includes('D'))) {
      violations.push(`${ENTRYPOINT_NAME} was deleted`)
    }
    if (xy.includes('?') && !entryPath.startsWith('.') && !entryPath.endsWith('.md')) {
      violations.push(`unexpected non-markdown file: ${entryPath}`)
    }
  }
  return { ok: violations.length === 0, violations }
}

/** Rolls the workspace back to the baseline (tracked restored, new untracked removed). */
export async function resetMemoryWorkspace(memoryDir: string): Promise<void> {
  await git(memoryDir, ['checkout', '--', '.'])
  await git(memoryDir, ['clean', '--quiet', '--force', '-d', '--exclude=.consolidate-lock'])
}

/** Advances the baseline after a validated consolidation (reset_memory_workspace_baseline). */
export async function commitMemoryBaseline(memoryDir: string): Promise<void> {
  await git(memoryDir, [...GIT_IDENTITY, 'add', '-A'])
  await git(memoryDir, [...GIT_IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', `memory consolidation ${new Date().toISOString()}`])
}
