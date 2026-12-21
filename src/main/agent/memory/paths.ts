import * as crypto from 'crypto'
import * as os from 'os'
import * as path from 'path'
import * as fs from 'fs'

export const ENTRYPOINT_NAME = 'MEMORY.md'
export const MAX_ENTRYPOINT_LINES = 200
export const MAX_ENTRYPOINT_BYTES = 25_000
/**
 * Codex memories 对齐：有界摘要文件（consolidation 产物，注入 system prompt）。
 * codex-rs/memories/write/templates/memories/consolidation_v2.md —
 * "keep the complete result comfortably under 10,000 UTF-8 bytes"；
 * ext/memories/src/prompts.rs 注入时再按 2500 token 截断。
 */
export const MEMORY_SUMMARY_FILENAME = 'memory_summary.md'

/** Same project identity as cc-haha: worktrees share their canonical repository. */
export function canonicalGitRoot(workspaceRoot: string): string {
  let current = path.resolve(workspaceRoot)
  try { current = fs.realpathSync(current) } catch {}
  for (;;) {
    const git = path.join(current, '.git')
    try {
      const stat = fs.lstatSync(git)
      if (stat.isDirectory()) return current.normalize('NFC')
      if (stat.isFile()) {
        const text = fs.readFileSync(git, 'utf8').trim()
        if (!text.startsWith('gitdir:')) return current
        const gitDir = path.resolve(current, text.slice(7).trim())
        const common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim())
        if (path.resolve(path.dirname(gitDir)) !== path.join(common, 'worktrees')) return current
        const backlink = fs.realpathSync(fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim())
        if (normalizeCanonicalPath(backlink) !== normalizeCanonicalPath(path.join(fs.realpathSync(current), '.git'))) return current
        return (path.basename(common) === '.git' ? path.dirname(common) : common).normalize('NFC')
      }
    } catch { if (fs.existsSync(git)) return current.normalize('NFC') }
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(workspaceRoot).normalize('NFC')
    current = parent
  }
}

export function sanitizeProjectPath(raw: string): string {
  const sanitized = raw.replace(/[^a-zA-Z0-9]/g, '-')
  if (sanitized.length <= 200) return sanitized
  let hash = 0
  for (let i = 0; i < raw.length; i++) hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0
  return `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`
}

export function getMemoryBaseDir(): string {
  return process.env.NEXUS_CONFIG_DIR || path.join(os.homedir(), '.nexus')
}

export interface EntrypointTruncation {
  content: string
  lineCount: number
  byteCount: number
  wasLineTruncated: boolean
  wasByteTruncated: boolean
}

const IS_WINDOWS = process.platform === 'win32'

/**
 * Normalizes a workspace path into a canonical form for stable hashing:
 * - Forward slashes
 * - Lowercased on Windows (case-insensitive filesystem)
 * - Trailing slashes removed
 */
export function normalizeCanonicalPath(rawPath: string): string {
  let normalized = rawPath.replace(/\\/g, '/').trim()
  if (normalized.endsWith('/') && normalized.length > 1 && !normalized.match(/^[a-zA-Z]:\/$/)) {
    normalized = normalized.slice(0, -1)
  }
  if (IS_WINDOWS) {
    normalized = normalized.toLowerCase()
  }
  return normalized
}

/**
 * Computes a stable project hash for directory routing.
 */
export function getProjectHash(projectPath: string): string {
  const canonical = normalizeCanonicalPath(projectPath)
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

export interface MemoryDirectorySetting { autoMemoryDirectory?: string }
export interface MemoryDirectorySources {
  policySettings?: MemoryDirectorySetting
  flagSettings?: MemoryDirectorySetting
  localSettings?: MemoryDirectorySetting
  userSettings?: MemoryDirectorySetting
  /** Deliberately ignored: repository files must not grant memory write access. */
  projectSettings?: MemoryDirectorySetting
}
export interface MemoryDirectoryOptions {
  customDir?: string
  autoMemoryDirectory?: string
  sources?: MemoryDirectorySources
  configDir?: string
}

function normalizeMemoryDirectory(raw: string | undefined, expandTilde: boolean): string | undefined {
  if (typeof raw !== 'string' || !raw || /[\x00-\x1f\x7f]/.test(raw)) return undefined
  let candidate = raw
  if (expandTilde && (candidate.startsWith('~/') || candidate.startsWith('~\\'))) {
    const rest = candidate.slice(2)
    const restNormalized = path.normalize(rest || '.')
    if (restNormalized === '.' || restNormalized === '..') return undefined
    candidate = path.join(os.homedir(), rest)
  }
  const normalized = path.normalize(candidate).replace(/[/\\]+$/, '').normalize('NFC')
  return validateMemoryPath(normalized) ? normalized : undefined
}

/** cc-haha trusted-source precedence, without loading any repository settings. */
export function resolveMemoryDirectoryOverride(options: MemoryDirectoryOptions = {}): string | undefined {
  const environment = normalizeMemoryDirectory(process.env.NEXUS_MEMORY_DIR, false)
  if (environment) return environment
  const sources = options.sources
  const setting = sources?.policySettings?.autoMemoryDirectory ??
    options.customDir ?? sources?.flagSettings?.autoMemoryDirectory ??
    sources?.localSettings?.autoMemoryDirectory ??
    sources?.userSettings?.autoMemoryDirectory ?? options.autoMemoryDirectory
  return normalizeMemoryDirectory(setting, true)
}

/**
 * CM-2.4：把 nexus 配置映射到分层 MemoryDirectorySources。nexus 目前只有单一
 * agent-config.json，故仅 policy 层有值；flag/local/user 为未来分层设置预留。
 */
export function buildMemoryDirectorySources(autoMemoryDirectory?: string): MemoryDirectorySources | undefined {
  return autoMemoryDirectory ? { policySettings: { autoMemoryDirectory } } : undefined
}

/** Resolves trusted overrides first, otherwise the shared canonical repository directory. */
export function getAutoMemPath(
  workspaceRoot: string,
  options: MemoryDirectoryOptions = {}
): string {
  return resolveMemoryDirectoryOverride(options) ||
    path.join(options.configDir || getMemoryBaseDir(), 'projects', sanitizeProjectPath(canonicalGitRoot(workspaceRoot)), 'memory')
}

/**
 * Validates a memory target path to prevent directory traversal or unsafe system roots.
 * If an allowedBaseDir is provided, ensures the resolved target path is strictly contained within it.
 */
export function validateMemoryPath(targetPath: string, allowedBaseDir?: string): boolean {
  if (!targetPath || typeof targetPath !== 'string') return false
  if (!path.isAbsolute(targetPath)) return false
  if (targetPath.includes('\0')) return false

  // Disallow UNC network shares
  if (targetPath.startsWith('\\\\') || targetPath.startsWith('//')) return false

  // Disallow relative traversal
  if (targetPath.includes('../') || targetPath.includes('..\\')) return false

  const normalized = targetPath.replace(/\\/g, '/').trim()

  // Disallow filesystem roots
  if (normalized === '/' || normalized === '/a' || normalized.match(/^[a-zA-Z]:\/?$/)) {
    return false
  }

  if (allowedBaseDir) {
    const resolvedBase = path.resolve(allowedBaseDir)
    const resolvedTarget = path.resolve(targetPath)
    const rel = path.relative(resolvedBase, resolvedTarget)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return false
    }
  }

  return true
}

/**
 * Truncates MEMORY.md content to line AND byte caps (1:1 with Claude Code),
 * appending a warning if truncated.
 */
export function truncateEntrypointContent(raw: string): EntrypointTruncation {
  const trimmed = raw.trim()
  const contentLines = trimmed ? trimmed.split('\n') : []
  const lineCount = contentLines.length
  // cc-haha's historic BYTES name refers to JavaScript string length.
  const byteCount = trimmed.length

  const wasLineTruncated = lineCount > MAX_ENTRYPOINT_LINES
  const wasByteTruncated = byteCount > MAX_ENTRYPOINT_BYTES

  if (!wasLineTruncated && !wasByteTruncated) {
    return {
      content: trimmed,
      lineCount,
      byteCount,
      wasLineTruncated: false,
      wasByteTruncated: false
    }
  }

  let truncated = wasLineTruncated
    ? contentLines.slice(0, MAX_ENTRYPOINT_LINES).join('\n')
    : trimmed

  if (truncated.length > MAX_ENTRYPOINT_BYTES) {
    // Cut at the last newline before byte limit
    const cutAt = truncated.lastIndexOf('\n', MAX_ENTRYPOINT_BYTES)
    truncated = truncated.slice(0, cutAt > 0 ? cutAt : MAX_ENTRYPOINT_BYTES)
  }

  const reason =
    wasByteTruncated && !wasLineTruncated
      ? `${byteCount} bytes (limit: ${MAX_ENTRYPOINT_BYTES}) — index entries are too long`
      : wasLineTruncated && !wasByteTruncated
        ? `${lineCount} lines (limit: ${MAX_ENTRYPOINT_LINES})`
        : `${lineCount} lines and ${byteCount} bytes`

  const warning = `\n\n> WARNING: ${ENTRYPOINT_NAME} is ${reason}. Only part of it was loaded. Keep index entries to one line under ~200 chars; move detail into topic files.`

  return {
    content: truncated + warning,
    lineCount,
    byteCount,
    wasLineTruncated,
    wasByteTruncated
  }
}
