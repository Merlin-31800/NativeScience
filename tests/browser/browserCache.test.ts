import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { BrowserCache } from '../../src/main/browser/browserCache'

async function tempCache(): Promise<{ cache: BrowserCache; dir: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nexus-browser-cache-'))
  const cache = new BrowserCache(dir)
  await cache.init()
  return { cache, dir }
}

function entry(key = 'k') {
  return {
    key,
    url: 'https://search.bilibili.com/all?keyword=x',
    kind: 'bilibili-search',
    data: [{ title: 'a', link: 'https://www.bilibili.com/video/BV1' }],
    evidence: [{ url: 'https://www.bilibili.com/video/BV1', quote: 'a' }],
    fetchedAt: Date.now(),
    ttlMs: 30,
  }
}

describe('BrowserCache', () => {
  it('serves fresh entries, marks expired ones stale, and counts the stats', async () => {
    const { cache, dir } = await tempCache()
    try {
      cache.set(entry())
      expect(cache.get('k')?.stale).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(cache.get('k')?.stale).toBe(true)
      expect(cache.stats()).toMatchObject({ entries: 1, hits: 1, staleHits: 1, misses: 0 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('honours the enabled switch and clears the store', async () => {
    const { cache, dir } = await tempCache()
    try {
      cache.set(entry())
      cache.setConfig({ enabled: false })
      expect(cache.get('k')).toBeNull()
      expect(cache.stats().enabled).toBe(false)
      cache.setConfig({ enabled: true })
      await cache.clear()
      expect(cache.stats().entries).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists entries and config for the next launch', async () => {
    const { cache, dir } = await tempCache()
    try {
      cache.set(entry())
      cache.setConfig({ ttlSearchMs: 1234 })
      await new Promise((resolve) => setTimeout(resolve, 400))
      const reopened = new BrowserCache(dir)
      await reopened.init()
      expect(reopened.getConfig().ttlSearchMs).toBe(1234)
      expect(reopened.get('k')?.entry.data).toEqual(entry().data)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
