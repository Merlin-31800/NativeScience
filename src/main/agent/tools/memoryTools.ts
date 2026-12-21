import * as fs from 'fs'
import * as path from 'path'
import { z } from 'zod'
import type { AgentTool } from './ToolRegistry'
import type { MemoryManager } from '../memory/MemoryManager'
import { validateMemoryPath } from '../memory/paths'
import { assertMemoryBoundary } from '../memory/MemoryFileService'
import { estimateTokens } from '../memory/ContextCompactor'

/**
 * memories_list / memories_read / memories_search — 长期记忆按需检索通道
 * (Codex memories 对齐: codex-rs/ext/memories/src/backend.rs 语义)。
 * 注入侧只放有界摘要(MemoryManager summary mode),细节靠这三个工具取:
 * list 分页 ≤200、read 行偏移+token 预算(默认 20k)、search 三种匹配模式
 * (any / all_same_line / all_within_lines),结果 ≤200。只读、可并发。
 */

const MAX_LIST_PAGE = 200
const DEFAULT_LIST_PAGE = 50
const MAX_READ_TOKENS = 20_000
const MAX_SEARCH_RESULTS = 200
const DEFAULT_SEARCH_RESULTS = 50
const SEARCH_FILE_MAX_BYTES = 512 * 1024

export type MemoryToolContext = { workspaceRoot: string }

export function createMemoriesListTool(getMemoryManager: () => MemoryManager): AgentTool {
  return {
    name: 'memories_list',
    description: () =>
      '列出长期记忆条目(文件名/类型/标题/描述,按更新时间倒序)。先用它了解有哪些记忆,' +
      '再用 memories_read 读取详情。省略参数即取第一页。',
    searchHint: 'list memories long-term 记忆列表 enumerate',
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    parameters: z.object({
      offset: z.number().int().min(0).optional().describe('跳过前 N 条(默认 0)'),
      limit: z.number().int().min(1).max(MAX_LIST_PAGE).optional().describe(`每页条数(默认 ${DEFAULT_LIST_PAGE},最大 ${MAX_LIST_PAGE})`)
    }),
    execute: async ({ offset = 0, limit = DEFAULT_LIST_PAGE }: { offset?: number; limit?: number }) => {
      const manager = getMemoryManager()
      if (manager.isDisabled()) return '(memory system disabled)'
      const items = await manager.listMemories()
      const page = items.slice(offset, offset + limit)
      if (page.length === 0) {
        return offset > 0 ? `(no memories beyond offset ${offset}; total ${items.length})` : '(no memories saved yet)'
      }
      return [
        `memories ${offset + 1}-${offset + page.length} of ${items.length}`,
        ...page.map((m) => `- ${m.filename} [${m.type}] ${m.name}${m.description ? ` — ${m.description}` : ''}`)
      ].join('\n')
    }
  }
}

export function createMemoriesReadTool(getMemoryManager: () => MemoryManager): AgentTool {
  return {
    name: 'memories_read',
    description: () =>
      '读取一条长期记忆的完整内容(含 MEMORY.md 索引与 memory_summary.md)。' +
      'startLine 从 1 起;超出 token 预算时截断并提示续读行号。',
    searchHint: 'read memory file detail 记忆详情',
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    parameters: z.object({
      filename: z.string().describe('记忆文件名,如 feedback_testing.md、MEMORY.md'),
      startLine: z.number().int().min(1).optional().describe('起始行(1 起,默认 1)'),
      maxTokens: z.number().int().min(100).max(MAX_READ_TOKENS).optional().describe(`返回 token 上限(默认 ${MAX_READ_TOKENS})`)
    }),
    execute: async ({ filename, startLine = 1, maxTokens = MAX_READ_TOKENS }: { filename: string; startLine?: number; maxTokens?: number }) => {
      const manager = getMemoryManager()
      if (manager.isDisabled()) return '(memory system disabled)'
      if (typeof filename !== 'string' || !filename || filename.includes('..') || path.isAbsolute(filename)) {
        throw new Error(`Invalid memory filename: ${filename}`)
      }
      const memoryDir = manager.getMemoryDir()
      const filePath = path.join(memoryDir, filename)
      if (!validateMemoryPath(filePath, memoryDir)) {
        throw new Error(`Invalid memory filename: ${filename}`)
      }
      await assertMemoryBoundary(filePath, memoryDir)

      let raw: string
      try {
        raw = fs.readFileSync(filePath, 'utf8')
      } catch {
        throw new Error(`Memory file not found: ${filename} (use memories_list to enumerate)`)
      }

      const lines = raw.split('\n')
      const from = Math.min(startLine, lines.length)
      const taken: string[] = []
      let used = 0
      let cut = false
      for (let i = from - 1; i < lines.length; i++) {
        const cost = estimateTokens(lines[i]) + 1
        if (used + cost > maxTokens) { cut = true; break }
        taken.push(lines[i])
        used += cost
      }
      const header = `${filename} lines ${from}-${from + taken.length - 1} of ${lines.length}`
      if (cut) {
        return `${header}\n${taken.join('\n')}\n(truncated at token budget; continue with startLine=${from + taken.length})`
      }
      return `${header}\n${taken.join('\n')}`
    }
  }
}

interface SearchArgs {
  query: string
  mode?: 'any' | 'all_same_line' | 'all_within_lines'
  withinLines?: number
  maxResults?: number
}

function collectMemoryMarkdownFiles(memoryDir: string): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (entry.isFile() && entry.name.endsWith('.md')) {
        try { if (fs.statSync(full).size <= SEARCH_FILE_MAX_BYTES) files.push(full) } catch {}
      }
    }
  }
  walk(memoryDir)
  return files.sort()
}

export function createMemoriesSearchTool(getMemoryManager: () => MemoryManager): AgentTool {
  return {
    name: 'memories_search',
    description: () =>
      '在长期记忆(MEMORY.md 索引、memory_summary.md 与全部记忆文件)中搜索关键词。' +
      'mode: any=任一词命中 / all_same_line=同行全命中 / all_within_lines=相邻 withinLines 行内全命中。',
    searchHint: 'search memories grep long-term 检索记忆',
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    parameters: z.object({
      query: z.string().min(1).describe('关键词(空格分隔多个)'),
      mode: z.enum(['any', 'all_same_line', 'all_within_lines']).optional().describe('匹配模式(默认 any)'),
      withinLines: z.number().int().min(1).max(20).optional().describe('all_within_lines 模式的窗口行数(默认 3)'),
      maxResults: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional().describe(`结果上限(默认 ${DEFAULT_SEARCH_RESULTS},最大 ${MAX_SEARCH_RESULTS})`)
    }),
    execute: async ({ query, mode = 'any', withinLines = 3, maxResults = DEFAULT_SEARCH_RESULTS }: SearchArgs) => {
      const manager = getMemoryManager()
      if (manager.isDisabled()) return '(memory system disabled)'
      const terms = String(query).split(/\s+/).filter(Boolean).map((t) => t.toLowerCase())
      if (terms.length === 0) throw new Error('Empty search query')
      const memoryDir = manager.getMemoryDir()

      const results: string[] = []
      let truncated = false
      const lineMatches = (line: string): boolean => {
        const lower = line.toLowerCase()
        return mode === 'any' ? terms.some((t) => lower.includes(t)) : terms.every((t) => lower.includes(t))
      }

      for (const file of collectMemoryMarkdownFiles(memoryDir)) {
        let lines: string[]
        try { lines = fs.readFileSync(file, 'utf8').split('\n') } catch { continue }
        const rel = path.relative(memoryDir, file).replace(/\\/g, '/')
        if (mode === 'all_within_lines') {
          for (let i = 0; i + terms.length - 1 < lines.length && i < lines.length; i++) {
            const window = lines.slice(i, i + withinLines).join(' ').toLowerCase()
            if (terms.every((t) => window.includes(t))) {
              if (results.length >= maxResults) { truncated = true; break }
              const snippet = lines.slice(i, i + withinLines).join(' ⏎ ').slice(0, 240)
              results.push(`${rel}:${i + 1}: ${snippet}`)
              i += withinLines - 1
            }
          }
        } else {
          for (let i = 0; i < lines.length; i++) {
            if (lineMatches(lines[i])) {
              if (results.length >= maxResults) { truncated = true; break }
              results.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 240)}`)
            }
          }
        }
        if (truncated) break
      }

      if (results.length === 0) return `(no memory matches for: ${terms.join(' ')})`
      return truncated
        ? `${results.join('\n')}\n(result cap ${maxResults} reached; narrow the query or raise maxResults)`
        : results.join('\n')
    }
  }
}
