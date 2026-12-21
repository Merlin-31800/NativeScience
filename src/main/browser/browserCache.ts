import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BrowserCacheConfig,
  BrowserCacheStats,
  BrowserEvidence,
} from '../../shared/browserAgent'

export type CacheTtlClass = 'search' | 'list' | 'static'

export interface BrowserCacheEntry {
  key: string
  url: string
  kind: string
  data: unknown
  evidence: BrowserEvidence[]
  fetchedAt: number
  ttlMs: number
}

const MAX_ENTRIES = 200

export const DEFAULT_CACHE_CONFIG: BrowserCacheConfig = {
  enabled: true,
  ttlSearchMs: 5 * 60_000,
  ttlListMs: 10 * 60_000,
  ttlStaticMs: 24 * 60 * 60_000,
}

/**
 * Result cache for read-only web extraction (Chrome-like: memory first, then a
 * small disk file; stale entries are returned immediately and refreshed in the
 * background by the caller).
 */
export class BrowserCache {
  private readonly entries = new Map<string, BrowserCacheEntry>()
  private config: BrowserCacheConfig = { ...DEFAULT_CACHE_CONFIG }
  private hits = 0
  private misses = 0
  private staleHits = 0
  private persistTimer: ReturnType<typeof setTimeout> | undefined
  private readonly file: string

  constructor(private readonly dir: string) {
    this.file = path.join(dir, 'browser-cache.json')
  }

  async init(): Promise<void> {
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { config?: Partial<BrowserCacheConfig>; entries?: BrowserCacheEntry[] }
      if (parsed.config) this.config = { ...this.config, ...parsed.config }
      for (const entry of parsed.entries ?? []) {
        if (entry?.key && Array.isArray(entry.evidence) && typeof entry.fetchedAt === 'number') {
          this.entries.set(entry.key, entry)
        }
      }
    } catch {
      // first run or an unreadable cache file: start empty
    }
    await mkdir(this.dir, { recursive: true }).catch(() => undefined)
  }

  getConfig(): BrowserCacheConfig {
    return { ...this.config }
  }

  setConfig(patch: Partial<BrowserCacheConfig>): BrowserCacheConfig {
    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled
    for (const key of ['ttlSearchMs', 'ttlListMs', 'ttlStaticMs'] as const) {
      const value = patch[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) this.config[key] = value
    }
    void this.persist()
    return this.getConfig()
  }

  ttlFor(kind: CacheTtlClass): number {
    if (kind === 'search') return this.config.ttlSearchMs
    if (kind === 'list') return this.config.ttlListMs
    return this.config.ttlStaticMs
  }

  /** A fresh entry is served as a hit; a stale one is served immediately and refreshed by the caller. */
  get(key: string): { entry: BrowserCacheEntry; stale: boolean } | null {
    if (!this.config.enabled) return null
    const entry = this.entries.get(key)
    if (!entry) {
      this.misses += 1
      return null
    }
    const stale = Date.now() - entry.fetchedAt > entry.ttlMs
    if (stale) this.staleHits += 1
    else this.hits += 1
    return { entry, stale }
  }

  set(entry: BrowserCacheEntry): void {
    if (!this.config.enabled) return
    this.entries.set(entry.key, entry)
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = [...this.entries.values()].sort((a, b) => a.fetchedAt - b.fetchedAt)[0]
      if (!oldest) break
      this.entries.delete(oldest.key)
    }
    void this.persist()
  }

  async clear(): Promise<void> {
    this.entries.clear()
    this.hits = 0
    this.misses = 0
    this.staleHits = 0
    await this.persist()
  }

  stats(): BrowserCacheStats {
    const total = this.hits + this.staleHits + this.misses
    return {
      enabled: this.config.enabled,
      entries: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      staleHits: this.staleHits,
      hitRate: total === 0 ? 0 : (this.hits + this.staleHits) / total,
      ttlSearchMs: this.config.ttlSearchMs,
      ttlListMs: this.config.ttlListMs,
      ttlStaticMs: this.config.ttlStaticMs,
    }
  }

  private persist(): Promise<void> {
    if (this.persistTimer) return Promise.resolve()
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      void this.writeFile()
    }, 250)
    this.persistTimer.unref?.()
    return Promise.resolve()
  }

  private async writeFile(): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true })
      const payload = JSON.stringify({ config: this.config, entries: [...this.entries.values()] })
      await writeFile(this.file, payload, 'utf8')
    } catch {
      // the cache is best-effort; extraction still works without it
    }
  }
}
