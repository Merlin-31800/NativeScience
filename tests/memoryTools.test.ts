import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { MemoryManager } from '../src/main/agent/memory/MemoryManager'
import {
  createMemoriesListTool,
  createMemoriesReadTool,
  createMemoriesSearchTool
} from '../src/main/agent/tools/memoryTools'

describe('memories_list / memories_read / memories_search tools', () => {
  let root: string
  let memoryDir: string
  let manager: MemoryManager
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-memory-tools-'))
    memoryDir = path.join(root, 'memory')
    manager = new MemoryManager({ workspaceRoot: root, customMemoryDir: memoryDir })
    await manager.ensureMemoryDir()
  })
  afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }) } catch {} })

  const ctx = () => ({ workspaceRoot: root }) as any

  it('memories_list paginates newest-first with caps', async () => {
    for (const [name, type] of [['alpha', 'user'], ['beta', 'feedback'], ['gamma', 'project']] as const) {
      await manager.saveMemory({ filename: `${name}.md`, name, description: `about ${name}`, type, content: `${name} body` })
    }
    const list = createMemoriesListTool(() => manager)
    const all = await list.execute({}, ctx())
    expect(all).toContain('of 3')
    expect(all).toContain('alpha.md [user]')
    // mtime 倒序：gamma 最新在最前
    expect(all.indexOf('gamma.md')).toBeLessThan(all.indexOf('alpha.md'))

    const page = await list.execute({ offset: 1, limit: 1 }, ctx())
    expect(page).toContain('memories 2-2 of 3')
    expect(page).not.toContain('gamma.md')

    const beyond = await list.execute({ offset: 10 }, ctx())
    expect(beyond).toContain('no memories beyond offset 10')
  })

  it('memories_read reads with line offsets, token budgets, and rejects escapes', async () => {
    const target = path.join(memoryDir, 'long.md')
    fs.writeFileSync(target, Array.from({ length: 200 }, (_, i) => `line ${i + 1}: ${'y'.repeat(30)}`).join('\n'), 'utf8')
    const read = createMemoriesReadTool(() => manager)

    const head = await read.execute({ filename: 'long.md', maxTokens: 200 }, ctx())
    expect(head).toContain('long.md lines 1-')
    expect(head).toContain('truncated at token budget; continue with startLine=')

    const resume = await read.execute({ filename: 'long.md', startLine: 150 }, ctx())
    expect(resume).toContain('lines 150-200 of 200')

    // 越界/绝对路径/不存在
    await expect(read.execute({ filename: '../escape.md' }, ctx())).rejects.toThrow(/Invalid memory filename/)
    await expect(read.execute({ filename: path.resolve(root, 'outside.md') }, ctx())).rejects.toThrow(/Invalid memory filename/)
    await expect(read.execute({ filename: 'missing.md' }, ctx())).rejects.toThrow(/not found/)
    // 指向 memoryDir 外的相对路径（符号链接场景由 assertMemoryBoundary 兜底）
    await expect(read.execute({ filename: 'sub/../../escape.md' }, ctx())).rejects.toThrow()
  })

  it('memories_search supports any / all_same_line / all_within_lines with result caps', async () => {
    fs.writeFileSync(path.join(memoryDir, 'a.md'), 'alpha prefers bun\ntesting guidelines\n', 'utf8')
    fs.writeFileSync(path.join(memoryDir, 'b.md'), 'release freeze\non 2026-03-05\nalpha mentioned separately\n', 'utf8')
    const search = createMemoriesSearchTool(() => manager)

    const any = await search.execute({ query: 'alpha freeze' }, ctx())
    expect(any).toContain('a.md:1:')
    expect(any).toContain('b.md:1:')

    const same = await search.execute({ query: 'alpha prefers', mode: 'all_same_line' }, ctx())
    expect(same).toContain('a.md:1:')
    expect(same).not.toContain('b.md:3:') // b 的 alpha 行没有 prefers

    const within = await search.execute({ query: 'freeze 2026-03-05', mode: 'all_within_lines', withinLines: 2 }, ctx())
    expect(within).toContain('b.md:1:')
    // 窗口外不命中
    const missWindow = await search.execute({ query: 'freeze 2026-03-05', mode: 'all_within_lines', withinLines: 1 }, ctx())
    expect(missWindow).toContain('no memory matches')

    const capped = await search.execute({ query: 'line alpha freeze bun testing guidelines 2026', maxResults: 1 }, ctx())
    expect(capped).toContain('result cap 1 reached')

    expect(await search.execute({ query: 'zzz-not-there' }, ctx())).toContain('no memory matches')
  })

  it('memories tools report disabled state', async () => {
    const disabledManager = new MemoryManager({ workspaceRoot: root, customMemoryDir: memoryDir, autoMemoryEnabled: false })
    const list = createMemoriesListTool(() => disabledManager)
    expect(await list.execute({}, ctx())).toContain('(memory system disabled)')
  })
})
