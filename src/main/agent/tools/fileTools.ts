import fs from 'fs/promises'
import { createReadStream, realpathSync } from 'fs'
import path from 'path'
import { z } from 'zod'
import { AgentTool } from './ToolRegistry'
import { replaceDurably } from '../../session/durableFile'
import {
  recordFileRead,
  assertReadBeforeWrite,
  findSimilarFile,
  hashFileContent,
  isUnchangedRead,
  recordReadView,
} from './fileState'

/** ZCode handlers/read.ts:55-56 同文案：同视图未变时省 token 短路 */
export const WASTED_READ_STUB =
  'Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.'

/** ZCode write.ts:42-43 / edit.ts:65 同文案（\u2014 em-dash） */
export const FRESHNESS_SUFFIX = ' (file state is current in your context — no need to Read it back)'

/** Read token 上限与部分视图预算（ZCode contracts read.ts:15-17 + read-text.ts:18） */
const READ_MAX_OUTPUT_TOKENS = 25_000
const READ_TOKEN_BUDGET_PARTIAL_TARGET = Math.floor(READ_MAX_OUTPUT_TOKENS * 0.85) // 21250
const READ_PARTIAL_CONTINUE_LIMIT = 2_000

/**
 * token 估算（ZCode estimateTokens：CJK 字符 ×2 + 其余 ×1，除以 3 向上取整）。
 * 旧实现 length/4 对纯中文低估约 2.7×，中文重内容会越过 25K 预算才被拦。
 */
export function estimateReadTokens(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length
  const rest = text.length - cjk
  return Math.ceil((cjk * 2 + rest) / 3)
}

/** 部分视图二分：预算内最大前缀行数（ZCode findLargestPrefixWithinTokenBudget） */
function largestPrefixWithinTokenBudget(lines: string[], budget: number): number {
  let lo = 0
  let hi = lines.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateReadTokens(lines.slice(0, mid).join('\n')) <= budget) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** 单行超预算时的字符前缀二分（ZCode pla 回退） */
function largestCharPrefixWithinTokenBudget(text: string, budget: number): number {
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateReadTokens(text.slice(0, mid)) <= budget) lo = mid
    else hi = mid - 1
  }
  return lo
}

// ============ Edit 匹配阶梯（对齐 ZCode edit-matchers.ts：exact + 七级容差） ============

interface EditCandidate {
  /** 实际要替换的内容片段（宽匹配时为内容里的原始跨行片段） */
  value: string
  index: number
}

function findAllOccurrences(haystack: string, needle: string): EditCandidate[] {
  if (needle.length === 0) return []
  const out: EditCandidate[] = []
  let at = 0
  while (at <= haystack.length) {
    const idx = haystack.indexOf(needle, at)
    if (idx === -1) break
    out.push({ value: needle, index: idx })
    at = idx + Math.max(needle.length, 1)
  }
  return out
}

function normalizeQuotesForMatch(str: string): string {
  return str.replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
}

/** 行号前缀剥离：每行都须为 `N: ` 或 `N\t` 前缀，否则该策略不适用（模型回引 Read 行号） */
function stripLineNumberPrefixes(search: string): string | null {
  const stripped: string[] = []
  for (const line of search.split('\n')) {
    const colon = line.match(/^\d+: (.*)$/)
    if (colon) {
      stripped.push(colon[1] ?? '')
      continue
    }
    const tab = line.match(/^\d+\t(.*)$/)
    if (tab) {
      stripped.push(tab[1] ?? '')
      continue
    }
    return null
  }
  return stripped.join('\n')
}

/** 反转义 \n \t \r \" \' \` \\ \$（模型把真实字符写成字面转义序列时） */
function unescapeSequences(str: string): string {
  return str.replace(/\\([ntr"'`\\$])/g, (_m, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n'
      case 't':
        return '\t'
      case 'r':
        return '\r'
      default:
        return ch
    }
  })
}

/** 反转义 \uXXXX（保留字面双反斜杠不动） */
function unescapeUnicodeSequences(str: string): string {
  return str.replace(/(\\\\)|\\u([0-9a-fA-F]{4})/g, (_m, bs: string, hex: string) =>
    bs !== undefined ? bs : String.fromCharCode(parseInt(hex, 16))
  )
}

function dropTrailingEmptyLine(lines: string[]): string[] {
  return lines.length > 0 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines
}

function charOffsetOfLine(lines: string[], lineIndex: number): number {
  let n = 0
  for (let i = 0; i < lineIndex; i++) n += lines[i].length + 1
  return n
}

/** 去公共缩进签名（indentation_flexible 用：最小非空行缩进剥离后整体比对） */
function dedentSignature(lines: string[]): string {
  const nonBlank = lines.filter((l) => l.trim().length > 0)
  if (nonBlank.length === 0) return lines.join('\n')
  const minIndent = Math.min(...nonBlank.map((l) => l.match(/^[\t ]*/)?.[0].length ?? 0))
  return lines.map((l) => (l.trim().length === 0 ? l : l.slice(minIndent))).join('\n')
}

function levenshteinDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_v, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = cur
  }
  return prev[b.length]
}

function lineSimilarity(a: string, b: string): number {
  if (a === b) return 1
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1
  return 1 - levenshteinDistance(a, b) / maxLen
}

/** 首尾行之外的内部行平均相似度（block_anchor 判定；≤2 行视为 1） */
function interiorSimilarity(candidate: string[], search: string[]): number {
  if (candidate.length <= 2) return 1
  let sum = 0
  let n = 0
  for (let i = 1; i < candidate.length - 1; i++) {
    sum += lineSimilarity(candidate[i].trim(), search[i].trim())
    n++
  }
  return n === 0 ? 1 : sum / n
}

/** 阶梯顺序与 replace_all 跳过集（ZCode：宽匹配在 replace_all 下跳过） */
const EDIT_MATCHER_ORDER = [
  'quote_normalized',
  'line_number_prefix_stripped',
  'escape_normalized',
  'unicode_escape_normalized',
  'line_trimmed',
  'indentation_flexible',
  'block_anchor',
] as const
type EditMatcherName = (typeof EDIT_MATCHER_ORDER)[number]
const WIDE_MATCHERS_SKIPPED_FOR_REPLACE_ALL = new Set<EditMatcherName>([
  'line_trimmed',
  'indentation_flexible',
  'block_anchor',
])
const BLOCK_ANCHOR_SIMILARITY_THRESHOLD = 0.8

export function findEditCandidates(
  content: string,
  search: string,
  replaceAll: boolean
): { strategy: 'exact' | EditMatcherName; matches: EditCandidate[] } | null {
  const exact = findAllOccurrences(content, search)
  if (exact.length > 0) return { strategy: 'exact', matches: exact }

  for (const strategy of EDIT_MATCHER_ORDER) {
    if (replaceAll && WIDE_MATCHERS_SKIPPED_FOR_REPLACE_ALL.has(strategy)) continue
    let matches: EditCandidate[] = []

    if (strategy === 'quote_normalized') {
      const normContent = normalizeQuotesForMatch(content)
      const normSearch = normalizeQuotesForMatch(search)
      let at = 0
      while (at <= normContent.length) {
        const idx = normContent.indexOf(normSearch, at)
        if (idx === -1) break
        matches.push({ value: content.slice(idx, idx + search.length), index: idx })
        at = idx + Math.max(normSearch.length, 1)
      }
    } else if (strategy === 'line_number_prefix_stripped') {
      const stripped = stripLineNumberPrefixes(search)
      if (stripped !== null && stripped !== search) {
        matches = findAllOccurrences(content, stripped)
      }
    } else if (strategy === 'escape_normalized') {
      const unescaped = unescapeSequences(search)
      if (unescaped !== search) matches = findAllOccurrences(content, unescaped)
    } else if (strategy === 'unicode_escape_normalized') {
      const unescaped = unescapeUnicodeSequences(search)
      if (unescaped !== search) matches = findAllOccurrences(content, unescaped)
    } else {
      // 行窗口宽匹配：line_trimmed / indentation_flexible / block_anchor
      const contentLines = content.split('\n')
      const searchLines = dropTrailingEmptyLine(search.split('\n'))
      const out: EditCandidate[] = []
      if (searchLines.length > 0) {
        for (let start = 0; start + searchLines.length <= contentLines.length; start++) {
          const window = contentLines.slice(start, start + searchLines.length)
          let hit = false
          if (strategy === 'line_trimmed') {
            hit = window.every((l, i) => l.trim() === searchLines[i].trim())
          } else if (strategy === 'indentation_flexible') {
            hit = searchLines.length >= 2 && dedentSignature(window) === dedentSignature(searchLines)
          } else {
            hit =
              searchLines.length >= 3 &&
              window[0].trim() === searchLines[0].trim() &&
              window[window.length - 1].trim() === searchLines[searchLines.length - 1].trim() &&
              interiorSimilarity(window, searchLines) >= BLOCK_ANCHOR_SIMILARITY_THRESHOLD
          }
          if (hit) {
            out.push({ value: window.join('\n'), index: charOffsetOfLine(contentLines, start) })
          }
        }
      }
      matches = out
    }

    if (matches.length > 0) return { strategy, matches }
  }
  return null
}

function resolvePath(filePath: string, workspaceRoot: string): string {
  if (path.isAbsolute(filePath)) {
    return path.normalize(filePath)
  }
  return path.normalize(path.join(workspaceRoot, filePath))
}

function resolveRealPathBestEffortSync(targetPath: string): string {
  let current = path.resolve(targetPath)
  const suffix: string[] = []
  for (let i = 0; i < 128; i++) {
    try {
      const real = realpathSync.native ? realpathSync.native(current) : realpathSync(current)
      return suffix.length ? path.join(real, ...suffix.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(targetPath)
      suffix.push(path.basename(current))
      current = parent
    }
  }
  return path.resolve(targetPath)
}

function isPathWithinBoundWorkspace(targetPath: string, workspaceRoot: string): boolean {
  if (!targetPath || !workspaceRoot) return false
  if (targetPath.includes('\0') || workspaceRoot.includes('\0')) return false
  const realRoot = resolveRealPathBestEffortSync(workspaceRoot)
  const realTarget = resolveRealPathBestEffortSync(targetPath)
  const normalize = (value: string): string => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const rel = path.relative(normalize(realRoot), normalize(realTarget))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function isCatsBoundToolContext(context?: {
  catId?: string
  sessionId?: string
} | null): boolean {
  if (!context) return false
  return Boolean(context.catId) || /^cats:/.test(String(context.sessionId || ''))
}

/** CATS-005 defense-in-depth: reject a resolved path escaping the Cats workspace. */
export function assertPathWithinCatsWorkspace(
  resolvedPath: string,
  workspaceRoot: string,
  context?: { catId?: string; sessionId?: string } | null
): void {
  if (!workspaceRoot || !isCatsBoundToolContext(context)) return
  if (!isPathWithinBoundWorkspace(resolvedPath, workspaceRoot)) {
    throw new Error('Path is outside the bound workspace')
  }
}

export function resolvePathWithCatsBoundary(
  filePath: string,
  workspaceRoot: string,
  context?: { catId?: string; sessionId?: string } | null
): string {
  const resolved = resolvePath(filePath, workspaceRoot)
  assertPathWithinCatsWorkspace(resolved, workspaceRoot, context)
  return resolved
}

/** 旧参数名 → cc 参数名归一（R7 参数名对齐的兼容层） */
function normalizeLegacyFields(args: Record<string, any>): Record<string, any> {
  const out = { ...args }
  if (out.filePath !== undefined && out.file_path === undefined) out.file_path = out.filePath
  if (out.targetContent !== undefined && out.old_string === undefined) out.old_string = out.targetContent
  if (out.replacementContent !== undefined && out.new_string === undefined) out.new_string = out.replacementContent
  if (out.allowMultiple !== undefined && out.replace_all === undefined) out.replace_all = out.allowMultiple
  if (out.startLine !== undefined && out.offset === undefined) out.offset = out.startLine
  if (out.endLine !== undefined) {
    // 旧 endLine（结束行号）→ limit（数量）：仅在未显式给 limit 时映射
    if (out.limit === undefined) {
      const start = Number(out.offset) || 1
      const end = Number(out.endLine)
      if (Number.isFinite(end) && end >= start) out.limit = end - start + 1
    }
  }
  return out
}

/** 二进制扩展名拦截（图片走 view_image；其他二进制走 Bash） */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.zip', '.gz', '.tar', '.7z',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.woff', '.woff2', '.ttf', '.otf',
  '.mp3', '.mp4', '.avi', '.mov', '.sqlite', '.db', '.class', '.jar', '.wasm',
])

/** 分段读流式扫描护栏：单行超长文件防内存失控（窗口定位前最多扫描 100MB） */
const READ_WINDOW_MAX_SCAN_BYTES = 100 * 1024 * 1024

/**
 * P0-1 修复：offset+limit 分段读的流式窗口读取——不做整文件 256KB 上限
 * （对齐 ZCode read-text.ts:31-60：maxBytes 仅在未提供 limit 时生效），
 * 只物化 [offset, offset+limit) 行，窗口取满即提前终止流。
 */
function readFileLineWindow(
  fullPath: string,
  offset: number,
  limit: number
): Promise<{ window: string[]; totalLines: number; hitEnd: boolean }> {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(fullPath, { encoding: 'utf-8' })
    const windowLines: string[] = []
    let totalLines = 0
    let pending = ''
    let scanned = 0
    let settled = false
    stream.on('data', (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      scanned += Buffer.byteLength(text, 'utf-8')
      if (scanned > READ_WINDOW_MAX_SCAN_BYTES) {
        settled = true
        stream.destroy()
        reject(
          new Error(
            `File scan exceeds maximum allowed size (${READ_WINDOW_MAX_SCAN_BYTES} bytes) while locating lines ${offset}-${offset + limit - 1}. Use Grep to locate content or a tighter offset.`
          )
        )
        return
      }
      pending += text
      // cursor 前进而非逐行重切（短行密文件下避免 O(chunk²) 拷贝），块尾一次性紧凑
      let cursor = 0
      let idx: number
      while ((idx = pending.indexOf('\n', cursor)) !== -1) {
        totalLines++
        const lineText = pending.slice(cursor, idx).replace(/\r$/, '')
        if (totalLines >= offset && totalLines < offset + limit) windowLines.push(lineText)
        cursor = idx + 1
      }
      pending = pending.slice(cursor)
      if (!settled && windowLines.length >= limit) {
        settled = true
        stream.destroy()
        resolve({ window: windowLines, totalLines, hitEnd: false })
      }
    })
    stream.on('end', () => {
      if (settled) return
      if (pending !== '') {
        totalLines++
        if (totalLines >= offset && totalLines < offset + limit) windowLines.push(pending)
      }
      resolve({ window: windowLines, totalLines, hitEnd: true })
    })
    stream.on('error', (err) => {
      if (!settled) reject(err)
    })
  })
}

// 1. Read Tool（1:1 cc FileReadTool 语义：cat -n 行格式 / offset+limit 数量窗口 /
//    256KB+25K token 双上限 / 二进制拦截 / Did-you-mean 自诊 / read-first 记录）
export const viewFileTool: AgentTool = {
  name: 'Read', // 1:1 cc 命名（R5）；旧名 view_file/read_file/cat 保留为别名
  aliases: ['view_file', 'read_file', 'cat'],
  description:
    'Reads a file from the local filesystem. Returns content in cat -n format (line number + tab + line). Reads the full file by default, capped at 256KB / 25000 tokens; use offset (start line) and limit (number of lines) for large files.',
  searchHint: 'view file content with line numbers',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  alwaysLoad: true,
  // 1:1 with Claude Code: Infinity prevents circular Read -> Persist -> Read loops
  maxResultSizeChars: Infinity,
  getActivityDescription: (args) => args?.file_path ? `Reading ${args.file_path}` : 'Reading file',
  getToolUseSummary: (args) => args?.file_path ? `Read ${args.file_path}` : null,
  parameters: z.object({
    file_path: z.string().describe('Relative or absolute path to the file to read'),
    offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Start line number (1-indexed). Omit to read from the beginning'),
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Number of lines to read. Omit to read to the end of the file (subject to size caps)'),
  }),
  execute: async (rawArgs, context) => {
    const args = normalizeLegacyFields(rawArgs)
    const filePath = String(args.file_path)
    const offset = args.offset ? Math.max(1, Number(args.offset)) : 1
    const limit = args.limit ? Number(args.limit) : undefined
    const fullPath = resolvePathWithCatsBoundary(filePath, context.workspaceRoot, context)
    try {
      const stats = await fs.stat(fullPath)
      if (stats.isDirectory()) {
        throw new Error(`Path "${filePath}" is a directory, not a file. Use the LS tool instead.`)
      }

      const ext = path.extname(fullPath).toLowerCase()
      if (BINARY_EXTENSIONS.has(ext)) {
        const specializedTool = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.avif', '.svg']).has(ext)
          ? 'Use the view_image tool to inspect this image.'
          : 'Use Bash with an appropriate tool to inspect it.'
        throw new Error(`Binary file "${filePath}" cannot be displayed as text (extension ${ext}). ${specializedTool}`)
      }

      // file_unchanged 去重（ZCode read.ts:186-198）：同 (path, offset, limit) 视图
      // 且 mtime（取整毫秒）与 size 均未变 → 短路省 token
      if (isUnchangedRead(fullPath, offset, limit, stats.mtimeMs, stats.size)) {
        return WASTED_READ_STUB
      }

      // P0-1：分段读（offset+limit）走流式窗口——不做整文件 256KB 上限
      // （对齐 ZCode read-text.ts:31-60：字节上限仅在未提供 limit 时生效）
      if (limit !== undefined) {
        const win = await readFileLineWindow(fullPath, offset, limit)
        // 范围读同样计入 read-first（无内容哈希，陈旧判定走 mtime/size 启发式）
        recordFileRead(fullPath, stats.mtimeMs, { size: stats.size })
        recordReadView(fullPath, offset, limit, stats.mtimeMs, stats.size)
        if (win.hitEnd && win.totalLines === 0) {
          // A-2：空文件 + limit 与整读路径同一提示
          return `<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>`
        }
        if (win.hitEnd && offset > win.totalLines) {
          return `File: ${filePath} (${win.totalLines} lines)\n<system-reminder>The file is shorter than the provided offset (${offset}). It has ${win.totalLines} lines — read from line 1.</system-reminder>`
        }
        const body = win.window.map((line, idx) => `${offset + idx}\t${line}`).join('\n')
        const windowTokens = estimateReadTokens(win.window.join('\n'))
        if (windowTokens > READ_MAX_OUTPUT_TOKENS) {
          throw new Error(
            `File content (${windowTokens} tokens) exceeds maximum allowed tokens (${READ_MAX_OUTPUT_TOKENS}). Use offset and limit parameters to read specific portions of the file.`
          )
        }
        return body
      }

      const rawBuf = await fs.readFile(fullPath)
      if (rawBuf.length > 256 * 1024) {
        throw new Error(
          `File content (${rawBuf.length} bytes) exceeds maximum allowed size (262144 bytes). Use offset and limit parameters to read specific portions of the file.`
        )
      }
      const raw = rawBuf.toString('utf-8')
      const lines = raw.split(/\r?\n/)
      // A-1 口径统一：结尾换行不产生幻影空行（与窗口读一致；空文件仍按 1 行进入空文件提示）
      if (lines.length > 1 && raw.endsWith('\n')) lines.pop()
      const totalLines = lines.length

      if (offset > totalLines) {
        // 超界读同样计入 read-first（ZCode：空读/超界读计入）
        recordFileRead(fullPath, stats.mtimeMs, {
          size: stats.size,
          contentHash: hashFileContent(rawBuf),
        })
        recordReadView(fullPath, offset, limit, stats.mtimeMs, stats.size)
        return `File: ${filePath} (${totalLines} lines)\n<system-reminder>The file is shorter than the provided offset (${offset}). It has ${totalLines} lines — read from line 1.</system-reminder>`
      }

      const end = limit ? Math.min(totalLines + 1, offset + limit - 1) : totalLines
      const selected = lines.slice(offset - 1, end)

      // cat -n 紧凑格式（1:1 cc）：行号 + TAB + 原始行（保留缩进）
      const body = selected.map((line, idx) => `${offset + idx}\t${line}`).join('\n')

      // token 上限（CJK 加权估算；对齐 ZCode read-text.ts cla/ula：
      // 仅整文件初读（offset≤1 且无 limit）允许降级为部分视图，其余超限抛错）
      const estimatedTokens = estimateReadTokens(selected.join('\n'))
      if (estimatedTokens > READ_MAX_OUTPUT_TOKENS) {
        if (offset <= 1) {
          const partialLines = largestPrefixWithinTokenBudget(
            lines,
            READ_TOKEN_BUDGET_PARTIAL_TARGET
          )
          if (partialLines > 0) {
            // 部分视图不满足 read-before-write（partialView 记录，无哈希）
            recordFileRead(fullPath, stats.mtimeMs, {
              size: stats.size,
              partialView: true,
            })
            const partialBody = lines
              .slice(0, partialLines)
              .map((line, idx) => `${idx + 1}\t${line}`)
              .join('\n')
            const notice = [
              `The file is too large to display in full (${estimatedTokens} estimated tokens, limit ${READ_MAX_OUTPUT_TOKENS}).`,
              `Showing a partial view of lines 1-${partialLines} of ${totalLines}.`,
              `Use Read with offset ${partialLines + 1} and limit ${READ_PARTIAL_CONTINUE_LIMIT} to continue, or use a search tool to find a specific section.`,
            ].join(' ')
            return `${partialBody}\n<system-reminder>${notice}</system-reminder>`
          }
          // B-1：首行独超预算 → 单行字符前缀部分视图（ZCode pla 回退路径）
          const partialChars = largestCharPrefixWithinTokenBudget(
            raw,
            READ_TOKEN_BUDGET_PARTIAL_TARGET
          )
          if (partialChars > 0) {
            recordFileRead(fullPath, stats.mtimeMs, {
              size: stats.size,
              partialView: true,
            })
            const singleLineNotice = [
              `The file is too large to display in full (${estimatedTokens} estimated tokens, limit ${READ_MAX_OUTPUT_TOKENS}).`,
              'Showing a partial view of the first line because the first line alone exceeds the token budget.',
              'Use Read with a smaller range or use a search tool to find a specific section.',
            ].join(' ')
            return `1\t${raw.slice(0, partialChars)}\n<system-reminder>${singleLineNotice}</system-reminder>`
          }
        }
        throw new Error(
          `File content (${estimatedTokens} tokens) exceeds maximum allowed tokens (${READ_MAX_OUTPUT_TOKENS}). Use offset and limit parameters to read specific portions of the file.`
        )
      }

      // 记录 read-first 状态（mtime+size+整读原始字节哈希）
      recordFileRead(fullPath, stats.mtimeMs, {
        size: stats.size,
        contentHash: hashFileContent(rawBuf),
      })
      recordReadView(fullPath, offset, limit, stats.mtimeMs, stats.size)

      // 空文件 reminder（1:1 cc）
      if (raw.trim() === '') {
        return `<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>`
      }

      let result = `${body}`
      if (end < totalLines && !limit) {
        result += `\n\n[${totalLines - end} more lines in file. Use offset=${end + 1} to read more]`
      }
      return result
    } catch (err: any) {
      if (String(err?.message).includes('ENOENT')) {
        const similar = await findSimilarFile(fullPath)
        const hint = similar ? ` Did you mean ${similar}?` : ''
        throw new Error(`File does not exist.${hint} Note: your current working directory is ${context.workspaceRoot}.`)
      }
      if (String(err?.message).includes('exceeds maximum')) throw err
      throw new Error(`Failed to read file "${filePath}": ${err.message}`)
    }
  }
}

// 2. Write Tool（1:1 cc FileWriteTool：read-before-write + 陈旧检测）
export const writeToFileTool: AgentTool = {
  name: 'Write', // 1:1 cc 命名（R5）
  aliases: ['write_to_file', 'write_file', 'create_file'],
  description: 'Create a new file or completely overwrite an existing file. If the file already exists you MUST Read it first — blind overwrites are rejected.',
  searchHint: 'create new file or overwrite entire file content',
  isDestructive: () => true,
  maxResultSizeChars: 50_000,
  alwaysLoad: true,
  getActivityDescription: (args) => args?.file_path ? `Writing ${args.file_path}` : 'Writing file',
  getToolUseSummary: (args) => args?.file_path ? `Write ${args.file_path}` : null,
  parameters: z.object({
    file_path: z.string().describe('Relative or absolute path to the file to create'),
    content: z.string().describe('Code/text content to write to the file'),
    overwrite: z
      .boolean()
      .optional()
      .describe('Legacy parameter (default true). Overwrite protection is now enforced via read-before-write'),
  }),
  // Fallback-path defense (no permissionEngine contexts): sensitive credentials
  // ask before overwrite. With an engine present the built-in sensitive-write
  // rule in PermissionEngine handles this identically.
  requiresApproval: ({ file_path, filePath }: any) => {
    const lower = String(file_path || filePath || '').toLowerCase()
    return lower.includes('.env') || lower.includes('credentials')
  },
  execute: async (rawArgs, context) => {
    const args = normalizeLegacyFields(rawArgs)
    const filePath = String(args.file_path)
    const content = String(args.content)
    const overwrite = args.overwrite === undefined ? true : Boolean(args.overwrite)
    const fullPath = resolvePath(filePath, context.workspaceRoot)
    try {
      const exists = await fs
        .access(fullPath)
        .then(() => true)
        .catch(() => false)

      if (exists && !overwrite) {
        throw new Error(`File "${filePath}" already exists and overwrite is set to false.`)
      }

      // R7 read-before-write（1:1 cc readFileState）：存在即必须先 Read，
      // 且内容/mtime/size 未漂移——防盲写覆盖用户/linter 的修改
      if (exists) {
        const currentStat = await fs.stat(fullPath)
        await assertReadBeforeWrite(fullPath, exists, {
          mtimeMs: currentStat.mtimeMs,
          size: currentStat.size,
        })
      }

      // Track file edit before mutation for rollback/undo (1:1 with Claude Code fileHistory)
      if (context.fileHistoryTracker) {
        await context.fileHistoryTracker.trackEdit(fullPath, context.workspaceRoot)
      }

      await fs.mkdir(path.dirname(fullPath), { recursive: true })
      // cc-haha alignment (FileWriteTool.ts:305 → writeFileSyncAndFlush_DEPRECATED,
      // file.ts:362-477): same-dir temp + fsync + rename — a crash mid-write can
      // never leave a truncated file behind. Deliberate divergence: on rename
      // failure we retry EPERM/EACCES/EBUSY instead of upstream's non-atomic
      // fallback (this repo's contract never degrades to in-place overwrite).
      await replaceDurably(fullPath, content)
      const postStat = await fs.stat(fullPath)
      recordFileRead(fullPath, postStat.mtimeMs, {
        size: postStat.size,
        contentHash: hashFileContent(content),
      })
      // 写后视图即当前内容：紧随的重读按未变短路（ZCode freshness 语义）
      recordReadView(fullPath, 1, undefined, postStat.mtimeMs, postStat.size)
      return `Successfully wrote ${Buffer.byteLength(content, 'utf-8')} bytes to "${filePath}".${FRESHNESS_SUFFIX}`
    } catch (err: any) {
      if (String(err?.message).includes('has not been read yet') || String(err?.message).includes('modified since read')) throw err
      throw new Error(`Failed to write file "${filePath}": ${err.message}`)
    }
  }
}

// 3. Edit Tool（1:1 cc FileEditTool：old_string/new_string/replace_all +
//    read-before-write + 陈旧检测 + old==new/唯一性/回显自诊文案）
export const replaceFileContentTool: AgentTool = {
  name: 'Edit', // 1:1 cc 命名（R5）
  aliases: ['replace_file_content', 'edit', 'edit_file', 'str_replace'],
  description:
    'Replace an exact block of text in an existing file. old_string must match the file content exactly (including whitespace) and be unique unless replace_all is true. The file must have been Read first.',
  searchHint: 'replace exact matching chunk of text in file',
  isDestructive: () => false,
  maxResultSizeChars: 50_000,
  alwaysLoad: true,
  getActivityDescription: (args) => args?.file_path ? `Editing ${args.file_path}` : 'Editing file',
  getToolUseSummary: (args) => args?.file_path ? `Edit ${args.file_path}` : null,
  parameters: z.object({
    file_path: z.string().describe('Relative or absolute path to the target file to modify'),
    old_string: z.string().describe('The exact text to be replaced (must be unique unless replace_all is true)'),
    new_string: z
      .string()
      .describe('The replacement text (must be different from old_string)'),
    replace_all: z
      .boolean()
      .optional()
      .describe('Replace all occurrences of old_string (default false)'),
  }),
  execute: async (rawArgs, context) => {
    const args = normalizeLegacyFields(rawArgs)
    const filePath = String(args.file_path)
    const oldString = String(args.old_string ?? '')
    const newString = String(args.new_string ?? '')
    const replaceAll = Boolean(args.replace_all)
    const fullPath = resolvePath(filePath, context.workspaceRoot)
    try {
      const exists = await fs
        .access(fullPath)
        .then(() => true)
        .catch(() => false)
      if (!exists) {
        throw new Error(`File does not exist. Note: your current working directory is ${context.workspaceRoot}.`)
      }

      // R7 read-before-write + 陈旧检测（1:1 cc readFileState error 6/7；
      // 整读哈希记录可精确判定内容漂移，范围读走 mtime/size 启发式）
      const currentStat = await fs.stat(fullPath)
      await assertReadBeforeWrite(fullPath, true, {
        mtimeMs: currentStat.mtimeMs,
        size: currentStat.size,
      })

      if (oldString === newString) {
        throw new Error('No changes to make: old_string and new_string are exactly the same.')
      }

      // Track file edit before mutation for rollback/undo (1:1 with Claude Code fileHistory)
      if (context.fileHistoryTracker) {
        await context.fileHistoryTracker.trackEdit(fullPath, context.workspaceRoot)
      }

      const content = await fs.readFile(fullPath, 'utf-8')
      const isCrlf = content.includes('\r\n')

      // Normalize line endings for reliable matching
      const normalizedContent = content.replace(/\r\n/g, '\n')
      const normalizedTarget = oldString.replace(/\r\n/g, '\n')
      let normalizedReplacement = newString.replace(/\r\n/g, '\n')

      // 匹配阶梯（1:1 ZCode edit-matchers.ts）：exact 优先，七级容差逐级降级；
      // 宽匹配（行修剪/缩度/块锚）在 replace_all 下跳过，避免歧义放大
      const ladder = findEditCandidates(normalizedContent, normalizedTarget, replaceAll)
      if (!ladder) {
        // 1:1 cc 文案：回显原串便于模型自查
        throw new Error(`String to replace not found in file.\nString: ${oldString}`)
      }

      const count = ladder.matches.length
      if (count > 1 && !replaceAll) {
        // 1:1 cc 文案：教模型用 replace_all
        throw new Error(
          `Found ${count} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${oldString}`
        )
      }

      const actualTarget = ladder.matches[0].value
      // escape_normalized 命中时替换文本同样反转义（ZCode 替换文本策略校正）
      if (ladder.strategy === 'escape_normalized') {
        normalizedReplacement = unescapeSequences(normalizedReplacement)
      }

      // 函数形式替换串（ZCode _xo 同款）：字符串替换串会解释 $&/$$/$`/$'，
      // Makefile/shell/模板串内容会因此被静默损坏
      let updated = replaceAll
        ? normalizedContent.replaceAll(actualTarget, () => normalizedReplacement)
        : normalizedContent.replace(actualTarget, () => normalizedReplacement)

      // Preserve CRLF if original file had Windows line endings
      if (isCrlf) {
        updated = updated.replace(/\n/g, '\r\n')
      }

      // 原子替换同 Write:temp + fsync + rename(cc-haha FileEditTool.ts:498 同源)
      await replaceDurably(fullPath, updated)
      const postStat = await fs.stat(fullPath)
      recordFileRead(fullPath, postStat.mtimeMs, {
        size: postStat.size,
        contentHash: hashFileContent(updated),
      })
      recordReadView(fullPath, 1, undefined, postStat.mtimeMs, postStat.size)
      return (replaceAll
        ? `The file ${filePath} has been updated successfully. All occurrences were successfully replaced.`
        : `The file ${filePath} has been updated successfully.`) + FRESHNESS_SUFFIX
    } catch (err: any) {
      if (
        String(err?.message).includes('has not been read yet') ||
        String(err?.message).includes('modified since read') ||
        String(err?.message).includes('No changes to make') ||
        String(err?.message).includes('String to replace not found') ||
        String(err?.message).includes('matches of the string') ||
        String(err?.message).includes('File does not exist')
      ) {
        throw err
      }
      throw new Error(`Failed to replace content in "${filePath}": ${err.message}`)
    }
  }
}

// 4. LS Tool
export const listDirectoryTool: AgentTool = {
  name: 'LS', // 1:1 cc 风格命名（R5）
  aliases: ['list_directory', 'list_dir', 'ls', 'dir'],
  description: 'List files and subdirectories in a directory with item count and file sizes.',
  searchHint: 'list files and subdirectories in folder with sizes',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 50_000,
  alwaysLoad: true,
  getActivityDescription: (args) => args?.dirPath ? `Listing ${args.dirPath}` : 'Listing directory',
  parameters: z.object({
    dirPath: z.string().default('.').describe('Relative or absolute path to the directory to inspect')
  }),
  execute: async ({ dirPath }, context) => {
    const fullPath = resolvePathWithCatsBoundary(dirPath, context.workspaceRoot, context)
    try {
      const entries = await fs.readdir(fullPath, { withFileTypes: true })
      const results: string[] = []

      for (const entry of entries) {
        const entryPath = path.join(fullPath, entry.name)
        if (entry.isDirectory()) {
          results.push(`[DIR]  ${entry.name}/`)
        } else {
          try {
            const stat = await fs.stat(entryPath)
            results.push(`[FILE] ${entry.name} (${stat.size} bytes)`)
          } catch {
            results.push(`[FILE] ${entry.name}`)
          }
        }
      }

      return `Directory: ${dirPath}\nTotal items: ${results.length}\n` + results.join('\n')
    } catch (err: any) {
      throw new Error(`Failed to list directory "${dirPath}": ${err.message}`)
    }
  }
}
