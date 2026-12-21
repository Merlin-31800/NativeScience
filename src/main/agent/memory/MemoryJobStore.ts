import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { LLMMessage } from '../providers/LLMProvider'

export type MemoryJobStatus = 'queued' | 'leased' | 'completed' | 'failed'

export interface MemoryMaintenanceJob {
  id: string
  kind: 'maintenance'
  sessionId: string
  memoryDir: string
  messages: LLMMessage[]
  mainMemoryWrites: boolean
  runExtract: boolean
  runDream: boolean
  dedupeKey: string
  createdAt: number
  updatedAt: number
  status: MemoryJobStatus
  attempts: number
  leaseOwner?: string
  leaseUntil?: number
  availableAt?: number
  lastError?: string
  completedAt?: number
}

export interface MemoryJobCursor {
  key: string
  index: number
}

interface MemoryJobState {
  version: 1
  jobs: MemoryMaintenanceJob[]
  cursors: Record<string, MemoryJobCursor>
}

export interface EnqueueMemoryJobInput {
  sessionId: string
  memoryDir: string
  messages: LLMMessage[]
  mainMemoryWrites: boolean
  runExtract: boolean
  runDream: boolean
  dedupeKey: string
  now?: number
}

const EMPTY_STATE: MemoryJobState = { version: 1, jobs: [], cursors: {} }

/**
 * Small durable queue used by memory post-turn maintenance.
 * The state file is intentionally separate from the memory directory so a
 * failed consolidation rollback cannot remove the queue that schedules it.
 */
export class MemoryJobStore {
  private readonly lockPath: string
  private readonly lockOwner = `${process.pid}:${randomUUID()}`

  constructor(private readonly filePath: string) {
    this.lockPath = `${filePath}.lock`
  }

  async enqueue(input: EnqueueMemoryJobInput): Promise<MemoryMaintenanceJob> {
    return this.withLock(async () => {
      const state = await this.readState()
      const existing = state.jobs.find(job =>
        job.dedupeKey === input.dedupeKey && job.status !== 'failed'
      )
      if (existing) return existing
      const now = input.now ?? Date.now()
      const job: MemoryMaintenanceJob = {
        id: randomUUID(),
        kind: 'maintenance',
        sessionId: input.sessionId,
        memoryDir: input.memoryDir,
        messages: structuredClone(input.messages),
        mainMemoryWrites: input.mainMemoryWrites,
        runExtract: input.runExtract,
        runDream: input.runDream,
        dedupeKey: input.dedupeKey,
        createdAt: now,
        updatedAt: now,
        status: 'queued',
        attempts: 0,
        availableAt: now,
      }
      state.jobs.push(job)
      await this.writeState(state)
      return job
    })
  }

  async claimNext(owner: string, leaseMs = 60_000, now = Date.now()): Promise<MemoryMaintenanceJob | undefined> {
    return this.withLock(async () => {
      const state = await this.readState()
      const job = state.jobs.find(candidate => {
        if (candidate.status === 'queued') return (candidate.availableAt ?? 0) <= now
        return candidate.status === 'leased' && (candidate.leaseUntil ?? 0) <= now
      })
      if (!job) return undefined
      job.status = 'leased'
      job.leaseOwner = owner
      job.leaseUntil = now + leaseMs
      job.updatedAt = now
      job.attempts += 1
      await this.writeState(state)
      return structuredClone(job)
    })
  }

  async complete(id: string, owner: string, now = Date.now()): Promise<boolean> {
    return this.withLock(async () => {
      const state = await this.readState()
      const job = state.jobs.find(candidate => candidate.id === id)
      if (!job || job.status === 'completed') return job?.status === 'completed'
      if (job.status !== 'leased' || job.leaseOwner !== owner) return false
      job.status = 'completed'
      job.leaseOwner = undefined
      job.leaseUntil = undefined
      job.availableAt = undefined
      job.completedAt = now
      job.updatedAt = now
      await this.writeState(state)
      return true
    })
  }

  async fail(id: string, owner: string, error: unknown, maxAttempts = 3, now = Date.now()): Promise<boolean> {
    return this.withLock(async () => {
      const state = await this.readState()
      const job = state.jobs.find(candidate => candidate.id === id)
      if (!job || job.status !== 'leased' || job.leaseOwner !== owner) return false
      job.lastError = error instanceof Error ? error.message : String(error)
      job.leaseOwner = undefined
      job.leaseUntil = undefined
      job.updatedAt = now
      if (job.attempts >= maxAttempts) {
        job.status = 'failed'
        job.availableAt = undefined
      } else {
        job.status = 'queued'
        job.availableAt = now + Math.min(60_000, 1_000 * 2 ** Math.max(0, job.attempts - 1))
      }
      await this.writeState(state)
      return true
    })
  }

  async getCursor(scope: string): Promise<MemoryJobCursor | undefined> {
    return this.withLock(async () => {
      const state = await this.readState()
      const cursor = state.cursors[scope]
      return cursor ? structuredClone(cursor) : undefined
    })
  }

  async setCursor(scope: string, cursor: MemoryJobCursor): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState()
      state.cursors[scope] = structuredClone(cursor)
      await this.writeState(state)
    })
  }

  async listJobs(): Promise<MemoryMaintenanceJob[]> {
    return this.withLock(async () => structuredClone((await this.readState()).jobs))
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const deadline = Date.now() + 5_000
    let handle: import('node:fs/promises').FileHandle | undefined
    while (!handle) {
      try {
        handle = await fs.open(this.lockPath, 'wx')
        await handle.writeFile(this.lockOwner, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (Date.now() >= deadline) {
          // A host can die after creating the lock but before releasing it.
          // Reclaim only when the recorded owner PID is no longer alive; an
          // active owner is left untouched and the caller gets the lock error.
          const owner = await fs.readFile(this.lockPath, 'utf8').catch(() => '')
          const pid = Number.parseInt(owner.split(':', 1)[0] ?? '', 10)
          let alive = false
          if (Number.isFinite(pid) && pid > 0) {
            try { process.kill(pid, 0); alive = true } catch { alive = false }
          }
          if (!alive && pid > 0) {
            await fs.unlink(this.lockPath).catch(() => undefined)
            continue
          }
          throw error
        }
        await new Promise(resolve => setTimeout(resolve, 15))
      }
    }
    try {
      return await operation()
    } finally {
      await handle.close().catch(() => undefined)
      await fs.unlink(this.lockPath).catch(() => undefined)
    }
  }

  private async readState(): Promise<MemoryJobState> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<MemoryJobState>
      if (parsed.version !== 1 || !Array.isArray(parsed.jobs) || !parsed.cursors || typeof parsed.cursors !== 'object') {
        throw new Error(`Invalid memory job state: ${this.filePath}`)
      }
      return parsed as MemoryJobState
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(EMPTY_STATE)
      throw error
    }
  }

  private async writeState(state: MemoryJobState): Promise<void> {
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`
    await fs.writeFile(tempPath, JSON.stringify(state, null, 2), 'utf8')
    await fs.rename(tempPath, this.filePath)
  }
}
