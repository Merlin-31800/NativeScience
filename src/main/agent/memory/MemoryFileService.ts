import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { MemoryProject, MemoryFile, MemoryFileContent, MemoryWriteInput } from '../../../shared/memory'
import { canonicalGitRoot, getMemoryBaseDir, sanitizeProjectPath, resolveMemoryDirectoryOverride, MEMORY_SUMMARY_FILENAME, type MemoryDirectorySources } from './paths'
import { parseMemoryFile } from './types'
import { parseMemoryType } from './memoryPromptSections'

export const MAX_MEMORY_FILE_BYTES = 512 * 1024
export const MAX_MEMORY_FILES = 500

export class MemoryApiError extends Error {
  constructor(public readonly status: number, message: string) { super(message); this.name = 'MemoryApiError' }
}

function inside(target: string, base: string): boolean {
  const rel = path.relative(base, target)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)
}

/** Validate nearest existing ancestor too, so mkdir cannot follow an escaping junction. */
export async function assertMemoryBoundary(target: string, base: string): Promise<void> {
  if (!inside(path.resolve(target), path.resolve(base))) throw new MemoryApiError(403, 'Path escapes memory directory')
  let probe = path.resolve(target)
  let baseProbe = path.resolve(base)
  const missing: string[] = []
  for (;;) {
    try { await fs.lstat(baseProbe); break } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      missing.unshift(path.basename(baseProbe)); baseProbe = path.dirname(baseProbe)
    }
  }
  const realBase = path.join(await fs.realpath(baseProbe), ...missing)
  const suffix: string[] = []
  for (;;) {
    try { await fs.lstat(probe); break } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      suffix.unshift(path.basename(probe)); probe = path.dirname(probe)
    }
  }
  if (!inside(path.join(await fs.realpath(probe), ...suffix), realBase)) {
    throw new MemoryApiError(403, 'Path escapes memory directory')
  }
}

export async function atomicMemoryWrite(filePath: string, content: string): Promise<void> {
  const temp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  try {
    const handle = await fs.open(temp, 'wx', 0o600)
    try { await handle.writeFile(content, 'utf8'); await handle.sync() } finally { await handle.close() }
    // Never fall back to an in-place write: rename failure must retain the original.
    await fs.rename(temp, filePath)
  } finally { await fs.unlink(temp).catch(() => {}) }
}

const writeQueues = new Map<string, Promise<unknown>>()
/**
 * The ONE shared queue-key scheme (cc-haha memory.ts:289 uses raw path.resolve;
 * we add win32 case-folding on top — consistently for every caller). Callers
 * must pass the path AS SPELLED (no realpath pre-normalization): mixing
 * realpath'd and raw spellings used to split one physical file into two queues.
 */
export function normalizeMemoryWriteKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
export async function enqueueMemoryWrite<T>(filePath: string, work: () => Promise<T>): Promise<T> {
  const key = normalizeMemoryWriteKey(filePath)
  const previous = writeQueues.get(key) || Promise.resolve()
  const current = previous.catch(() => {}).then(work)
  writeQueues.set(key, current)
  try { return await current } finally { if (writeQueues.get(key) === current) writeQueues.delete(key) }
}

interface MemoryFileServiceOptions { configDir?: string; cwd?: string; customMemoryDir?: string; autoMemoryDirectory?: string; sources?: MemoryDirectorySources }

export class MemoryFileService {
  private readonly configDir: string
  private readonly cwd: string
  private readonly trustedMemoryDir?: string
  private readonly trustedProjectIds = new Set<string>()
  constructor(options: MemoryFileServiceOptions = {}) {
    this.configDir = options.configDir || getMemoryBaseDir()
    this.cwd = options.cwd || process.cwd()
    this.trustedMemoryDir = resolveMemoryDirectoryOverride({ customDir: options.customMemoryDir, autoMemoryDirectory: options.autoMemoryDirectory, sources: options.sources })
    this.trustedProjectIds.add(this.currentId())
  }
  private currentId(cwd = this.cwd): string { return sanitizeProjectPath(canonicalGitRoot(cwd)) }
  private directory(projectId: string): string {
    if (typeof projectId !== 'string' || !projectId || projectId === '.' || projectId === '..' ||
      /[/\\\x00-\x1f\x7f]/.test(projectId) || Buffer.byteLength(projectId) > 1024) throw new MemoryApiError(400, 'Invalid projectId')
    if (this.trustedMemoryDir && this.trustedProjectIds.has(projectId)) return this.trustedMemoryDir
    return path.join(this.configDir, 'projects', projectId, 'memory')
  }
  private memoryPath(relative: string): string {
    if (typeof relative !== 'string' || !relative || Buffer.byteLength(relative) > 4096 ||
      /[\x00-\x1f\x7f]/.test(relative) || path.isAbsolute(relative) || /^[a-z]:/i.test(relative)) throw new MemoryApiError(400, 'Invalid memory file path')
    const parts = relative.replace(/\\/g, '/').split('/')
    if (parts.some(p => !p || p === '.' || p === '..' || p.includes(':') || Buffer.byteLength(p) > 255) ||
      !relative.endsWith('.md')) throw new MemoryApiError(400, 'Invalid markdown memory file path')
    return parts.join(path.sep)
  }
  private async resolve(projectId: string, relative?: string): Promise<{ dir: string; filePath: string }> {
    const dir = this.directory(projectId)
    const projectsDir = path.join(this.configDir, 'projects')
    if (!(this.trustedMemoryDir && this.trustedProjectIds.has(projectId))) {
      await assertMemoryBoundary(projectsDir, this.configDir)
      await assertMemoryBoundary(dir, projectsDir)
    }
    const filePath = relative === undefined ? dir : path.join(dir, this.memoryPath(relative))
    await assertMemoryBoundary(filePath, dir)
    return { dir, filePath }
  }
  async projects(cwd?: string): Promise<MemoryProject[]> {
    if (cwd !== undefined && (typeof cwd !== 'string' || !cwd || /[\x00-\x1f\x7f]/.test(cwd))) throw new MemoryApiError(400, 'Invalid workspace path')
    const currentId = this.currentId(cwd)
    this.trustedProjectIds.add(currentId)
    const projectsDir = path.join(this.configDir, 'projects')
    let ids: string[] = []
    try { ids = (await fs.readdir(projectsDir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name) } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    if (!ids.includes(currentId)) ids.unshift(currentId)
    const projects: MemoryProject[] = []
    for (const id of ids) {
      try {
        const { dir } = await this.resolve(id)
        const stat = await fs.stat(dir).catch(() => null)
        const files = stat?.isDirectory() ? await this.files(id) : []
        projects.push({ id, label: id === currentId ? path.basename(canonicalGitRoot(cwd || this.cwd)) : id,
          memoryDir: dir, exists: !!stat?.isDirectory(), fileCount: files.length, isCurrent: id === currentId })
      } catch (err) { if (!(err instanceof MemoryApiError && err.status === 403)) throw err }
    }
    return projects.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.label.localeCompare(b.label))
  }
  async files(projectId: string): Promise<MemoryFile[]> {
    const { dir } = await this.resolve(projectId)
    const files: MemoryFile[] = []
    const walk = async (current: string, prefix = ''): Promise<void> => {
      let entries: import('node:fs').Dirent[]
      try { entries = await fs.readdir(current, { withFileTypes: true }) } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
        throw err
      }
      // Reserve a slot for the root index before traversing topic directories.
      // Sorting the result after the cap is applied cannot recover an omitted index.
      entries.sort((a, b) => Number(!prefix && b.name === 'MEMORY.md') - Number(!prefix && a.name === 'MEMORY.md') ||
        Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (files.length >= MAX_MEMORY_FILES) return
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue
        // memory_summary.md 是整合产物(自动再生),不作为可编辑条目展示
        if (!prefix && entry.name === MEMORY_SUMMARY_FILENAME) continue
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name
        const full = path.join(current, entry.name)
        await assertMemoryBoundary(full, dir)
        if (entry.isDirectory()) { await walk(full, relative); continue }
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        const stat = await fs.stat(full)
        let type: string | undefined, description: string | undefined
        if (stat.size <= MAX_MEMORY_FILE_BYTES) {
          try {
            const raw = await fs.readFile(full, 'utf8')
            if (/^---\r?\n/.test(raw)) {
              const item = parseMemoryFile(raw, relative)
              const rawType = raw.match(/^type:\s*(.*?)\s*$/m)?.[1]?.replace(/^['"]|['"]$/g, '')
              type = parseMemoryType(rawType); description = item.description || undefined
            }
          } catch {}
        }
        files.push({ path: relative, name: entry.name, title: relative === 'MEMORY.md' ? 'MEMORY.md' : entry.name.replace(/\.md$/, ''),
          bytes: stat.size, updatedAt: stat.mtime.toISOString(), type, description, isIndex: relative === 'MEMORY.md' })
      }
    }
    await walk(dir)
    return files.sort((a, b) => Number(b.isIndex) - Number(a.isIndex) || a.path.localeCompare(b.path))
  }
  async read(projectId: string, relative: string): Promise<MemoryFileContent> {
    const { filePath } = await this.resolve(projectId, relative)
    let handle: import('node:fs/promises').FileHandle
    try { handle = await fs.open(filePath, 'r') } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new MemoryApiError(404, 'Memory file not found')
      throw err
    }
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.size > MAX_MEMORY_FILE_BYTES) throw new MemoryApiError(400, 'Memory file is too large to edit')
      const content = await handle.readFile('utf8')
      const after = await handle.stat()
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || Buffer.byteLength(content) > MAX_MEMORY_FILE_BYTES) {
        throw new MemoryApiError(409, 'Memory file changed while being read')
      }
      return { path: relative, content, bytes: after.size, updatedAt: after.mtime.toISOString() }
    } finally { await handle.close() }
  }
  async write(input: MemoryWriteInput): Promise<MemoryFileContent> {
    if (!input || typeof input.content !== 'string' || Buffer.byteLength(input.content) > MAX_MEMORY_FILE_BYTES) throw new MemoryApiError(400, 'Memory file content exceeds 512 KB or is invalid')
    const { expectedUpdatedAt: revision, expectedBytes: bytes } = input
    if ((revision === undefined) !== (bytes === undefined) || (revision !== undefined &&
      (typeof revision !== 'string' || !revision || !Number.isSafeInteger(bytes) || bytes! < 0))) throw new MemoryApiError(400, 'File revision requires updatedAt and bytes together')
    const resolved = await this.resolve(input.projectId, input.path)
    return enqueueMemoryWrite(resolved.filePath, async () => {
      const { dir, filePath } = await this.resolve(input.projectId, input.path)
      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
      await assertMemoryBoundary(path.dirname(filePath), dir)
      await assertMemoryBoundary(filePath, dir)
      if (revision !== undefined) {
        const current = await fs.stat(filePath).catch(() => null)
        if (!current || current.mtime.toISOString() !== revision || current.size !== bytes) throw new MemoryApiError(409, 'Memory file changed before it could be saved')
      }
      await atomicMemoryWrite(filePath, input.content)
      const stat = await fs.stat(filePath)
      return { path: input.path, content: input.content, bytes: stat.size, updatedAt: stat.mtime.toISOString() }
    })
  }
}
