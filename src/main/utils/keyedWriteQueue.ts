import { resolve } from 'node:path'

/**
 * Shared write-queue key normalization: resolve relative spellings and
 * case-fold on Windows so equivalent paths serialize on one queue.
 */
export function normalizeWriteKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Per-path serial queue with the historical Map<key, tailPromise> behavior:
 * - same normalized key runs strictly FIFO;
 * - a rejected job settles only its own promise and does not block later jobs;
 * - the map entry is deleted after the tail settles so idle keys don't leak.
 */
export class KeyedWriteQueue {
  private readonly tails = new Map<string, Promise<unknown>>()

  async enqueue<T>(filePath: string, work: () => Promise<T>): Promise<T> {
    const key = normalizeWriteKey(filePath)
    const previous = this.tails.get(key) || Promise.resolve()
    const current = previous.catch(() => {}).then(work)
    this.tails.set(key, current)
    try {
      return await current
    } finally {
      if (this.tails.get(key) === current) this.tails.delete(key)
    }
  }
}