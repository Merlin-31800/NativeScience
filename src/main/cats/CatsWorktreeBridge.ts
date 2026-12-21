import { isAbsolute } from 'node:path'
import { git, worktrees } from '../workspaces/worktreeGit'
import { WorktreeService } from '../workspaces/WorktreeService'
import type {
  ArchiveCatsWorktreeInput,
  CatsWorktreeArchiveResult,
  CatsWorktreeMergeResult,
  CatsWorktreePrepareResult,
  CatsWorktreeStatusInput,
  CatsWorktreeStatusResult,
  MergeCatsWorktreeInput,
  PrepareCatsWorktreeInput,
} from '../../shared/catsWorktree'

function requireText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Invalid ${name}`)
  }
  return value.trim()
}

function requireAbsolutePath(value: unknown, name: string): string {
  const path = requireText(value, name)
  if (!isAbsolute(path)) throw new Error(`Invalid ${name}: absolute path required`)
  return path
}

export class CatsWorktreeBridge {
  private readonly worktreeService: WorktreeService

  constructor(dataDir: string) {
    this.worktreeService = new WorktreeService(dataDir)
  }

  async prepare(input: PrepareCatsWorktreeInput): Promise<CatsWorktreePrepareResult> {
    if (!input || typeof input !== 'object') throw new Error('Invalid worktree request')
    const repoRoot = requireAbsolutePath(input.repoRoot, 'repoRoot')
    const requestId = requireText(input.requestId, 'requestId')
    let branch: string | undefined
    if (input.branch !== undefined && input.branch !== null) {
      branch = requireText(input.branch, 'branch')
    }
    const checkout = await this.worktreeService.prepare(repoRoot, {
      requestId,
      isolation: 'worktree',
      branch,
    })
    return { path: checkout.path, branch: checkout.branch, repoRoot }
  }

  async archive(input: ArchiveCatsWorktreeInput): Promise<CatsWorktreeArchiveResult> {
    if (!input || typeof input !== 'object') throw new Error('Invalid worktree archive request')
    const repoRoot = requireAbsolutePath(input.repoRoot, 'repoRoot')
    const worktreePath = requireAbsolutePath(input.worktreePath, 'worktreePath')
    const others = input.others ?? []
    if (!Array.isArray(others) || others.some(item => typeof item !== 'string' || !item.trim())) {
      throw new Error('Invalid others list')
    }
    await this.worktreeService.archive(repoRoot, worktreePath, others.map(item => item.trim()))
    return { archived: true }
  }

  async status(input: CatsWorktreeStatusInput): Promise<CatsWorktreeStatusResult> {
    if (!input || typeof input !== 'object') throw new Error('Invalid worktree status request')
    const worktreePath = requireAbsolutePath(input.worktreePath, 'worktreePath')
    const [statusText, diffText] = await Promise.all([
      git(worktreePath, ['status', '--short']),
      git(worktreePath, ['diff', '--stat']),
    ])
    const status = statusText.trim()
    const diff = diffText.trim()
    const clean = status.length === 0
    const summary = [status, diff].filter(Boolean).join('\n') || 'Clean working tree'
    return { clean, summary }
  }

  async mergeWorktree(input: MergeCatsWorktreeInput): Promise<CatsWorktreeMergeResult> {
    if (!input || typeof input !== 'object') throw new Error('Invalid worktree merge request')
    const repoRoot = requireAbsolutePath(input.repoRoot, 'repoRoot')
    let worktreePath: string | undefined
    if (input.worktreePath !== undefined && input.worktreePath !== null) {
      worktreePath = requireAbsolutePath(input.worktreePath, 'worktreePath')
    }
    let branch = input.branch !== undefined && input.branch !== null
      ? requireText(input.branch, 'branch')
      : undefined
    if (!worktreePath && branch) {
      const rows = await worktrees(repoRoot)
      const row = rows.find(item => item.branch === branch && !item.stale)
      if (row) worktreePath = row.path
    }
    if (worktreePath && !branch) {
      const detected = (await git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
      if (!detected || detected === 'HEAD') throw new Error('Invalid worktree branch')
      branch = detected
    }
    if (!branch || branch === 'HEAD' || branch.startsWith('-')) {
      throw new Error('Invalid branch')
    }
    await git(repoRoot, ['check-ref-format', 'refs/heads/' + branch])

    const dirtyCheck = async (path: string): Promise<boolean> => {
      // R-D: ignored build artifacts (node_modules, dist, .venv, caches) are
      // normal in a real working tree and must not block merging.  Tracked
      // modifications and untracked files still reject; git merge itself also
      // refuses to overwrite untracked/ignored paths that would conflict.
      const changes = await git(path, [
        'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none',
      ])
      return changes.length > 0
    }
    if (worktreePath) {
      if (await dirtyCheck(worktreePath)) {
        return { ok: false, status: 'dirty', message: 'Worktree has uncommitted or untracked files' }
      }
    }
    if (await dirtyCheck(repoRoot)) {
      return { ok: false, status: 'dirty', message: 'Target repository has uncommitted or untracked files' }
    }

    const originalBranch = (await git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    let targetBranch = originalBranch
    let switchedTarget = false
    if (input.targetBranch !== undefined && input.targetBranch !== null) {
      targetBranch = requireText(input.targetBranch, 'targetBranch')
      if (targetBranch.startsWith('-')) throw new Error('Invalid targetBranch')
      await git(repoRoot, ['check-ref-format', 'refs/heads/' + targetBranch])
    }
    if (!targetBranch || targetBranch === 'HEAD') throw new Error('Invalid target branch')
    if (targetBranch === branch) {
      return { ok: false, status: 'error', message: 'Source branch is already checked out' }
    }
    if (targetBranch !== originalBranch) {
      await git(repoRoot, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + targetBranch])
      await git(repoRoot, ['checkout', targetBranch])
      switchedTarget = true
    }

    const restoreOriginalBranch = async (): Promise<{
      branchRestored: boolean
      currentBranch: string
    }> => {
      let currentBranch = targetBranch
      let branchRestored = true
      if (switchedTarget) {
        try {
          await git(repoRoot, ['checkout', originalBranch])
        } catch {
          branchRestored = false
        }
      }
      try {
        currentBranch = (await git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || targetBranch
      } catch {
        currentBranch = targetBranch
      }
      if (switchedTarget) {
        branchRestored = branchRestored && currentBranch === originalBranch
      } else {
        branchRestored = currentBranch === originalBranch
      }
      return { branchRestored, currentBranch }
    }

    // R-D/O3G-4: ignored build artifacts (node_modules, dist, .venv, caches) are
      // normal in a real working tree and must not block merging.  However Git
      // treats ignored files as expendable and a merge can silently overwrite a
      // local untracked ignored file when the incoming branch tracks the same
      // path (e.g. via `git add -f`).  Check only the exact intersection between
      // the branch's changed paths and the target's untracked ignored files.
      let changedPaths: string[] = []
      try {
        const rawChanged = await git(repoRoot, [
          'diff',
          '--name-only',
          '-z',
          `${targetBranch}...${branch}`,
        ])
        changedPaths = Array.from(new Set(rawChanged.split('\0').filter(Boolean)))
      } catch {
        changedPaths = []
      }
      if (changedPaths.length > 0) {
        const rawIgnored = await git(repoRoot, [
          'ls-files',
          '--others',
          '--ignored',
          '--exclude-standard',
          '-z',
          '--',
          ...changedPaths,
        ])
        const ignoredSet = new Set(rawIgnored.split('\0').filter(Boolean))
        const collisions = changedPaths.filter(path => ignoredSet.has(path)).sort()
        if (collisions.length > 0) {
          const restored = await restoreOriginalBranch()
          const message = `Target repository has locally ignored files that would be overwritten by merge: ${collisions
            .slice(0, 10)
            .join(', ')}`
          if (switchedTarget) {
            return {
              ok: false,
              status: 'dirty',
              message,
              branchRestored: restored.branchRestored,
              originalBranch,
              currentBranch: restored.currentBranch,
            }
          }
          return { ok: false, status: 'dirty', message }
        }
      }

      const mergeArgs = ['merge', '--no-ff', '--no-edit']
    if (input.message !== undefined && input.message !== null) {
      mergeArgs.push('-m', requireText(input.message, 'message'))
    }
    mergeArgs.push(branch)
    try {
      await git(repoRoot, mergeArgs)
      return { ok: true, status: 'merged' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      let conflictFiles: string[] = []
      try {
        const raw = await git(repoRoot, ['diff', '--name-only', '--diff-filter=U', '-z'])
        conflictFiles = Array.from(new Set(raw.split('\0').map(item => item.trim()).filter(Boolean))).sort()
      } catch {
        conflictFiles = []
      }
      let inProgress = false
      try {
        inProgress = Boolean(await git(repoRoot, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], true))
      } catch {
        inProgress = false
      }
      if (conflictFiles.length > 0 || inProgress || /CONFLICT|Automatic merge failed/i.test(message)) {
        try {
          await git(repoRoot, ['merge', '--abort'])
        } catch {
          // Best-effort cleanup; never force-reset or overwrite user changes.
        }
        const restored = await restoreOriginalBranch()
        if (switchedTarget) {
          return {
            ok: false,
            status: 'conflict',
            conflictFiles,
            branchRestored: restored.branchRestored,
            originalBranch,
            currentBranch: restored.currentBranch,
          }
        }
        return { ok: false, status: 'conflict', conflictFiles }
      }
      const restored = await restoreOriginalBranch()
      if (switchedTarget) {
        return {
          ok: false,
          status: 'error',
          message: message.slice(0, 500),
          branchRestored: restored.branchRestored,
          originalBranch,
          currentBranch: restored.currentBranch,
        }
      }
      return { ok: false, status: 'error', message: message.slice(0, 500) }
    }
  }
}