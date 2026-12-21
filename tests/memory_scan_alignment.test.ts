import { describe, expect, it, afterEach } from 'bun:test'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { MemoryManager } from '../src/main/agent/memory/MemoryManager'
import { normalizeMemoryWriteKey, enqueueMemoryWrite } from '../src/main/agent/memory/MemoryFileService'

/**
 * 上游取证(2026-10-02,上游原文):
 * - 写队列键:cc-haha 单一方案 = 裸 path.resolve(memory.ts:289→360→629,无 realpath/大小写折叠)。
 *   本仓曾在 RestrictedMemoryFork 用 realpath 预规范化 → 与 Service/Manager 的
 *   resolve+lowercase 键不一致,连接目录下 UI 写与 fork 写失去互斥。统一为共享
 *   normalizeMemoryWriteKey。
 * - 记忆扫描:cc-haha memoryScan.ts:21-22 —— MAX_MEMORY_FILES=200(mtime 降序后截取)
 *   + FRONTMATTER_MAX_LINES=30(仅解析文件头 frontmatter)。本仓 listMemories 原为
 *   无上限、无排序、全文解析。
 */

const temporary: string[] = []
afterEach(async () => {
  delete process.env.NEXUS_DISABLE_AUTO_MEMORY
  await Promise.all(temporary.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function fixture() {
  process.env.NEXUS_DISABLE_AUTO_MEMORY = '0'
  const root = await mkdtemp(join(tmpdir(), 'nexus-memory-scan-'))
  temporary.push(root)
  const memoryDir = join(root, 'memory')
  await fs.mkdir(memoryDir, { recursive: true })
  const manager = new MemoryManager({ workspaceRoot: root, customMemoryDir: memoryDir })
  return { root, memoryDir, manager }
}

const TOPIC = (n: number) => `---\nname: topic-${n}\ndescription: d${n}\ntype: project\ndate: 2026-10-02\n---\nbody ${n}\n`

describe('normalizeMemoryWriteKey — single shared queue key scheme', () => {
  it('uses the platform case policy for write queue keys', () => {
    const upper = join(tmpdir(), 'Nexus-MEM', 'MEMORY.md')
    const lower = join(tmpdir(), 'nexus-mem', 'memory.md')
    if (process.platform === 'win32') expect(normalizeMemoryWriteKey(upper)).toBe(normalizeMemoryWriteKey(lower))
    else expect(normalizeMemoryWriteKey(upper)).not.toBe(normalizeMemoryWriteKey(lower))
  })

  it('equivalent spellings serialize on one queue (no interleaved execution)', async () => {
    const events: string[] = []
    const spellingA = join(tmpdir(), 'Nexus-Queue-Case', 'a.md')
    const spellingB = process.platform === 'win32'
      ? join(tmpdir(), 'nexus-queue-case', 'a.md')
      : join(tmpdir(), 'Nexus-Queue-Case') + '/./a.md'
    await Promise.all([
      enqueueMemoryWrite(spellingA, async () => {
        events.push('A-start')
        await new Promise(r => setTimeout(r, 30))
        events.push('A-end')
      }),
      enqueueMemoryWrite(spellingB, async () => {
        events.push('B-start')
        events.push('B-end')
      }),
    ])
    expect(events.indexOf('B-start')).toBeGreaterThan(events.indexOf('A-end'))
  })
})

describe('MemoryManager.listMemories — memoryScan alignment (200 / mtime-desc / 30-line head)', () => {
  it('caps at the 200 newest topic files by mtime and drops the oldest beyond the cap', async () => {
    const { memoryDir, manager } = await fixture()
    const total = 205
    for (let i = 0; i < total; i++) {
      await fs.writeFile(join(memoryDir, `topic-${String(i).padStart(3, '0')}.md`), TOPIC(i), 'utf-8')
      const stamp = new Date(1_700_000_000_000 + i * 1000)
      await utimes(join(memoryDir, `topic-${String(i).padStart(3, '0')}.md`), stamp, stamp)
    }
    const items = await manager.listMemories()
    expect(items).toHaveLength(200)
    expect(items[0]?.name).toBe('topic-204') // 最新在前
    expect(items.map(item => item.name)).not.toContain('topic-000') // 最旧的 5 个被截掉
    expect(items.map(item => item.name)).not.toContain('topic-004')
  })

  it('parses frontmatter from the 30-line head; MEMORY.md stays excluded', async () => {
    const { memoryDir, manager } = await fixture()
    await fs.writeFile(join(memoryDir, 'MEMORY.md'), '# index\n- [topic](topic.md)\n', 'utf-8')
    await fs.writeFile(join(memoryDir, 'topic.md'), TOPIC(1), 'utf-8')
    const items = await manager.listMemories()
    expect(items.map(item => item.name)).toEqual(['topic-1'])
  })
})
