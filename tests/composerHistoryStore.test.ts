import { describe, expect, it } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ComposerHistoryStore } from '../src/main/session/composerHistoryStore'

async function tempFile(): Promise<{ root: string; file: string }> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-composer-history-'))
  return { root, file: join(root, 'history.jsonl') }
}

function waitForChild(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderr = ''
    child.stderr?.on('data', data => { stderr += String(data) })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`worker exited ${code}: ${stderr}`)))
  })
}

function readFromChild(child: ReturnType<typeof spawn>): Promise<{ metadata: any; batch: any }> {
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = ''
    child.stdout?.on('data', data => { stdout += String(data) })
    child.stderr?.on('data', data => { stderr += String(data) })
    child.once('error', reject)
    child.once('exit', code => {
      if (code !== 0) return reject(new Error(`reader exited ${code}: ${stderr}`))
      try { resolve(JSON.parse(stdout)) } catch (error) { reject(new Error(`invalid reader output: ${stdout}\n${String(error)}`)) }
    })
  })
}

describe('host-owned composer history.jsonl', () => {
  it('keeps session identity in append-only records and isolates migration deduplication by session', async () => {
    const { root, file } = await tempFile()
    try {
      const store = new ComposerHistoryStore(file)
      await store.append('session-a', { text: 'same prompt', attachments: [] })
      await store.append('session-b', { text: 'same prompt', attachments: [] })
      await store.migrate('session-a', [{ text: 'same prompt', attachments: [] }, { text: 'legacy-a', attachments: [] }])
      await store.migrate('session-b', [{ text: 'same prompt', attachments: [] }, { text: 'legacy-b', attachments: [] }])
      const records = await store.readAll()
      expect(records.map(record => [record.sessionId, record.text])).toEqual([
        ['session-a', 'same prompt'],
        ['session-b', 'same prompt'],
        ['session-a', 'legacy-a'],
        ['session-b', 'legacy-b'],
      ])
      const raw = await readFile(file, 'utf8')
      const rawRecords = raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
      expect(rawRecords.every(record => record.session_id && typeof record.ts === 'number' && typeof record.text === 'string')).toBe(true)
      expect(Object.keys(rawRecords[0]).sort()).toEqual(['attachments', 'session_id', 'text', 'ts'])
      if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('serializes concurrent writers from separate OS processes into complete JSON lines', async () => {
    const { root, file } = await tempFile()
    try {
      const worker = join(import.meta.dir, 'composerHistoryStore.worker.ts')
      await Promise.all([
        waitForChild(spawn(process.execPath, [worker, file, 'process-a', '25'], { stdio: ['ignore', 'ignore', 'pipe'] })),
        waitForChild(spawn(process.execPath, [worker, file, 'process-b', '25'], { stdio: ['ignore', 'ignore', 'pipe'] })),
      ])
      const lines = (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean)
      expect(lines).toHaveLength(50)
      const records = lines.map(line => JSON.parse(line))
      expect(new Set(records.map(record => record.session_id))).toEqual(new Set(['process-a', 'process-b']))
      expect(records.every(record => typeof record.text === 'string' && Array.isArray(record.attachments))).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('supports a separate process reading metadata and a newest-first batch', async () => {
    const { root, file } = await tempFile()
    try {
      const worker = join(import.meta.dir, 'composerHistoryStore.worker.ts')
      await waitForChild(spawn(process.execPath, [worker, file, 'reader-source', '20'], { stdio: ['ignore', 'ignore', 'pipe'] }))
      const result = await readFromChild(spawn(process.execPath, [worker, file, 'read'], { stdio: ['ignore', 'pipe', 'pipe'] }))
      expect(result.metadata.entryCount).toBe(20)
      expect(result.batch.stale).toBe(false)
      expect(result.batch.entries[0].offset).toBe(19)
      expect(result.batch.entries[0].entry.text).toMatch(/^reader-source-\d+$/)
      const localStore = new ComposerHistoryStore(file)
      await expect(localStore.lookup(result.metadata.logId, 0)).resolves.toMatchObject({ sessionId: 'reader-source' })
      await expect(localStore.lookup('stale-log', 0)).resolves.toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps malformed rows in the offset space so cursors do not shift', async () => {
    const { root, file } = await tempFile()
    try {
      await writeFile(file, [
        JSON.stringify({ session_id: 's', ts: 1, text: 'oldest', attachments: [] }),
        '{malformed',
        JSON.stringify({ session_id: 's', ts: 2, text: 'newest', attachments: [] }),
        '',
      ].join('\n'), 'utf8')
      const store = new ComposerHistoryStore(file)
      const metadata = await store.metadata()
      expect(metadata.entryCount).toBe(3)
      const batch = await store.lookupBatch({ logId: metadata.logId, endOffset: 2, expectedCount: metadata.entryCount })
      expect(batch.entries.map(item => item.offset)).toEqual([2, 1, 0])
      expect(batch.entries[1].entry).toBeNull()
      expect(batch.nextOlderCursor).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps a continuation cursor valid across append-only writes and invalidates it after trimming', async () => {
    const { root, file } = await tempFile()
    try {
      const store = new ComposerHistoryStore(file)
      for (let index = 0; index < 200; index++) await store.append('cursor-session', { text: `row-${index}`, attachments: [] })
      const metadata = await store.metadata()
      const first = await store.lookupBatch({ logId: metadata.logId, endOffset: metadata.entryCount - 1, expectedCount: metadata.entryCount })
      expect(first.entries[0].entry?.text).toBe('row-199')
      expect(first.entries).toHaveLength(128)
      expect(first.nextOlderCursor).toBeDefined()
      await store.append('cursor-session', { text: 'newest-after-cursor', attachments: [] })
      const continued = await store.lookupBatch(first.nextOlderCursor!)
      expect(continued.stale).toBe(false)
      expect(continued.entries.some(item => item.entry?.text === 'row-0')).toBe(true)

      for (let index = 200; index < 330; index++) await store.append('cursor-session', { text: `large-${index}-${'x'.repeat(20_000)}`, attachments: [] })
      const stale = await store.lookupBatch(first.nextOlderCursor!)
      expect(stale.stale).toBe(true)
      expect(stale.entries).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('invalidates a continuation cursor when its byte anchor changes even if the row count is unchanged', async () => {
    const { root, file } = await tempFile()
    try {
      const store = new ComposerHistoryStore(file)
      for (let index = 0; index < 140; index++) await store.append('anchor-session', { text: `row-${index}`, attachments: [] })
      const metadata = await store.metadata()
      const first = await store.lookupBatch({ logId: metadata.logId, endOffset: metadata.entryCount - 1, expectedCount: metadata.entryCount })
      const cursor = first.nextOlderCursor!
      expect(cursor.byteAnchor).toBeTypeOf('number')
      const raw = (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean)
      raw[0] = JSON.stringify({ session_id: 'anchor-session', ts: 2, text: 'prefix-row-with-a-different-byte-length', attachments: [] })
      await writeFile(file, `${raw.join('\n')}\n`, 'utf8')
      const stale = await store.lookupBatch(cursor)
      expect(stale.stale).toBe(true)
      expect(stale.entries).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('ignores a torn or malformed line while preserving later appends', async () => {
    const { root, file } = await tempFile()
    try {
      await writeFile(file, `${JSON.stringify({ session_id: 's1', ts: 1, text: 'valid', attachments: [] })}\n{"session_id":"torn"`, 'utf8')
      const store = new ComposerHistoryStore(file)
      expect((await store.readAll()).map(record => record.text)).toEqual(['valid'])
      await store.append('s1', { text: 'after recovery', attachments: [] })
      expect((await store.readAll()).map(record => record.text)).toEqual(['valid', 'after recovery'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves valid image paths while rejecting unsafe path content and excess attachments', async () => {
    const { root, file } = await tempFile()
    try {
      const store = new ComposerHistoryStore(file)
      await store.append('s1', {
        text: 'image prompt',
        attachments: [
          { id: 'valid', type: 'image', name: 'photo.png', size: 10, path: 'C:/workspace/photo.png' },
          { id: 'unsafe', type: 'image', name: 'bad.png', size: 10, path: `bad${String.fromCharCode(0)}path` },
          ...Array.from({ length: 25 }, (_, index) => ({ id: `extra-${index}`, type: 'image' as const, name: `${index}.png`, size: 1 })),
        ],
      })
      const [record] = await store.readAll()
      expect(record.attachments).toHaveLength(20)
      expect(record.attachments[0].path).toBe('C:/workspace/photo.png')
      expect(record.attachments.find(attachment => attachment.id === 'unsafe')?.path).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('trims oldest records under the bounded history file cap while retaining the newest record', async () => {
    const { root, file } = await tempFile()
    try {
      const store = new ComposerHistoryStore(file)
      await store.migrate('cap-session', Array.from({ length: 180 }, (_, index) => ({
        text: `record-${index}-${'x'.repeat(20_000)}`,
        attachments: [],
      })))
      const raw = await readFile(file, 'utf8')
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024)
      const records = await store.readAll()
      expect(records.at(-1)?.text.startsWith('record-179-')).toBe(true)
      expect(records.some(record => record.text.startsWith('record-0-'))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('recovers from a stale cross-process lock left by a crashed writer', async () => {
    const { root, file } = await tempFile()
    try {
      const lock = `${file}.lock`
      await writeFile(lock, 'dead-process', 'utf8')
      const stale = new Date(Date.now() - 120_000)
      await utimes(lock, stale, stale)
      const store = new ComposerHistoryStore(file)
      await store.append('recovered', { text: 'after stale lock', attachments: [] })
      expect((await store.readAll()).map(record => record.text)).toEqual(['after stale lock'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
