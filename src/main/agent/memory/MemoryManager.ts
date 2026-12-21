import * as fs from 'fs'
import * as path from 'path'
import {
  ENTRYPOINT_NAME,
  getAutoMemPath,
  getMemoryBaseDir,
  MEMORY_SUMMARY_FILENAME,
  resolveMemoryDirectoryOverride,
  truncateEntrypointContent,
  validateMemoryPath,
  type MemoryDirectorySources
} from './paths'
import {
  parseMemoryFile,
  serializeMemoryFile,
  type MemoryItem,
  type MemoryType
} from './types'
import { assertMemoryBoundary, atomicMemoryWrite, enqueueMemoryWrite } from './MemoryFileService'
import { migrateLegacyMemory } from './legacyMigration'
import { buildMemoryInstructions } from './memoryPrompts'
import { buildMemoryReadPathInstructions, MEMORY_SUMMARY_BEGINS, MEMORY_SUMMARY_ENDS } from './memoryReadPathPrompt'
import { readMemorySummary } from './memorySummary'

export interface MemoryManagerOptions {
  workspaceRoot: string
  customMemoryDir?: string
  autoMemoryDirectory?: string
  disabled?: boolean
  autoMemoryEnabled?: boolean
  /** 分层设置来源（policy/flag/local/user），nexus 当前仅 policy 层有值。 */
  sources?: MemoryDirectorySources
}

/** Claude doctorContextWarnings 的单文件告警阈值；这是告警，不是写入硬限。 */
export const LARGE_MEMORY_WARNING_CHARS = 40_000

export interface LargeMemoryWarning {
  filename: string
  characters: number
}

export class MemoryManager {
  private workspaceRoot: string
  private memoryDir: string
  private disabled: boolean
  private promptCache?: { revision: string; prompt: string }
  public invalidateCache(): void { this.promptCache = undefined }
  private migration?: Promise<void>
  private readonly useLegacyMigration: boolean

  constructor(options: MemoryManagerOptions) {
    this.workspaceRoot = options.workspaceRoot
    const env = process.env.NEXUS_DISABLE_AUTO_MEMORY?.toLowerCase()
    this.disabled = ['1', 'true'].includes(env || '') ? true : ['0', 'false'].includes(env || '') ? false :
      !!options.disabled || options.autoMemoryEnabled === false || ['1', 'true'].includes(process.env.NEXUS_SIMPLE?.toLowerCase() || '')
    this.memoryDir = getAutoMemPath(this.workspaceRoot, {
      customDir: options.customMemoryDir,
      autoMemoryDirectory: options.autoMemoryDirectory,
      sources: options.sources
    })
    this.useLegacyMigration = !resolveMemoryDirectoryOverride({ customDir: options.customMemoryDir, autoMemoryDirectory: options.autoMemoryDirectory, sources: options.sources })
  }

  public isDisabled(): boolean {
    return this.disabled
  }

  public getMemoryDir(): string {
    return this.memoryDir
  }

  public getEntrypointPath(): string {
    return path.join(this.memoryDir, ENTRYPOINT_NAME)
  }

  /**
   * Ensures the memory directory and MEMORY.md index file exist.
   */
  public async ensureMemoryDir(): Promise<void> {
    if (this.disabled) return
    if (!validateMemoryPath(this.memoryDir)) {
      throw new Error(`Invalid or dangerous memory path: ${this.memoryDir}`)
    }

    if (this.useLegacyMigration) {
      const projects = path.join(getMemoryBaseDir(), 'projects')
      await assertMemoryBoundary(projects, getMemoryBaseDir())
      await assertMemoryBoundary(this.memoryDir, projects)
      this.migration ??= migrateLegacyMemory(this.workspaceRoot, this.memoryDir)
      await this.migration
    }
    if (!fs.existsSync(this.memoryDir)) {
      fs.mkdirSync(this.memoryDir, { recursive: true })
    }

    const entrypoint = this.getEntrypointPath()
    await assertMemoryBoundary(entrypoint, this.memoryDir)
    if (!fs.existsSync(entrypoint)) {
      fs.writeFileSync(
        entrypoint,
        '# Memory Index\n\n' +
        'This file indexes persistent project memories across 4 categories (user, feedback, project, reference).\n' +
        'Use ordinary Read, Edit and Write tools to maintain this index and its topic files.\n\n',
        'utf-8'
      )
    }
  }

  /**
   * Reads raw MEMORY.md content.
   */
  public getEntrypointContent(): string {
    const entrypoint = this.getEntrypointPath()
    if (!fs.existsSync(entrypoint)) {
      return ''
    }
    try {
      const realDir = fs.realpathSync(this.memoryDir)
      const realFile = fs.realpathSync(entrypoint)
      if (!validateMemoryPath(realFile, realDir)) return ''
      return fs.readFileSync(realFile, 'utf-8')
    } catch { return '' }
  }

  /**
   * Saves or updates a memory item file and updates the MEMORY.md index.
   */
  public async saveMemory(item: MemoryItem): Promise<void> {
    if (this.disabled) return
    await this.ensureMemoryDir()

    if (!item.filename || typeof item.filename !== 'string' || item.filename.includes('..') || path.isAbsolute(item.filename)) {
      throw new Error(`Invalid memory target filename: ${item.filename}`)
    }

    const targetFile = path.join(this.memoryDir, item.filename)
    if (!validateMemoryPath(targetFile, this.memoryDir)) {
      throw new Error(`Invalid memory target file: ${item.filename}`)
    }

    const content = serializeMemoryFile(item)
    await assertMemoryBoundary(targetFile, this.memoryDir)
    await enqueueMemoryWrite(targetFile, () => atomicMemoryWrite(targetFile, content))
    this.promptCache = undefined

    // Update MEMORY.md index
    await this.updateEntrypointIndex(item)
  }

  /**
   * Updates or appends a link entry in MEMORY.md.
   */
  private async updateEntrypointIndex(item: MemoryItem): Promise<void> {
    const entrypoint = this.getEntrypointPath()
    await enqueueMemoryWrite(entrypoint, async () => {
      await assertMemoryBoundary(entrypoint, this.memoryDir)
      let current = ''
      if (fs.existsSync(entrypoint)) current = fs.readFileSync(entrypoint, 'utf-8')

      const escapedName = item.filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const linkRegex = new RegExp(`^- \\[[^\\]]+\\]\\(${escapedName}\\).*$`, 'm')
      const newLine = `- [${item.name}](${item.filename}) — ${item.description}`

      const updated = linkRegex.test(current) ? current.replace(linkRegex, newLine) : current.trimEnd() + '\n' + newLine + '\n'

      await atomicMemoryWrite(entrypoint, updated)
    })
  }

  /**
   * Reads a memory item by filename.
   */
  public async readMemory(filename: string): Promise<MemoryItem | null> {
    if (!filename || typeof filename !== 'string' || filename.includes('..') || path.isAbsolute(filename)) {
      return null
    }
    const filePath = path.join(this.memoryDir, filename)
    if (!validateMemoryPath(filePath, this.memoryDir) || !fs.existsSync(filePath)) {
      return null
    }
    await assertMemoryBoundary(filePath, this.memoryDir)
    const content = fs.readFileSync(filePath, 'utf-8')
    return parseMemoryFile(content, filename)
  }

  /**
   * Lists memory items, 1:1 with cc-haha memoryScan.ts:21-22 semantics:
   * at most 200 topic files, newest-first by mtime, frontmatter parsed from
   * the first 30 lines of each file (never the full body).
   */
  public async listMemories(): Promise<MemoryItem[]> {
    if (!fs.existsSync(this.memoryDir)) {
      return []
    }

    const MAX_MEMORY_FILES = 200
    const FRONTMATTER_MAX_LINES = 30

    const candidates = fs
      .readdirSync(this.memoryDir)
      .filter(file => file.endsWith('.md') && file !== ENTRYPOINT_NAME && file !== MEMORY_SUMMARY_FILENAME)
      .map(file => {
        const filePath = path.join(this.memoryDir, file)
        try { return { file, filePath, mtime: fs.statSync(filePath).mtimeMs } }
        catch { return null }
      })
      .filter((entry): entry is { file: string; filePath: string; mtime: number } => entry !== null)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_MEMORY_FILES)

    const items: MemoryItem[] = []
    for (const { file, filePath } of candidates) {
      try {
        const raw = fs.readFileSync(filePath, 'utf-8')
        const head = raw.split('\n').slice(0, FRONTMATTER_MAX_LINES).join('\n')
        items.push(parseMemoryFile(head, file))
      } catch {
        // Unreadable/unparsable entries are skipped (scan is best-effort listing)
      }
    }

    return items
  }

  /** Finds oversized topic files without following a symlink outside memoryDir. */
  public listLargeMemoryWarnings(maxChars = LARGE_MEMORY_WARNING_CHARS): LargeMemoryWarning[] {
    if (this.disabled || !fs.existsSync(this.memoryDir)) return []
    const warnings: LargeMemoryWarning[] = []
    let realDir: string
    try { realDir = fs.realpathSync(this.memoryDir) } catch { return warnings }
    for (const filename of fs.readdirSync(this.memoryDir)) {
      if (!filename.endsWith('.md') || filename === ENTRYPOINT_NAME || filename === MEMORY_SUMMARY_FILENAME) continue
      const filePath = path.join(this.memoryDir, filename)
      try {
        const stat = fs.statSync(filePath)
        if (!stat.isFile()) continue
        const realFile = fs.realpathSync(filePath)
        if (!validateMemoryPath(realFile, realDir)) continue
        const characters = fs.readFileSync(realFile, 'utf8').length
        if (characters > maxChars) warnings.push({ filename, characters })
      } catch {
        // Warning scans are best effort; unreadable files remain accessible via
        // the existing bounded memory tools and should not break prompt build.
      }
    }
    return warnings.sort((a, b) => a.filename.localeCompare(b.filename))
  }

  /**
   * Deletes a memory item and removes its reference in MEMORY.md.
   */
  public async deleteMemory(filename: string): Promise<boolean> {
    if (!filename || typeof filename !== 'string' || filename.includes('..') || path.isAbsolute(filename)) {
      return false
    }
    const targetFile = path.join(this.memoryDir, filename)
    if (!validateMemoryPath(targetFile, this.memoryDir)) {
      return false
    }
    await assertMemoryBoundary(targetFile, this.memoryDir)
    let removed = false

    if (fs.existsSync(targetFile)) {
      fs.unlinkSync(targetFile)
      removed = true
    }

    const entrypoint = this.getEntrypointPath()
    if (fs.existsSync(entrypoint)) {
      await assertMemoryBoundary(entrypoint, this.memoryDir)
      const current = fs.readFileSync(entrypoint, 'utf-8')
      const linkRegex = new RegExp(`^- \\[[^\\]]+\\]\\(${filename}\\).*\\r?\\n?`, 'm')
      const updated = current.replace(linkRegex, '')
      await enqueueMemoryWrite(entrypoint, () => atomicMemoryWrite(entrypoint, updated))
      this.promptCache = undefined
    }

    return removed
  }

  /**
   * Builds the formatted prompt section to inject into the LLM system prompt.
   *
   * Two modes (Codex memories alignment):
   * - summary mode: memory_summary.md exists → inject read-path instructions +
   *   the bounded summary only; MEMORY.md becomes a search target, not payload.
   * - fallback: no summary yet (fresh/legacy directories) → legacy behavior of
   *   instructions + truncated full index. First dream run writes the summary
   *   and switches the project to summary mode.
   */
  public buildMemoryPrompt(): string {
    if (this.disabled) return ''

    let entryRevision = 'missing'
    try { const stat = fs.statSync(this.getEntrypointPath()); entryRevision = `${stat.mtimeMs}:${stat.size}` } catch {}
    const summary = readMemorySummary(this.memoryDir)
    const largeWarnings = this.listLargeMemoryWarnings()
    const warningRevision = largeWarnings.map(item => `${item.filename}:${item.characters}`).join(',')
    const revision = `${entryRevision}|${summary ? summary.revision : 'none'}|${warningRevision}`
    if (this.promptCache?.revision === revision) return this.promptCache.prompt

    const warningPrompt = largeWarnings.length > 0
      ? [
          '',
          '## Memory warnings',
          ...largeWarnings.map(item => `> WARNING: ${item.filename} is ${item.characters} characters (> ${LARGE_MEMORY_WARNING_CHARS}). Split it into focused topic files before editing.`),
          ''
        ]
      : []

    const prompt = summary
      ? [
          ...buildMemoryReadPathInstructions(this.memoryDir),
          '',
          MEMORY_SUMMARY_BEGINS,
          summary.content,
          ...(summary.truncated
            ? ['', `> (summary truncated to the injection budget; full version at ${MEMORY_SUMMARY_FILENAME})`]
            : []),
          MEMORY_SUMMARY_ENDS,
          ...warningPrompt
        ].join('\n')
      : [
          ...buildMemoryInstructions(this.memoryDir),
          '',
          '## Current MEMORY.md Index',
          truncateEntrypointContent(this.getEntrypointContent()).content || '(Currently empty)',
          ...warningPrompt,
          ''
        ].join('\n')
    this.promptCache = { revision, prompt }
    return prompt
  }
}
