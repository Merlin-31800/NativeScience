export interface PrepareCatsWorktreeInput {
  repoRoot: string
  requestId: string
  branch?: string
}

export interface CatsWorktreePrepareResult {
  path: string
  branch: string
  repoRoot: string
}

export interface ArchiveCatsWorktreeInput {
  repoRoot: string
  worktreePath: string
  others?: string[]
}

export interface CatsWorktreeArchiveResult {
  archived: boolean
}

export interface CatsWorktreeStatusInput {
  worktreePath: string
}

export interface CatsWorktreeStatusResult {
  clean: boolean
  summary: string
}

export interface MergeCatsWorktreeInput {
  repoRoot: string
  worktreePath?: string
  branch?: string
  targetBranch?: string
  message?: string
}

export interface CatsWorktreeMergeResult {
  ok: boolean
  status: 'merged' | 'conflict' | 'dirty' | 'error'
  conflictFiles?: string[]
  message?: string
  /** Whether HEAD was returned to originalBranch after a failed/conflicted merge. */
  branchRestored?: boolean
  originalBranch?: string
  currentBranch?: string
}

export interface CatsWorktreeBridgeApi {
  prepare: (input: PrepareCatsWorktreeInput) => Promise<CatsWorktreePrepareResult>
  archive: (input: ArchiveCatsWorktreeInput) => Promise<CatsWorktreeArchiveResult>
  status: (input: CatsWorktreeStatusInput) => Promise<CatsWorktreeStatusResult>
  mergeWorktree: (input: MergeCatsWorktreeInput) => Promise<CatsWorktreeMergeResult>
}