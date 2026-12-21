import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { canonicalGitRoot, getMemoryBaseDir, normalizeCanonicalPath } from './paths'
import {
  CANDIDATE_INSTRUCTION_FILES,
  MAX_CLAUDE_MD_BYTES,
  MAX_ONDEMAND_FILE_CHARS,
  MAX_ONDEMAND_FILE_CHARS_LARGE,
  readInstructionFileBounded,
  truncateToCodePoints
} from './instructionFiles'

/**
 * Claude Code auto memory 对齐（官方 memory 文档）：
 * - 指令文件层级：managed → user → project(向上递归到仓库根) → local
 * - `@path/to/import` 递归展开，官方上限 4 跳
 * - `claudeMdExcludes` glob 排除（仅绝对路径；managed 层不可排除）
 *
 * nexus 命名沿用 NEXUS.md > AGENTS.md > CLAUDE.md 的候选优先级。
 * 注：官方文档写 import 上限 4 跳，而 Claude Code 源码实为 5（见
 * docs/报告-cc-haha记忆机制.md）；本实现取文档值 4。
 */

/** 官方 `@import` 递归上限。 */
export const MAX_IMPORT_DEPTH = 4

/** 层级由高到低（决定注入顺序与 primary 归属）。 */
export type InstructionLevel = 'managed' | 'user' | 'project' | 'local' | 'rules'

export interface ResolvedInstruction {
  level: InstructionLevel
  name: string
  path: string
  content: string
  /** 原始文件超过 4 MiB 上限，内容已截断。 */
  oversize: boolean
  /** rules 文件的可选 frontmatter description。 */
  description?: string
}

export interface InstructionResolverOptions {
  workspaceRoot: string
  /** user 层目录（默认 `~/.nexus`）。 */
  configDir?: string
  /** managed 层目录（默认取 `NEXUS_MANAGED_INSTRUCTIONS`）。 */
  managedDir?: string
  /** 排除 glob（默认取 `NEXUS_CLAUDE_MD_EXCLUDES`）。 */
  excludes?: string[]
  /** 1M 上下文窗口模型 → 按需文件上限放宽到 200,000 字符。 */
  largeContext?: boolean
}

function realpathSafe(target: string): string | null {
  try {
    return fs.realpathSync(target)
  } catch {
    return null
  }
}

/** True when `target` is `root` itself or nested inside it (both resolved). */
export function isWithin(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

const globCache = new Map<string, RegExp>()

/**
 * Minimal glob → RegExp (`*` = 段内任意, `**` = 跨分隔符, `?` = 单字符)。
 * 连续 `**` 折叠为单个 `.*`（避免 `.*.*…` 回溯爆炸）；转义其余元字符；
 * 编译结果带缓存。仅覆盖官方 excludes 常用子集。
 */
export function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob)
  if (cached) return cached
  const normalized = glob.replace(/\\/g, '/')
  let out = ''
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        while (normalized[i + 1] === '*') i++
        if (normalized[i + 1] === '/') {
          // `**/` = 任意层级（可空），不吞掉分隔符本身
          i++
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  const compiled = new RegExp(`^${out}$`)
  if (globCache.size < 500) globCache.set(glob, compiled)
  return compiled
}

export function matchesAnyGlob(candidate: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false
  const normalized = candidate.replace(/\\/g, '/')
  return patterns.some((pattern) => pattern && globToRegExp(pattern).test(normalized))
}

function parseExcludesEnv(raw: string | undefined): string[] {
  if (!raw) return []
  return raw.split(/[\n,]/).map((s) => s.trim()).filter(Boolean)
}

function resolveImportSpec(spec: string, baseDir: string): string {
  if (spec.startsWith('~/') || spec.startsWith('~\\')) return path.join(os.homedir(), spec.slice(2))
  if (path.isAbsolute(spec)) return spec
  return path.resolve(baseDir, spec)
}

const IMPORT_LINE = /^\s*@([^\s@]+)\s*$/

export interface ExpandImportsOptions {
  depth?: number
  visited?: Set<string>
  /** 全局已展开集合（跨分支/跨顶层文件去重，避免菱形依赖重复注入）。 */
  expanded?: Set<string>
  budget?: { remaining: number }
  maxChars?: number
  /** 允许导入的根目录（realpath）；为空表示不设边界。 */
  allowedRoots?: string[]
  /** 排除 glob（作用于被导入的文件；managed 层传空）。 */
  excludePatterns?: string[]
}

/**
 * Expands `@path` import directives. Depth is capped at MAX_IMPORT_DEPTH, cycles
 * are skipped, files are expanded at most once (global dedupe), imports outside
 * the allowed roots are refused, excluded targets are skipped, fenced code
 * blocks are left verbatim, and a shared byte budget bounds the total.
 */
export function expandImports(content: string, baseDir: string, options: ExpandImportsOptions = {}): string {
  const depth = options.depth ?? 0
  const visited = options.visited ?? new Set<string>()
  const expanded = options.expanded ?? new Set<string>()
  const budget = options.budget ?? { remaining: MAX_CLAUDE_MD_BYTES }
  const maxChars = options.maxChars ?? MAX_ONDEMAND_FILE_CHARS
  const allowedRoots = options.allowedRoots ?? []
  const excludePatterns = options.excludePatterns ?? []

  const out: string[] = []
  let inFence = false
  for (const line of content.split('\n')) {
    // 代码围栏内的 `@x` 是代码而非导入指令——原样保留
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      out.push(line)
      continue
    }
    if (inFence) {
      out.push(line)
      continue
    }
    const match = line.match(IMPORT_LINE)
    if (!match) {
      out.push(line)
      continue
    }
    const spec = match[1]
    if (depth >= MAX_IMPORT_DEPTH) {
      out.push(`<!-- @import depth limit (${MAX_IMPORT_DEPTH}) reached: ${spec} -->`)
      continue
    }
    const target = resolveImportSpec(spec, baseDir)
    const real = realpathSafe(target)
    if (!real) {
      out.push(`<!-- @import not found: ${spec} -->`)
      continue
    }
    if (allowedRoots.length > 0 && !allowedRoots.some((root) => isWithin(real, root))) {
      out.push(`<!-- @import outside allowed roots, skipped: ${spec} -->`)
      continue
    }
    if (excludePatterns.length > 0 && (matchesAnyGlob(target, excludePatterns) || matchesAnyGlob(real, excludePatterns))) {
      out.push(`<!-- @import excluded: ${spec} -->`)
      continue
    }
    if (visited.has(real)) {
      out.push(`<!-- @import cycle skipped: ${spec} -->`)
      continue
    }
    if (expanded.has(real)) {
      out.push(`<!-- @import already included: ${spec} -->`)
      continue
    }
    const read = readInstructionFileBounded(target)
    if (!read?.content) {
      out.push(`<!-- @import unreadable: ${spec} -->`)
      continue
    }
    let text = truncateToCodePoints(read.content, maxChars)
    if (text.length < read.content.length) {
      text += `\n<!-- @import truncated to ${maxChars} chars -->`
    }
    if (read.oversize) {
      text += `\n<!-- @import source exceeds ${MAX_CLAUDE_MD_BYTES} bytes; truncated -->`
    }
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > budget.remaining) {
      out.push(`<!-- @import skipped (byte budget exhausted): ${spec} -->`)
      continue
    }
    budget.remaining -= bytes
    expanded.add(real)
    const nextVisited = new Set(visited)
    nextVisited.add(real)
    out.push(expandImports(text, path.dirname(target), { depth: depth + 1, visited: nextVisited, expanded, budget, maxChars, allowedRoots, excludePatterns }))
  }
  return out.join('\n')
}

function firstCandidateInDir(dir: string): { name: string; path: string } | null {
  for (const candidate of CANDIDATE_INSTRUCTION_FILES) {
    const candidatePath = path.join(dir, candidate)
    try {
      if (fs.statSync(candidatePath).isFile()) return { name: candidate, path: candidatePath }
    } catch {
      // missing → try next candidate
    }
  }
  return null
}

/**
 * `.claude/rules/` 的 nexus 等价物：`.nexus/instructions/*.md`（项目级）+
 * `~/.nexus/instructions/*.md`（用户级）。避开已被权限 JSONL 占用的 `.nexus/rules/`。
 */
export const RULES_DIRNAME = 'instructions'

/** 解析 rules 文件的可选 YAML frontmatter（description / globs），返回正文。 */
export function parseRuleFrontmatter(raw: string): { body: string; description?: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) {
    // 未闭合的 frontmatter：去掉首行围栏，其余按正文处理（避免 `---` 泄漏进内容）
    if (/^---\r?\n/.test(raw)) return { body: raw.replace(/^---\r?\n/, '').trim() }
    return { body: raw }
  }
  const description = match[1]
    .match(/^description:[^\S\n]*(.*)$/m)?.[1]
    ?.trim()
    .replace(/^['"]|['"]$/g, '')
  return { body: raw.slice(match[0].length).trim(), description: description || undefined }
}

/** project 层搜索链：仓库根 → workspaceRoot（外→内）。 */
export function projectDirChain(workspaceRoot: string): string[] {
  const resolvedRaw = path.resolve(workspaceRoot)
  const resolved = realpathSafe(resolvedRaw) ?? resolvedRaw
  let root: string
  try {
    root = realpathSafe(path.resolve(canonicalGitRoot(workspaceRoot))) ?? resolved
  } catch {
    root = resolved
  }
  // root 不是 workspaceRoot 的祖先（异常）→ 只取 workspaceRoot，不向无关祖先扩张
  if (!isWithin(resolved, root)) return [resolved]

  const rootKey = normalizeCanonicalPath(root)
  const chain: string[] = []
  let current = resolved
  for (;;) {
    chain.unshift(current)
    if (normalizeCanonicalPath(current) === rootKey) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain
}

export class InstructionResolver {
  private readonly options: InstructionResolverOptions

  constructor(options: InstructionResolverOptions) {
    this.options = options
  }

  private maxChars(): number {
    return this.options.largeContext ? MAX_ONDEMAND_FILE_CHARS_LARGE : MAX_ONDEMAND_FILE_CHARS
  }

  private excludes(): string[] {
    return this.options.excludes ?? parseExcludesEnv(process.env.NEXUS_CLAUDE_MD_EXCLUDES)
  }

  private allowedRoots(): string[] {
    const roots = [
      this.options.workspaceRoot,
      this.options.configDir ?? getMemoryBaseDir(),
      this.options.managedDir ?? process.env.NEXUS_MANAGED_INSTRUCTIONS
    ].filter((r): r is string => !!r)
    return roots.map((r) => realpathSafe(path.resolve(r)) ?? path.resolve(r))
  }

  /** excludes 仅匹配绝对路径（官方语义）；managed 层不可排除。 */
  private isExcluded(filePath: string, level: InstructionLevel): boolean {
    if (level === 'managed') return false
    const patterns = this.excludes()
    if (patterns.length === 0) return false
    return matchesAnyGlob(filePath, patterns)
  }

  private readLevel(
    dir: string,
    level: InstructionLevel,
    seen: Set<string>,
    allowedRoots: string[],
    expanded: Set<string>,
    companionOf?: string
  ): ResolvedInstruction[] {
    const found = companionOf
      ? (() => {
          const companion = path.join(dir, `${companionOf.replace(/\.md$/, '')}.local.md`)
          try {
            return fs.statSync(companion).isFile() ? { name: path.basename(companion), path: companion } : null
          } catch {
            return null
          }
        })()
      : firstCandidateInDir(dir)
    if (!found) return []

    const real = realpathSafe(found.path)
    if (!real) return []
    // 符号链接逃逸防护：文件真实路径必须落在该层目录内
    const dirReal = realpathSafe(dir)
    if (dirReal && !isWithin(real, dirReal)) return []
    if (seen.has(real)) return []
    seen.add(real)
    if (this.isExcluded(found.path, level)) return []

    const read = readInstructionFileBounded(found.path)
    if (!read?.content) return []
    const content = expandImports(read.content, path.dirname(found.path), {
      maxChars: this.maxChars(),
      allowedRoots,
      expanded,
      excludePatterns: level === 'managed' ? [] : this.excludes()
    })
    return [{ level, name: found.name, path: found.path, content, oversize: read.oversize }]
  }

  /** Loads `.nexus/instructions/*.md` (project) and `~/.nexus/instructions/*.md` (user). */
  private readRulesDirs(seen: Set<string>, allowedRoots: string[], expanded: Set<string>): ResolvedInstruction[] {
    const out: ResolvedInstruction[] = []
    const dirs = [
      path.join(this.options.workspaceRoot, '.nexus', RULES_DIRNAME),
      path.join(this.options.configDir ?? getMemoryBaseDir(), RULES_DIRNAME)
    ]
    const patterns = this.excludes()
    for (const dir of dirs) {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      const dirReal = realpathSafe(dir)
      for (const entry of entries.filter((e) => e.isFile() && e.name.endsWith('.md')).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, entry.name)
        const real = realpathSafe(full)
        if (!real) continue
        if (dirReal && !isWithin(real, dirReal)) continue
        if (seen.has(real)) continue
        seen.add(real)
        if (matchesAnyGlob(full, patterns)) continue
        const read = readInstructionFileBounded(full)
        if (!read?.content) continue
        const { body, description } = parseRuleFrontmatter(read.content)
        if (!body.trim()) continue
        const content = expandImports(body, dir, {
          maxChars: this.maxChars(),
          allowedRoots,
          expanded,
          excludePatterns: patterns
        })
        out.push({ level: 'rules', name: entry.name, path: full, content, oversize: read.oversize, description })
      }
    }
    return out
  }

  /** Resolves instruction files for every level, highest precedence first. */
  resolve(): ResolvedInstruction[] {
    const results: ResolvedInstruction[] = []
    const seen = new Set<string>()
    // 跨层共享的已展开集合：同一物理文件（含被多层 @import）只注入一次
    const expanded = new Set<string>()
    const allowedRoots = this.allowedRoots()

    const managedDir = this.options.managedDir ?? process.env.NEXUS_MANAGED_INSTRUCTIONS
    if (managedDir) results.push(...this.readLevel(managedDir, 'managed', seen, allowedRoots, expanded))

    results.push(...this.readLevel(this.options.configDir ?? getMemoryBaseDir(), 'user', seen, allowedRoots, expanded))

    const projectResults: ResolvedInstruction[] = []
    for (const dir of projectDirChain(this.options.workspaceRoot)) {
      projectResults.push(...this.readLevel(dir, 'project', seen, allowedRoots, expanded))
    }
    results.push(...projectResults)

    // local companion: 取最内层(workspaceRoot)project 文件的 <base>.local.md
    const innermost = projectResults[projectResults.length - 1]
    if (innermost) {
      results.push(...this.readLevel(this.options.workspaceRoot, 'local', seen, allowedRoots, expanded, innermost.name))
    }

    results.push(...this.readRulesDirs(seen, allowedRoots, expanded))

    return results
  }
}
