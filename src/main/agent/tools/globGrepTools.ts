import { z } from 'zod'
import { AgentTool } from './ToolRegistry'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  assertPathWithinCatsWorkspace,
  isCatsBoundToolContext,
  resolvePathWithCatsBoundary,
} from './fileTools'

/**
 * P0-3 修复：遍历排除面收敛为 VCS 目录 6 项（对齐 ZCode adapters/fs/index.ts:54，
 * node_modules/dist/out 等不再无条件跳过），去掉 maxDepth 静默截断，
 * 并加 30s 截止时间（对齐 ZCode rg 超时 adapters/fs/index.ts:53）。
 * 注：不解析 .gitignore（JS 实现的已声明近似——宁可多命中，由超时兜底）。
 */
const VCS_DIR_NAMES = new Set(['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'])
export const SEARCH_TIMEOUT_MS = 30_000

function searchDeadline(): number {
  return Date.now() + SEARCH_TIMEOUT_MS
}

function searchTimeoutError(): Error {
  return new Error(
    `Search timed out after ${SEARCH_TIMEOUT_MS}ms. The search was terminated before it completed.`
  )
}

function isSearchTimeout(err: unknown): boolean {
  return String((err as Error | undefined)?.message ?? '').includes('timed out')
}

/**
 * Robust cross-platform recursive directory walker compatible with all Node/Electron versions.
 * 符号链接不跟随（Dirent.isDirectory() 对 symlink 为 false）。
 */
export async function* walkDirectory(
  dir: string,
  deadline: number = searchDeadline()
): AsyncGenerator<string> {
  if (Date.now() > deadline) throw searchTimeoutError()
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (VCS_DIR_NAMES.has(entry.name)) continue

    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      yield* walkDirectory(fullPath, deadline)
    } else if (entry.isFile()) {
      yield fullPath
    }
  }
}

/**
 * Glob 语法转换（对齐 ZCode adapters/fs/index.ts:1733-1805 的语义面）：
 * 反斜杠归一为正斜杠；双星后跟斜杠 = 零或多层目录前缀；裸双星 = 跨目录任意串；
 * 单星 = 不跨目录的任意串；问号 = 单个非目录分隔字符；花括号逗号 = 交替；
 * 其余按字面转义。
 * 修复：旧实现双星先替换为点星后又被单星规则二次改写，多层路径静默漏配
 * （两层以上的匹配全部丢失）。
 */
/**
 * Grep type 过滤（对齐 ZCode fileTypeGlobPatterns + TYPE_EXTENSION_MAP）：
 * type 归一（小写、去前导点）→ 扩展名表（未知回退 `.<type>`）→ glob 模式
 * `*.ext` 与 `**\/*.ext`，与用户 glob 以 rg `--glob` 联合（union）语义合并。
 */
const TYPE_EXTENSION_MAP: Record<string, string[]> = {
  c: ['.c', '.h'],
  cpp: ['.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx'],
  csharp: ['.cs'],
  css: ['.css'],
  go: ['.go'],
  html: ['.html', '.htm'],
  java: ['.java'],
  js: ['.js', '.jsx', '.mjs', '.cjs'],
  json: ['.json', '.jsonc'],
  markdown: ['.md', '.markdown'],
  md: ['.md', '.markdown'],
  py: ['.py'],
  python: ['.py'],
  rs: ['.rs'],
  rust: ['.rs'],
  sh: ['.sh', '.bash', '.zsh'],
  ts: ['.ts', '.tsx', '.mts', '.cts'],
  tsx: ['.tsx'],
  txt: ['.txt'],
  yaml: ['.yaml', '.yml'],
}

function fileTypeGlobPatterns(type: string): string[] {
  const normalized = type.toLowerCase().replace(/^\./, '')
  if (!/^[a-z0-9_+-]+$/.test(normalized)) return []
  const exts = TYPE_EXTENSION_MAP[normalized] ?? [`.${normalized}`]
  return exts.flatMap((ext) => [`*${ext}`, `**/*${ext}`])
}

/** 用户 glob 支持空白/逗号分隔多模式；含 {..} 交替的整体保留（ZCode splitRipgrepGlobPatterns） */
function splitGlobPatterns(glob: string): string[] {
  const out: string[] = []
  for (const token of glob.split(/\s+/)) {
    if (token.includes('{') && token.includes('}')) {
      out.push(token)
      continue
    }
    out.push(...token.split(','))
  }
  return out.map((p) => p.trim()).filter(Boolean)
}

function buildGrepFilterRegexes(glob: string | undefined, type: unknown): RegExp[] {
  const patterns: string[] = []
  if (glob) patterns.push(...splitGlobPatterns(glob))
  if (typeof type === 'string' && type) patterns.push(...fileTypeGlobPatterns(type))
  return patterns.map(patternToRegex)
}

function patternToRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/')
  let re = ''
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i)
      if (close !== -1) {
        const parts = normalized
          .slice(i + 1, close)
          .split(',')
          .map((p) => p.replace(/[.+^${}()|[\]\\?*]/g, (m) => '\\' + m))
        re += `(?:${parts.join('|')})`
        i = close
      } else {
        re += '\\{'
      }
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += '\\' + ch
    } else {
      re += ch
    }
  }
  return new RegExp(`^${re}$`, 'i')
}

export const globTool: AgentTool = {
  name: 'Glob', // 1:1 cc 命名（R5）；旧名合并为别名
  aliases: ['GlobTool', 'glob', 'find_files', 'find_by_name'],
  description:
    'Search for files by name pattern or wildcard (e.g. "*.ts", "src/**/*.tsx"). Returns matching file paths sorted by modification time (newest first).',
  searchHint: 'fast file search by pattern wildcard glob',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 50_000,
  alwaysLoad: true,
  getActivityDescription: (args) => args?.pattern ? `Searching files "${args.pattern}"` : 'Searching files',
  getToolUseSummary: (args) => args?.pattern ? `Glob: ${args.pattern}` : null,
  parameters: z.object({
    pattern: z.string().describe('The glob pattern to match files against'),
    path: z
      .string()
      .optional()
      .describe('The directory to search in. Defaults to workspace root. DO NOT enter "undefined" or "null"'),
  }),
  execute: async ({ pattern, path: searchPath }, context) => {
    const rootPath = searchPath
      ? resolvePathWithCatsBoundary(searchPath, context.workspaceRoot, context)
      : context.workspaceRoot
    // CATS-005 defense-in-depth: an absolute glob pattern prefix must also
    // stay inside the bound Cats workspace when no explicit search path is given.
    if (
      !searchPath &&
      isCatsBoundToolContext(context) &&
      context.workspaceRoot &&
      typeof pattern === 'string'
    ) {
      const trimmed = pattern.trim()
      const absolutePattern =
        path.isAbsolute(trimmed) ||
        /^[A-Za-z]:[\\/]/.test(trimmed) ||
        trimmed.startsWith('\\\\')
      if (absolutePattern) {
        const wildcardIndex = trimmed.search(/[*?\[{]/)
        const prefix = wildcardIndex >= 0 ? trimmed.slice(0, wildcardIndex) : trimmed
        const prefixPath = prefix || path.parse(trimmed).root || trimmed
        assertPathWithinCatsWorkspace(path.resolve(prefixPath), context.workspaceRoot, context)
      }
    }
    try {
      const rootStat = await fs.stat(rootPath).catch(() => null)
      if (!rootStat) {
        throw new Error(`Search path does not exist: ${rootPath}`)
      }
      if (rootStat.isFile()) {
        throw new Error(`Glob search path must be a directory: ${rootPath}`)
      }
      const regex = patternToRegex(pattern)
      const matches: Array<{ relPath: string; mtimeMs: number }> = []

      for await (const fullPath of walkDirectory(rootPath, searchDeadline())) {
        const relPath = path.relative(rootPath, fullPath).replace(/\\/g, '/')
        if (regex.test(relPath) || regex.test(path.basename(fullPath))) {
          let mtimeMs = 0
          try {
            mtimeMs = (await fs.stat(fullPath)).mtimeMs
          } catch {
            // stat 失败按最旧处理
          }
          matches.push({ relPath, mtimeMs })
        }
      }

      // 1:1 cc --sort=modified：按修改时间降序（最新优先）
      matches.sort((a, b) => b.mtimeMs - a.mtimeMs)

      if (matches.length === 0) return 'No files found'

      const results = matches.slice(0, 100).map((m) => m.relPath)
      if (matches.length > 100) {
        results.push('(Results are truncated. Consider using a more specific path or pattern.)')
      }
      return results.join('\n')
    } catch (err: any) {
      if (String(err.message).includes('does not exist') || isSearchTimeout(err)) throw err
      throw new Error(`GlobTool failed: ${err.message}`)
    }
  }
}

export const grepTool: AgentTool = {
  name: 'Grep', // 1:1 cc 命名（R5）；旧名合并为别名
  aliases: ['GrepTool', 'grep', 'search_text', 'grep_search'],
  description:
    'Search file contents with regex. Defaults to listing files with matches (files_with_matches); use output_mode "content" for matching lines with optional context lines, or "count" for match counts per file.',
  searchHint: 'fast regex search across file contents',
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: 50_000,
  alwaysLoad: true,
  getActivityDescription: (args) => args?.pattern ? `Grep "${args.pattern}"` : 'Searching contents',
  getToolUseSummary: (args) => args?.pattern ? `Grep: ${args.pattern}` : null,
  parameters: z.object({
    pattern: z.string().describe('The regular expression pattern to search for'),
    path: z.string().optional().describe('Directory to search in. Defaults to workspace root.'),
    glob: z
      .string()
      .optional()
      .describe('Glob pattern to filter files (e.g. "*.ts"); legacy alias globPattern accepted'),
    type: z
      .string()
      .optional()
      .describe('File type filter (e.g. "ts", "py", "rust"); maps to common extensions (union with glob)'),
    output_mode: z
      .enum(['content', 'files_with_matches', 'count'])
      .optional()
      .describe('Output mode: files_with_matches (default) | content (matching lines) | count (matches per file)'),
    '-i': z.boolean().optional().describe('Case-insensitive search'),
    '-n': z.boolean().optional().describe('Show line numbers in content mode (default true)'),
    '-o': z
      .boolean()
      .optional()
      .describe('Show only the matched part(s) of the line, not the whole line (content mode)'),
    multiline: z
      .boolean()
      .optional()
      .describe('Match across line boundaries (rg -U --multiline-dotall semantics)'),
    '-B': z.number().int().nonnegative().optional().describe('Lines of context before each match'),
    '-A': z.number().int().nonnegative().optional().describe('Lines of context after each match'),
    '-C': z.number().int().nonnegative().optional().describe('Lines of context before and after each match'),
    head_limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Max entries to return (0 = unlimited; default 250)'),
    offset: z.number().int().nonnegative().optional().describe('Skip the first N entries before returning results'),
  }),
  execute: async (rawArgs, context) => {
    // 兼容旧参数名 globPattern
    const args: any = { ...rawArgs }
    if (args.globPattern !== undefined && args.glob === undefined) args.glob = args.globPattern
    const {
      pattern,
      path: searchPath,
      glob,
      output_mode = 'files_with_matches',
      '-i': flagI,
      '-n': flagN = true,
      '-o': flagO,
      multiline,
      '-B': before,
      '-A': after,
      '-C': ctxBoth,
      head_limit = 250,
      offset = 0,
    } = args
    const rootPath = searchPath
      ? resolvePathWithCatsBoundary(searchPath, context.workspaceRoot, context)
      : context.workspaceRoot
    const contextBefore = ctxBoth ?? before ?? 0
    const contextAfter = ctxBoth ?? after ?? 0
    // 上下文行：-o 可用（匹配条目逐条 + 上下文整行）；multiline 不展开上下文
    // （跨行匹配体自身占多行，与 -C 组合语义不明，rg -U 下同样罕见，声明近似）
    const useContext = contextBefore + contextAfter > 0 && !multiline
    let regex: RegExp
    try {
      regex = new RegExp(pattern, (flagI ? 'gi' : 'g') + (multiline ? 's' : ''))
    } catch (err: any) {
      throw new Error(`Invalid grep regular expression: ${pattern} (${err.message})`)
    }
    const filterRegexes = buildGrepFilterRegexes(glob, (rawArgs as Record<string, unknown>).type)

    try {
      const outFiles: Array<{ relPath: string; mtimeMs: number }> = []
      const contentChunks: string[] = []
      const countEntries: string[] = []
      let totalMatches = 0
      let truncated = false

      const processFile = async (fullPath: string, relPath: string): Promise<void> => {
        if (
          filterRegexes.length > 0 &&
          !filterRegexes.some((re) => re.test(relPath) || re.test(path.basename(fullPath)))
        ) {
          return
        }

        try {
          const content = await fs.readFile(fullPath, 'utf-8')
          if (content.indexOf('\0') !== -1) return // Skip binary files

          const lines = content.split(/\r?\n/)
          const fileMatches: Array<{ lineNo: number; text: string }> = []

          if (multiline) {
            // 跨行匹配（rg -U --multiline-dotall）：整文执行，行号按匹配起点计
            let m: RegExpExecArray | null
            regex.lastIndex = 0
            while ((m = regex.exec(content)) !== null) {
              const lineNo = content.slice(0, m.index).split('\n').length
              fileMatches.push({ lineNo, text: m[0] })
              totalMatches++
              if (m[0].length === 0) regex.lastIndex++
            }
          } else {
            for (let i = 0; i < lines.length; i++) {
              if (flagO) {
                // -o（rg --only-matching）：每行每个非空匹配单独成条（无 -o 时按行计一条）
                regex.lastIndex = 0
                let m: RegExpExecArray | null
                while ((m = regex.exec(lines[i])) !== null) {
                  if (m[0].length === 0) {
                    regex.lastIndex++ // 零宽推进防死循环；不产出条目（rg 只输出非空匹配段）
                    continue
                  }
                  fileMatches.push({ lineNo: i + 1, text: m[0] })
                  totalMatches++
                }
              } else {
                regex.lastIndex = 0
                if (regex.test(lines[i])) {
                  totalMatches++
                  fileMatches.push({ lineNo: i + 1, text: lines[i] })
                }
              }
            }
          }

          if (fileMatches.length === 0) return

          if (output_mode === 'files_with_matches') {
            let mtimeMs = 0
            try {
              mtimeMs = (await fs.stat(fullPath)).mtimeMs
            } catch {
              // 按 cc：files 模式 mtime 降序（文件名 tiebreak）
            }
            outFiles.push({ relPath, mtimeMs })
          } else if (output_mode === 'count') {
            // count 按匹配行数（rg -c / ZCode 非 content 模式仅 -c，-o 不影响计数）
            countEntries.push(`${relPath}:${new Set(fileMatches.map((f) => f.lineNo)).size}`)
          } else {
            // content 模式（1:1 cc）：保留原始缩进；行超 500 列截断；上下文行
            // 匹配条目逐条输出（-o 同行多匹配逐条）；上下文行按行号去重且不与匹配行重复
            const emittedContext = new Set<number>()
            const emittedMatchLines = new Set<number>()
            for (const fm of fileMatches) {
              const start = useContext ? Math.max(1, fm.lineNo - contextBefore) : fm.lineNo
              const end = useContext ? Math.min(lines.length, fm.lineNo + contextAfter) : fm.lineNo
              if (useContext && (start < fm.lineNo || end > fm.lineNo)) {
                contentChunks.push(`${relPath}-${fm.lineNo}-`)
              }
              for (let ln = start; ln <= end; ln++) {
                let text: string
                if (ln === fm.lineNo) {
                  emittedMatchLines.add(ln)
                  text = fm.text
                } else {
                  if (emittedMatchLines.has(ln) || emittedContext.has(ln)) continue
                  emittedContext.add(ln)
                  text = lines[ln - 1]
                }
                if (text.length > 500) text = text.slice(0, 500) + ' [truncated]'
                if (flagN) {
                  contentChunks.push(`${relPath}:${ln}:${text}`)
                } else {
                  contentChunks.push(text)
                }
              }
            }
          }
        } catch {
          // ignore unreadable files
        }
      }

      // P1-8 修复：path 指向单文件时直接搜该文件（原先 readdir 失败 → 假阴性 No matches）
      const rootStat = await fs.stat(rootPath).catch(() => null)
      if (!rootStat) {
        throw new Error(`Grep search path must be a file or directory: ${rootPath}`)
      }
      if (rootStat.isFile()) {
        await processFile(rootPath, path.basename(rootPath))
      } else {
        for await (const fullPath of walkDirectory(rootPath, searchDeadline())) {
          const relPath = path.relative(rootPath, fullPath).replace(/\\/g, '/')
          await processFile(fullPath, relPath)
        }
      }

      // 组装输出（head_limit/offset 分页语义 1:1 cc）
      if (output_mode === 'files_with_matches') {
        outFiles.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath))
        let entries = outFiles.map((f) => f.relPath)
        if (offset > 0) entries = entries.slice(offset)
        let sliced = entries.slice(0, head_limit > 0 ? head_limit : entries.length)
        if (entries.length > sliced.length) {
          sliced = [...sliced, '(Results are truncated. Consider using a more specific path or pattern.)']
        }
        if (sliced.length === 0) return 'No files found'
        return sliced.join('\n')
      }

      if (output_mode === 'count') {
        let entries = offset > 0 ? countEntries.slice(offset) : countEntries
        if (head_limit > 0) entries = entries.slice(0, head_limit)
        if (countEntries.length === 0) return 'No matches found'
        const total = countEntries.reduce((sum, e) => sum + Number(e.split(':').pop() ?? 0), 0)
        return `${entries.join('\n')}\n\nFound ${total} total occurrences across ${countEntries.length} files.`
      }

      // content
      let chunks = offset > 0 ? contentChunks.slice(offset) : contentChunks
      if (head_limit > 0 && chunks.length > head_limit) {
        chunks = chunks.slice(0, head_limit)
        truncated = true
      }
      if (contentChunks.length === 0) return 'No matches found'
      const prefix = `Found ${totalMatches} match${totalMatches === 1 ? '' : 'es'}:\n`
      return prefix + chunks.join('\n') + (truncated ? '\n... (truncated)' : '')
    } catch (err: any) {
      if (isSearchTimeout(err)) throw err
      throw new Error(`GrepTool failed: ${err.message}`)
    }
  }
}
