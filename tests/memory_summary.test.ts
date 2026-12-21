import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { MemoryManager } from '../src/main/agent/memory/MemoryManager'
import {
  MEMORY_SUMMARY_FILENAME,
  MEMORY_SUMMARY_MAX_BYTES,
  readMemorySummary,
  truncateMemorySummary,
  writeMemorySummary,
  memorySummaryPath
} from '../src/main/agent/memory/memorySummary'
import { MEMORY_SUMMARY_BEGINS, MEMORY_SUMMARY_ENDS } from '../src/main/agent/memory/memoryReadPathPrompt'

describe('memory summary (bounded injection layer)', () => {
  let root: string
  let memoryDir: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-memory-summary-'))
    memoryDir = path.join(root, 'memory')
    fs.mkdirSync(memoryDir, { recursive: true })
  })
  afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }) } catch {} })

  it('readMemorySummary returns null when missing or empty', () => {
    expect(readMemorySummary(memoryDir)).toBeNull()
    fs.writeFileSync(memorySummaryPath(memoryDir), '   \n', 'utf8')
    expect(readMemorySummary(memoryDir)).toBeNull()
  })

  it('truncateMemorySummary caps bytes and tokens at line boundaries', () => {
    const within = 'line one\nline two'
    expect(truncateMemorySummary(within)).toEqual({ content: within, truncated: false })

    // 超字节上限：按行截断
    const big = Array.from({ length: 500 }, (_, i) => `line-${i}-${'x'.repeat(40)}`).join('\n')
    const result = truncateMemorySummary(big)
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.content, 'utf8')).toBeLessThanOrEqual(MEMORY_SUMMARY_MAX_BYTES)

    // 单行超限：字节安全切（不撕裂 UTF-8）
    const oneLine = '汉'.repeat(6000)
    const single = truncateMemorySummary(oneLine)
    expect(single.truncated).toBe(true)
    expect(Buffer.byteLength(single.content, 'utf8')).toBeLessThanOrEqual(MEMORY_SUMMARY_MAX_BYTES)
    // 未撕裂:截断后仍是合法字符串且不含替换符
    expect(single.content.includes('\uFFFD')).toBe(false)
  })

  it('writeMemorySummary enforces the byte cap and readMemorySummary round-trips', async () => {
    await writeMemorySummary(memoryDir, '# Memory Summary\n\n- prefers bun test\n')
    const summary = readMemorySummary(memoryDir)
    expect(summary).not.toBeNull()
    expect(summary!.content).toContain('prefers bun test')
    expect(summary!.truncated).toBe(false)

    await expect(writeMemorySummary(memoryDir, 'x'.repeat(MEMORY_SUMMARY_MAX_BYTES + 1)))
      .rejects.toThrow(/exceeds/)
  })

  it('MemoryManager prompt switches to summary mode and falls back without a summary', async () => {
    const manager = new MemoryManager({ workspaceRoot: root, customMemoryDir: memoryDir })
    await manager.ensureMemoryDir()

    // fallback：无 summary → 旧全量索引注入
    fs.writeFileSync(manager.getEntrypointPath(), '# Memory Index\n\n- [Topic](feedback_x.md) — legacy index line\n', 'utf8')
    const legacy = manager.buildMemoryPrompt()
    expect(legacy).toContain('# Auto Memory')
    expect(legacy).toContain('## Current MEMORY.md Index')
    expect(legacy).toContain('legacy index line')

    // summary 模式：有界摘要 + read_path 提示，索引不再全量注入
    await writeMemorySummary(memoryDir, '# Memory Summary\n\n## User Profile\n- data scientist, prefers concise answers\n')
    const summaryPrompt = manager.buildMemoryPrompt()
    expect(summaryPrompt).toContain(MEMORY_SUMMARY_BEGINS)
    expect(summaryPrompt).toContain(MEMORY_SUMMARY_ENDS)
    expect(summaryPrompt).toContain('prefers concise answers')
    expect(summaryPrompt).toContain('Skip memory ONLY when the request is clearly self-contained')
    expect(summaryPrompt).not.toContain('## Current MEMORY.md Index')
    expect(summaryPrompt).not.toContain('legacy index line')

    // promptCache：摘要变化后失效重建
    await writeMemorySummary(memoryDir, '# Memory Summary\n\n- updated digest\n')
    expect(manager.buildMemoryPrompt()).toContain('updated digest')
  })

  it('listMemories excludes the summary file (UI/topic 列表不受污染)', async () => {
    const manager = new MemoryManager({ workspaceRoot: root, customMemoryDir: memoryDir })
    await manager.ensureMemoryDir()
    await manager.saveMemory({ filename: 'user_profile.md', name: 'Profile', description: 'd', type: 'user', content: 'body' })
    await writeMemorySummary(memoryDir, '# Memory Summary\n')
    const items = await manager.listMemories()
    expect(items.map(i => i.filename)).toEqual(['user_profile.md'])
  })
})
