import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import type { LLMMessage } from '../providers/LLMProvider'
import type { MemoryPolicy } from '../../../shared/memory'
import type { MemoryManager } from './MemoryManager'
import { MemoryJobStore } from './MemoryJobStore'
import { assertMemoryBoundary, atomicMemoryWrite } from './MemoryFileService'
import { buildExtractAutoOnlyPrompt } from './extractionPrompt'
import { buildConsolidationPrompt } from './consolidationPrompt'
import { acquireConsolidationOwner } from './consolidationOwner'
import { ENTRYPOINT_NAME, MEMORY_SUMMARY_FILENAME } from './paths'
import {
  commitMemoryBaseline,
  prepareMemoryBaseline,
  resetMemoryWorkspace,
  validateMemoryWorkspace
} from './memoryBaseline'

export interface MemoryForkRequest {
  kind: 'extract' | 'dream'
  prompt: string
  messages: LLMMessage[]
  maxTurns: number
  memoryDir: string
  signal: AbortSignal
}
export type RestrictedForkRunner = (request: MemoryForkRequest) => Promise<{ completed: boolean; writtenPaths?: string[] }>
export interface MemoryHousekeepingOptions {
  sessionId: string
  workspaceRoot: string
  transcriptDir?: string
  memoryManager: MemoryManager
  runner?: RestrictedForkRunner
  policy?: MemoryPolicy
  dreamMaxTurns?: number
  /** Codex memories.max_unused_days 对齐：超过 N 天未触碰的记忆进入整合清理候选（默认 30）。 */
  dreamMaxUnusedDays?: number
  /**
   * Codex start.rs `source.is_non_root_agent()` 守卫对齐：只有根会话引擎可
   * 触发抽取/整合。子代理引擎接线时必须显式传 false（默认 true 保持宿主语义）。
   */
  rootSession?: boolean
  /**
   * Codex memories.disable_on_external_context 对齐：会话启用 MCP 等外部上下文
   * 时返回 true → 跳过抽取/整合防污染（注入不受影响）。
   */
  hasExternalContext?: () => boolean
  listOtherSessionsTouchedSince?: (sinceMs: number) => Promise<string[]>
  /** Durable post-turn queue. Omit for lightweight in-process mode. */
  jobStore?: MemoryJobStore
  onSaved?: (paths: string[], kind: 'extract' | 'dream') => void
  onError?: (error: unknown, kind: 'extract' | 'dream') => void
  now?: () => number
}

interface TurnSnapshot { messages: LLMMessage[]; mainMemoryWrites: boolean }
const projectDreams = new Set<string>()
const projectScanAt = new Map<string, number>()
const keyOf = (message: LLMMessage): string => createHash('sha256').update(JSON.stringify(message)).digest('hex')

/** Session-owned overlap/cursor state plus an optional durable post-turn queue. */
export class MemoryHousekeeping {
  private cursor?: { key: string; index: number }
  private persistentCursorLoaded = false
  private pending?: TurnSnapshot
  private extracting?: Promise<void>
  private draining?: Promise<void>
  private drainRequested = false
  private persistentJobExecution = false
  private readonly jobOwner = `${process.pid}:${Math.random().toString(36).slice(2)}`
  private readonly controllers = new Set<AbortController>()
  private readonly inFlight = new Set<Promise<void>>()
  private disposed = false
  constructor(private readonly options: MemoryHousekeepingOptions) {}
  private enabled(): boolean {
    if (this.disposed) return false
    if (this.options.rootSession === false) return false // Codex is_non_root_agent 守卫
    if (this.options.memoryManager.isDisabled() || !this.options.runner) return false
    if (this.options.policy?.disableOnExternalContext && this.options.hasExternalContext?.()) return false
    return true
  }

  afterTurn(messages: LLMMessage[], options: { mainMemoryWrites?: boolean } = {}): Promise<void> {
    if (!this.enabled()) return Promise.resolve()
    if (this.options.jobStore) return this.enqueuePersistentTurn(messages, options)
    const snapshot = { messages: structuredClone(messages), mainMemoryWrites: options.mainMemoryWrites === true }
    const work = (async () => {
      if (this.options.policy?.extractMemoriesEnabled === true) await this.extract(snapshot)
      if (this.options.policy?.autoDreamEnabled === true && this.enabled()) await this.dream(snapshot)
    })()
    this.inFlight.add(work)
    void work.finally(() => this.inFlight.delete(work)).catch(() => {})
    return work
  }

  private cursorScope(): string {
    const dir = path.resolve(this.options.memoryManager.getMemoryDir())
    return `${process.platform === 'win32' ? dir.toLowerCase() : dir}::${this.options.sessionId}`
  }

  private async loadPersistentCursor(): Promise<void> {
    if (this.persistentCursorLoaded || !this.options.jobStore) return
    this.cursor = await this.options.jobStore.getCursor(this.cursorScope())
    this.persistentCursorLoaded = true
  }

  private async advanceCursor(cursor: { key: string; index: number }): Promise<void> {
    this.cursor = cursor
    if (this.options.jobStore) await this.options.jobStore.setCursor(this.cursorScope(), cursor)
  }

  private async enqueuePersistentTurn(messages: LLMMessage[], options: { mainMemoryWrites?: boolean }): Promise<void> {
    await this.loadPersistentCursor()
    const runExtract = this.options.policy?.extractMemoriesEnabled === true
    const runDream = this.options.policy?.autoDreamEnabled === true
    if (!runExtract && !runDream) return
    const snapshot = { messages: structuredClone(messages), mainMemoryWrites: options.mainMemoryWrites === true }
    const dedupeKey = createHash('sha256').update(JSON.stringify({
      sessionId: this.options.sessionId,
      memoryDir: path.resolve(this.options.memoryManager.getMemoryDir()),
      messages: snapshot.messages,
      mainMemoryWrites: snapshot.mainMemoryWrites,
      runExtract,
      runDream,
    })).digest('hex')
    await this.options.jobStore!.enqueue({
      sessionId: this.options.sessionId,
      memoryDir: this.options.memoryManager.getMemoryDir(),
      messages: snapshot.messages,
      mainMemoryWrites: snapshot.mainMemoryWrites,
      runExtract,
      runDream,
      dedupeKey,
    })
    await this.drainPersistentJobs()
  }

  /** Claim and finish durable work, including jobs left leased by a crashed host. */
  async recoverPendingJobs(): Promise<void> {
    if (!this.enabled() || !this.options.jobStore) return
    await this.loadPersistentCursor()
    await this.drainPersistentJobs()
  }

  private async drainPersistentJobs(maxJobs = 10): Promise<void> {
    if (!this.options.jobStore) return
    if (this.draining) {
      this.drainRequested = true
      return this.draining
    }
    this.draining = (async () => {
      do {
        this.drainRequested = false
        for (let i = 0; i < maxJobs && this.enabled(); i++) {
          const job = await this.options.jobStore!.claimNext(this.jobOwner)
          if (!job) break
          this.persistentJobExecution = true
          try {
            const snapshot: TurnSnapshot = { messages: job.messages, mainMemoryWrites: job.mainMemoryWrites }
            // Re-check the current policy at recovery time. A job persisted under
            // an older configuration must not bypass a later explicit disable.
            if (job.runExtract && this.options.policy?.extractMemoriesEnabled === true) await this.extract(snapshot)
            if (job.runDream && this.options.policy?.autoDreamEnabled === true && this.enabled()) await this.dream(snapshot)
            await this.options.jobStore!.complete(job.id, this.jobOwner)
          } catch (error) {
            await this.options.jobStore!.fail(job.id, this.jobOwner, error)
            this.options.onError?.(error, job.runDream ? 'dream' : 'extract')
          } finally {
            this.persistentJobExecution = false
          }
        }
      } while (this.drainRequested && this.enabled())
    })().finally(() => { this.draining = undefined })
    return this.draining
  }

  private extract(snapshot: TurnSnapshot): Promise<void> {
    if (this.extracting) { this.pending = snapshot; return this.extracting }
    this.extracting = (async () => {
      let next: TurnSnapshot | undefined = snapshot
      while (next && this.enabled()) {
        const current = next
        this.pending = undefined
        try {
          const last = current.messages.at(-1)
          let cursorIndex = -1
          if (this.cursor) {
            // Preserve position when the history prefix survives; identical assistant
            // replies in later turns must not accidentally advance the cursor.
            if (current.messages[this.cursor.index] && keyOf(current.messages[this.cursor.index]) === this.cursor.key) cursorIndex = this.cursor.index
            else for (let i = current.messages.length - 1; i >= 0; i--) {
              if (keyOf(current.messages[i]) === this.cursor.key) { cursorIndex = i; break }
            }
          }
          const additions = current.messages.slice(cursorIndex + 1).filter(m => m.role !== 'system')
          if (current.mainMemoryWrites) { if (last) await this.advanceCursor({ key: keyOf(last), index: current.messages.length - 1 }) }
          else if (additions.length) {
            const controller = new AbortController()
            this.controllers.add(controller)
            try {
              const manifest = (await this.options.memoryManager.listMemories()).map(m => `- ${m.filename}: ${m.description}`).join('\n')
              const result = await this.options.runner!({ kind: 'extract', maxTurns: 5, memoryDir: this.options.memoryManager.getMemoryDir(),
                messages: current.messages, signal: controller.signal,
                prompt: buildExtractAutoOnlyPrompt(additions.length, manifest) })
              if (result.completed && !controller.signal.aborted) {
                if (last) await this.advanceCursor({ key: keyOf(last), index: current.messages.length - 1 })
                if (result.writtenPaths?.length) this.options.onSaved?.(result.writtenPaths, 'extract')
              }
            } finally { this.controllers.delete(controller) }
          }
        } catch (err) { this.options.onError?.(err, 'extract'); if (this.persistentJobExecution) throw err }
        next = this.pending
      }
    })().finally(() => { this.extracting = undefined })
    return this.extracting
  }
  private async dream(snapshot: TurnSnapshot): Promise<void> {
    if (!this.options.listOtherSessionsTouchedSince) return
    const dir = this.options.memoryManager.getMemoryDir()
    const key = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir)
    if (projectDreams.has(key)) return
    projectDreams.add(key)
    const lockPath = path.join(dir, '.consolidate-lock')
    let acquired = false, completed = false, priorMtime = 0
    let releaseOwner: (() => void) | null = null
    const controller = new AbortController()
    this.controllers.add(controller)
    try {
      const stat = await fs.stat(lockPath).catch(() => null)
      priorMtime = stat?.mtimeMs || 0
      const now = this.options.now?.() ?? Date.now()
      if (now - priorMtime < 24 * 60 * 60 * 1000) return
      if (now - (projectScanAt.get(key) ?? -Infinity) < 10 * 60 * 1000) return
      projectScanAt.set(key, now)
      const other = [...new Set(await this.options.listOtherSessionsTouchedSince(priorMtime))].filter(id => id !== this.options.sessionId)
      if (other.length < 5 || !this.enabled()) return
      // No memory directory => no consolidation work.
      if (!(await fs.stat(dir).catch(() => null))?.isDirectory()) return
      releaseOwner = await acquireConsolidationOwner(dir)
      if (!releaseOwner) return
      // Another Host may have completed between our cheap stat and acquisition.
      const freshStat = await fs.stat(lockPath).catch(() => null)
      priorMtime = freshStat?.mtimeMs || 0
      if (now - priorMtime < 24 * 60 * 60 * 1000) return
      await assertMemoryBoundary(lockPath, dir)
      if (freshStat && now - freshStat.mtimeMs < 60 * 60 * 1000) {
        const pid = Number.parseInt(await fs.readFile(lockPath, 'utf8'), 10)
        try { if (Number.isFinite(pid)) { process.kill(pid, 0); return } } catch {}
      }
      await atomicMemoryWrite(lockPath, String(process.pid))
      acquired = true
      if (Number.parseInt(await fs.readFile(lockPath, 'utf8'), 10) !== process.pid) return

      // Codex phase2 对齐：整合前打 memoryDir 基线，整合后校验产物、失败回滚。
      // git 不可用时降级（baseline.ok=false），dream 照跑但不校验。
      const baseline = await prepareMemoryBaseline(dir)
      if (!baseline.ok) {
        this.options.onError?.(new Error(`memory baseline skipped: ${baseline.reason ?? 'unknown'}`), 'dream')
      }

      const extra =
        `Tool constraints: Bash is restricted to read-only exploration. Writes must remain inside the memory directory.\n\n` +
        `Sessions since last consolidation (${other.length}):\n${other.map(id => `- ${id}`).join('\n')}` +
        (await this.listUnusedMemories(dir))
      const result = await this.options.runner!({ kind: 'dream', maxTurns: this.options.dreamMaxTurns ?? 25, memoryDir: dir,
        messages: snapshot.messages, signal: controller.signal,
        prompt: buildConsolidationPrompt(dir, this.options.transcriptDir ?? this.options.workspaceRoot, extra) })
      completed = result.completed && !controller.signal.aborted

      // 产物校验（validate_consolidation_artifacts 语义）：越界/超限即回滚并视为失败。
      if (completed && baseline.ok) {
        const validation = await validateMemoryWorkspace(dir)
        if (!validation.ok) {
          await resetMemoryWorkspace(dir)
          completed = false
          this.options.onError?.(new Error(`dream validation failed, rolled back: ${validation.violations.join('; ')}`), 'dream')
        } else {
          await commitMemoryBaseline(dir)
        }
      }
      if (completed && result.writtenPaths?.length) this.options.onSaved?.(result.writtenPaths, 'dream')
    } catch (err) { this.options.onError?.(err, 'dream'); if (this.persistentJobExecution) throw err }
    finally {
      if (acquired && !completed) {
        try {
          if (priorMtime === 0) await fs.unlink(lockPath)
          else { await atomicMemoryWrite(lockPath, ''); await fs.utimes(lockPath, priorMtime / 1000, priorMtime / 1000) }
        } catch (err) { this.options.onError?.(err, 'dream') }
      }
      projectDreams.delete(key)
      releaseOwner?.()
      this.controllers.delete(controller)
    }
  }
  /** max_unused_days 对齐：mtime 超龄的记忆文件列为整合清理候选（Codex 默认 30 天）。 */
  private async listUnusedMemories(dir: string): Promise<string> {
    const days = this.options.dreamMaxUnusedDays ?? 30
    const cutoff = (this.options.now?.() ?? Date.now()) - days * 24 * 60 * 60 * 1000
    let entries: import('node:fs').Dirent[]
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return '' }
    const lines: string[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name === ENTRYPOINT_NAME || entry.name === MEMORY_SUMMARY_FILENAME) continue
      const stat = await fs.stat(path.join(dir, entry.name)).catch(() => null)
      if (stat && stat.mtimeMs < cutoff) lines.push(`- ${entry.name} (last touched ${stat.mtime.toISOString().slice(0, 10)})`)
    }
    return lines.length
      ? `\n\nPrune candidates (untouched for > ${days} days — remove unless still load-bearing):\n${lines.join('\n')}`
      : ''
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.pending = undefined
    for (const controller of this.controllers) controller.abort()
    await Promise.allSettled([...this.inFlight])
  }
}
