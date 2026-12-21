import { randomUUID } from 'node:crypto'
import { open, rename as fsRename, unlink, writeFile as fsWriteFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export type AtomicWriteData = string | Buffer
export type AtomicWritePhase = 'write' | 'fsync' | 'rename' | 'fallback'

export interface AtomicWriteErrorContext {
  filePath: string
  tempPath: string
  phase: AtomicWritePhase
  /** Zero-based rename attempt when the failure happened during the rename loop. */
  attempt?: number
}

export interface AtomicWriteOptions {
  /** fsync the temp file handle before rename. */
  durable?: boolean
  /**
   * Best-effort fsync of the parent directory after a durable rename.
   * Defaults to the value of `durable`; unsupported platforms silently skip it.
   */
  fsyncDirectory?: boolean
  /** Number of retries after the initial rename attempt for transient Windows lock codes. */
  renameRetries?: number
  /** Base backoff in ms; delay for retry N is `renameRetryDelayMs * 2 ** N`. */
  renameRetryDelayMs?: number
  /** Allow in-place rewrite after transient rename failures (docx policy only). */
  fallbackToInPlace?: boolean
  /** Override same-directory temp file naming. Default: `.<basename>.<uuid>.tmp`. */
  tempPath?: (filePath: string) => string
  /** Whether to unlink the temp file on failure. Defaults to true. */
  cleanupTemp?: boolean
  /** open(2) mode for the exclusive temp file; undefined uses Node's default. */
  tempMode?: number
  /** Encoding for string payloads. Defaults to utf8. */
  encoding?: BufferEncoding
  /** Injectable rename implementation (used by durableFile tests). */
  rename?: (from: string, to: string) => Promise<void>
  /** Optional error wrapper; receives the raw failure plus phase/temp context. */
  wrapError?: (error: unknown, context: AtomicWriteErrorContext) => unknown
}

const TRANSIENT_WINDOWS_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function isTransientLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  return TRANSIENT_WINDOWS_LOCK_CODES.has(code)
}

async function syncDirectoryBestEffort(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch {
    // Windows may reject opening/syncing directory handles; keep this best-effort.
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/**
 * Parameterized atomic replacement (same-directory exclusive temp file + rename).
 *
 * Callers own their durability policy explicitly:
 * - durable: fsync temp before rename (+ optional best-effort directory fsync)
 * - renameRetries/renameRetryDelayMs: transient Windows lock retry policy
 * - fallbackToInPlace: opt-in only for legacy docx saves; strict callers keep it false
 */
export async function atomicWriteFileWithPolicy(
  filePath: string,
  data: AtomicWriteData,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const durable = options.durable ?? false
  const fsyncDirectory = options.fsyncDirectory ?? durable
  const renameRetries = Math.max(0, options.renameRetries ?? 0)
  const renameRetryDelayMs = Math.max(0, options.renameRetryDelayMs ?? 50)
  const fallbackToInPlace = options.fallbackToInPlace ?? false
  const cleanupTemp = options.cleanupTemp ?? true
  const encoding = options.encoding ?? 'utf8'
  const rename = options.rename ?? fsRename
  const tempPath = options.tempPath
    ? options.tempPath(filePath)
    : join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`)

  const wrap = (error: unknown, phase: AtomicWritePhase, attempt?: number): unknown =>
    options.wrapError
      ? options.wrapError(error, {
          filePath,
          tempPath,
          phase,
          ...(attempt !== undefined ? { attempt } : {}),
        })
      : error

  let tempCreated = false
  let phase: AtomicWritePhase = 'write'
  let renameAttempt: number | undefined
  try {
    const handle = await open(tempPath, 'wx', options.tempMode)
    tempCreated = true
    try {
      if (typeof data === 'string') await handle.writeFile(data, encoding)
      else await handle.writeFile(data)
      if (durable) {
        phase = 'fsync'
        await handle.sync()
      }
    } finally {
      await handle.close()
    }

    phase = 'rename'
    for (let attempt = 0; ; attempt++) {
      renameAttempt = attempt
      try {
        await rename(tempPath, filePath)
        break
      } catch (error) {
        if (!isTransientLockError(error) || attempt >= renameRetries) throw error
        await sleep(renameRetryDelayMs * 2 ** attempt)
      }
    }

    if (durable && fsyncDirectory) await syncDirectoryBestEffort(dirname(filePath))
  } catch (error) {
    if (cleanupTemp && tempCreated) await unlink(tempPath).catch(() => {})
    if (fallbackToInPlace && isTransientLockError(error)) {
      try {
        if (typeof data === 'string') await fsWriteFile(filePath, data, encoding)
        else await fsWriteFile(filePath, data)
        if (durable && fsyncDirectory) await syncDirectoryBestEffort(dirname(filePath))
        return
      } catch (fallbackError) {
        throw wrap(fallbackError, 'fallback')
      }
    }
    throw wrap(error, phase, phase === 'rename' ? renameAttempt : undefined)
  }
}