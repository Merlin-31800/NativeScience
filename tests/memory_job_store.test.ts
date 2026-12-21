import { describe, it, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { MemoryJobStore } from '../src/main/agent/memory/MemoryJobStore'

const message = [{ role: 'user' as const, content: 'remember bun test' }]

describe('MemoryJobStore', () => {
  const roots: string[] = []
  afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))) })

  async function createStore() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-memory-jobs-'))
    roots.push(root)
    return { root, store: new MemoryJobStore(path.join(root, 'memory-jobs.json')) }
  }

  it('persists jobs and deduplicates the same turn across store instances', async () => {
    const { root, store } = await createStore()
    const input = { sessionId: 's1', memoryDir: path.join(root, 'memory'), messages: message, mainMemoryWrites: false, runExtract: true, runDream: false, dedupeKey: 'same' }
    const first = await store.enqueue(input)
    const second = await new MemoryJobStore(path.join(root, 'memory-jobs.json')).enqueue(input)
    expect(second.id).toBe(first.id)
    expect((await store.listJobs()).map(job => job.status)).toEqual(['queued'])
  })

  it('leases exclusively and allows recovery after lease expiry', async () => {
    const { root, store } = await createStore()
    await store.enqueue({ sessionId: 's1', memoryDir: path.join(root, 'memory'), messages: message, mainMemoryWrites: false, runExtract: true, runDream: false, dedupeKey: 'lease', now: 1000 })
    const first = await store.claimNext('worker-a', 100, 1000)
    expect(first?.leaseOwner).toBe('worker-a')
    expect(await store.claimNext('worker-b', 100, 1050)).toBeUndefined()
    const recovered = await new MemoryJobStore(path.join(root, 'memory-jobs.json')).claimNext('worker-b', 100, 1101)
    expect(recovered?.leaseOwner).toBe('worker-b')
    expect(await store.complete(recovered!.id, 'worker-a')).toBe(false)
    expect(await store.complete(recovered!.id, 'worker-b')).toBe(true)
  })

  it('persists cursor state and marks exhausted failures', async () => {
    const { root, store } = await createStore()
    await store.setCursor('scope', { key: 'abc', index: 2 })
    expect(await new MemoryJobStore(path.join(root, 'memory-jobs.json')).getCursor('scope')).toEqual({ key: 'abc', index: 2 })
    await store.enqueue({ sessionId: 's1', memoryDir: path.join(root, 'memory'), messages: message, mainMemoryWrites: false, runExtract: true, runDream: false, dedupeKey: 'fail' })
    const job = await store.claimNext('worker', 60_000)
    expect(await store.fail(job!.id, 'worker', new Error('boom'), 1)).toBe(true)
    expect((await store.listJobs())[0].status).toBe('failed')
    expect((await store.listJobs())[0].lastError).toBe('boom')
  })
})
