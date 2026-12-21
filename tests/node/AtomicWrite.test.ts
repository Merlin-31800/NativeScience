import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { atomicWriteFileWithPolicy } from '../../src/main/utils/atomicWrite'
import { KeyedWriteQueue, normalizeWriteKey } from '../../src/main/utils/keyedWriteQueue'
import { atomicMemoryWrite } from '../../src/main/agent/memory/MemoryFileService'
import { atomicLibraryWrite } from '../../src/main/library/LibraryService'

const eperm = () => Object.assign(new Error('transient lock'), { code: 'EPERM' })
const eio = () => Object.assign(new Error('io boom'), { code: 'EIO' })

describe('atomicWriteFileWithPolicy (F08 shared helper)', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })))
  })

  async function fixture() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-f08-'))
    dirs.push(dir)
    const target = path.join(dir, 'target.md')
    await fs.writeFile(target, 'original', 'utf8')
    return { dir, target }
  }

  it('retries transient rename failures according to policy and cleans temp', async () => {
    const { dir, target } = await fixture()
    let attempts = 0
    const injectedRename = async (from: string, to: string) => {
      attempts += 1
      if (attempts <= 2) throw eperm()
      await fs.rename(from, to)
    }
    await atomicWriteFileWithPolicy(target, 'new-content', {
      durable: false,
      renameRetries: 2,
      renameRetryDelayMs: 1,
      fallbackToInPlace: false,
      rename: injectedRename,
    })
    expect(attempts).toBe(3)
    expect(await fs.readFile(target, 'utf8')).toBe('new-content')
    expect(await fs.readdir(dir)).toEqual(['target.md'])
  })

  it('strict policy rejects after exhausting retries, keeps original and never falls back in place', async () => {
    const { dir, target } = await fixture()
    let attempts = 0
    const injectedRename = async () => {
      attempts += 1
      throw eperm()
    }
    await expect(
      atomicWriteFileWithPolicy(target, 'must-not-land', {
        durable: true,
        fsyncDirectory: false,
        renameRetries: 1,
        renameRetryDelayMs: 1,
        fallbackToInPlace: false,
        rename: injectedRename,
      })
    ).rejects.toThrow(/transient lock/)
    expect(attempts).toBe(2)
    expect(await fs.readFile(target, 'utf8')).toBe('original')
    expect(await fs.readdir(dir)).toEqual(['target.md'])
  })

  it('fallbackToInPlace rewrites in place only after retryable rename failures exhaust retries', async () => {
    const { dir, target } = await fixture()
    let attempts = 0
    const injectedRename = async () => {
      attempts += 1
      throw eperm()
    }
    await atomicWriteFileWithPolicy(target, 'fallback-content', {
      durable: false,
      renameRetries: 1,
      renameRetryDelayMs: 1,
      fallbackToInPlace: true,
      rename: injectedRename,
    })
    expect(attempts).toBe(2)
    expect(await fs.readFile(target, 'utf8')).toBe('fallback-content')
    expect(await fs.readdir(dir)).toEqual(['target.md'])
  })

  it('does not fall back for non-retryable rename errors even when fallbackToInPlace is true', async () => {
    const { dir, target } = await fixture()
    let attempts = 0
    const injectedRename = async () => {
      attempts += 1
      throw eio()
    }
    await expect(
      atomicWriteFileWithPolicy(target, 'must-not-land', {
        durable: false,
        renameRetries: 4,
        renameRetryDelayMs: 1,
        fallbackToInPlace: true,
        rename: injectedRename,
      })
    ).rejects.toThrow(/io boom/)
    expect(attempts).toBe(1)
    expect(await fs.readFile(target, 'utf8')).toBe('original')
    expect(await fs.readdir(dir)).toEqual(['target.md'])
  })

  it('supports custom temp naming and wrapError context', async () => {
    const { dir, target } = await fixture()
    let seenTemp = ''
    const injectedRename = async (from: string) => {
      seenTemp = path.basename(from)
      throw eio()
    }
    let wrapCalls = 0
    await expect(
      atomicWriteFileWithPolicy(target, 'x', {
        durable: false,
        tempPath: () => path.join(dir, '.custom-temp.tmp'),
        wrapError: (error, context) => {
          wrapCalls += 1
          const cause = error instanceof Error ? error.message : String(error)
          return new Error(`wrapped:${context.phase}:${context.attempt ?? 'na'}:${cause}`)
        },
        rename: injectedRename,
      })
    ).rejects.toThrow(/wrapped:rename:0:io boom/)
    expect(seenTemp).toBe('.custom-temp.tmp')
    expect(wrapCalls).toBe(1)
    expect(await fs.readdir(dir)).toEqual(['target.md'])
  })

  it('memory and library wrappers preserve strict atomic replacement and leave no temp', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-f08-wrappers-'))
    dirs.push(dir)
    const memoryTarget = path.join(dir, 'memory.md')
    const libraryTarget = path.join(dir, 'library.md')
    await fs.writeFile(memoryTarget, 'old-memory', 'utf8')
    await fs.writeFile(libraryTarget, 'old-library', 'utf8')
    await atomicMemoryWrite(memoryTarget, 'new-memory')
    await atomicLibraryWrite(libraryTarget, 'new-library')
    expect(await fs.readFile(memoryTarget, 'utf8')).toBe('new-memory')
    expect(await fs.readFile(libraryTarget, 'utf8')).toBe('new-library')
    expect((await fs.readdir(dir)).sort()).toEqual(['library.md', 'memory.md'])
  })
})

describe('KeyedWriteQueue (F08 shared queue helper)', () => {
  it('normalizes resolve-equivalent paths and platform case policy', () => {
    const base = path.join(os.tmpdir(), 'nexus-queue')
    expect(normalizeWriteKey(path.join(base, 'sub', '..', 'a.md'))).toBe(normalizeWriteKey(path.join(base, 'a.md')))
    const upper = path.join(os.tmpdir(), 'Nexus-Queue-Mix', 'A.md')
    const lower = path.join(os.tmpdir(), 'nexus-queue-mix', 'a.md')
    if (process.platform === 'win32') expect(normalizeWriteKey(upper)).toBe(normalizeWriteKey(lower))
    else expect(normalizeWriteKey(upper)).not.toBe(normalizeWriteKey(lower))
  })

  it('serializes equivalent spellings and isolates different keys', async () => {
    const queue = new KeyedWriteQueue()
    const events: string[] = []
    const fileA = path.join(os.tmpdir(), 'Nexus-Q', 'a.md')
    const equivalentA = path.join(os.tmpdir(), 'Nexus-Q', 'sub', '..', 'a.md')
    const fileB = path.join(os.tmpdir(), 'Nexus-Q', 'b.md')
    await Promise.all([
      queue.enqueue(fileA, async () => {
        events.push('A-start')
        await new Promise((resolve) => setTimeout(resolve, 25))
        events.push('A-end')
      }),
      queue.enqueue(equivalentA, async () => {
        events.push('A2-start')
        events.push('A2-end')
      }),
      queue.enqueue(fileB, async () => {
        events.push('B-start')
        events.push('B-end')
      }),
    ])
    expect(events.indexOf('A2-start')).toBeGreaterThan(events.indexOf('A-end'))
    expect(events.indexOf('B-start')).toBeLessThan(events.indexOf('A-end'))
  })

  it('settles a rejected job without blocking later jobs on the same key', async () => {
    const queue = new KeyedWriteQueue()
    const key = path.join(os.tmpdir(), 'nexus-q-reject', 'a.md')
    const order: string[] = []
    const first = queue.enqueue(key, async () => {
      order.push('first')
      throw new Error('first failed')
    })
    const second = queue.enqueue(key, async () => {
      order.push('second')
      return 'ok'
    })
    await expect(first).rejects.toThrow(/first failed/)
    await expect(second).resolves.toBe('ok')
    expect(order).toEqual(['first', 'second'])
    // Queue can still accept the same key after settle/cleanup.
    await expect(queue.enqueue(key, async () => 'third')).resolves.toBe('third')
  })
})