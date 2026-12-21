/**
 * 资料库主进程服务:在资料库根目录内提供文件夹/文件的增删改查。
 * 契约对齐 MemoryFileService——
 * - LibraryApiError 携带 HTTP 语义 status(IPC 层包成 {ok,error} 信封);
 * - 相对路径白名单校验 + assertLibraryBoundary(realpath 穿越防护,含 junction 逃逸);
 * - 原子写(同目录临时文件 + rename)+ 按文件串行写队列 + expectedUpdatedAt 乐观并发。
 */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildBlankDocx } from '../../packages/docx-engine'
import { createDocxExclusive } from '../docx/storage'
import {
  type LibraryEntry,
  type LibraryImportResult,
  type LibraryNewFileKind,
  type LibraryTextContent,
  type LibraryWriteInput,
  LIBRARY_TEXT_EXTS,
} from '../../shared/library'

export class LibraryApiError extends Error {
  constructor(public readonly status: number, message: string) { super(message); this.name = 'LibraryApiError' }
}

export const MAX_LIBRARY_TEXT_BYTES = 1024 * 1024
export const MAX_LIBRARY_LIST_ENTRIES = 5000
export const NEW_FILE_KINDS: readonly LibraryNewFileKind[] = ['word', 'markdown', 'text']

function inside(target: string, base: string): boolean {
  const rel = path.relative(base, target)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)
}

/** Windows 删除挂起/杀软索引窗口内的瞬态锁(同 atomic-write.ts 先例):短重试后仍失败才定性 */
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const FS_RETRY_ATTEMPTS = 5
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function lstatWithRetry(target: string): Promise<import('node:fs').Stats> {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.lstat(target) } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (TRANSIENT_FS_CODES.has(code) && attempt < FS_RETRY_ATTEMPTS) {
        await sleep(20 * (attempt + 1))
        continue
      }
      throw err
    }
  }
}
async function realpathWithRetry(target: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.realpath(target) } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (TRANSIENT_FS_CODES.has(code) && attempt < FS_RETRY_ATTEMPTS) {
        await sleep(20 * (attempt + 1))
        continue
      }
      throw err
    }
  }
}

/** 校验最近已存在的祖先,防 mkdir/rename 跟随逃逸的 junction(同 memory 实现语义)。 */
export async function assertLibraryBoundary(target: string, base: string): Promise<void> {
  if (!inside(path.resolve(target), path.resolve(base))) throw new LibraryApiError(403, 'Path escapes library directory')
  let baseProbe = path.resolve(base)
  const missingBase: string[] = []
  for (;;) {
    try { await lstatWithRetry(baseProbe); break } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      missingBase.unshift(path.basename(baseProbe)); baseProbe = path.dirname(baseProbe)
    }
  }
  const realBase = path.join(await realpathWithRetry(baseProbe), ...missingBase)
  // 目标在 lstat 成功后、realpath 前被并发删除(ENOENT):整段重走一次,按"最近存在祖先"继续判定
  let realTarget: string | null = null
  for (let attempt = 0; ; attempt++) {
    const suffix: string[] = []
    let probe = path.resolve(target)
    try {
      for (;;) {
        try { await lstatWithRetry(probe); break } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
          suffix.unshift(path.basename(probe)); probe = path.dirname(probe)
        }
      }
      realTarget = path.join(await realpathWithRetry(probe), ...suffix)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && attempt < 2) continue
      throw err
    }
  }
  if (!inside(realTarget, realBase)) {
    throw new LibraryApiError(403, 'Path escapes library directory')
  }
}

export async function atomicLibraryWrite(filePath: string, data: string | Buffer): Promise<void> {
  const temp = path.join(path.dirname(filePath), `.nexus-write-${randomUUID()}.tmp`)
  try {
    const handle = await fs.open(temp, 'wx', 0o600)
    try { await handle.writeFile(data, 'utf8'); await handle.sync() } finally { await handle.close() }
    // 绝不回退原地写:rename 失败必须保留原文件
    await fs.rename(temp, filePath)
  } finally { await fs.unlink(temp).catch(() => {}) }
}

const writeQueues = new Map<string, Promise<unknown>>()
function normalizeWriteKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
export async function enqueueLibraryWrite<T>(filePath: string, work: () => Promise<T>): Promise<T> {
  const key = normalizeWriteKey(filePath)
  const previous = writeQueues.get(key) || Promise.resolve()
  const current = previous.catch(() => {}).then(work)
  writeQueues.set(key, current)
  try { return await current } finally { if (writeQueues.get(key) === current) writeQueues.delete(key) }
}

/** 相对路径校验:仅允许 '/' 分隔、无 '.'/'..'/反斜杠/盘符/控制字符/尾随点号的相对路径;'' 表示根。
 *  长度按 UTF-16 字符计(NTFS 段限 255 字符——按字节计会误杀 ~86 个汉字的合法中文名)。 */
function exceedsComponentLimit(name: string): boolean {
  return (process.platform === 'win32' ? name.length : Buffer.byteLength(name)) > 255
}

function validateRelPath(relative: string): string[] {
  if (relative === undefined || relative === null) throw new LibraryApiError(400, '缺少资料库路径')
  if (typeof relative !== 'string') throw new LibraryApiError(400, 'Invalid library path')
  if (relative === '') return []
  if ([...relative].length > 1024 || /[\x00-\x1f\x7f]/.test(relative) ||
      path.isAbsolute(relative) || /^[a-z]:/i.test(relative) || relative.includes('\\'))
    throw new LibraryApiError(400, 'Invalid library path')
  const parts = relative.split('/')
  if (parts.some(p => !p || p === '.' || p === '..' || p.startsWith('.') || p.includes(':') ||
      exceedsComponentLimit(p) || p.endsWith('.')))
    throw new LibraryApiError(400, 'Invalid library path')
  return parts
}

/** Windows 保留设备名(CON/PRN/AUX/NUL/COM1-9/LPT1-9,含带扩展名形态)——创建会得到原生怪异错误,提前 400 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

/** 条目名校验:非空、非点开头/结尾、不含路径分隔符与 Windows 保留字符、非保留设备名 */
function validateName(name: string): string {
  if (typeof name !== 'string') throw new LibraryApiError(400, 'Invalid entry name')
  const trimmed = name.trim()
  if (exceedsComponentLimit(trimmed)) throw new LibraryApiError(400, '名称超过文件系统长度限制')
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.startsWith('.') || trimmed.endsWith('.') ||
      WINDOWS_RESERVED.test(trimmed) ||
      /[\x00-\x1f\x7f\\/:*?"<>|]/.test(trimmed) || [...trimmed].length > 255)
    throw new LibraryApiError(400, '名称不能为空,且不能包含 \\ / : * ? " < > | 等字符、以点开头/结尾或使用系统保留名')
  return trimmed
}

export function libraryParentDir(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx < 0 ? '' : relPath.slice(0, idx)
}

interface LibraryServiceOptions {
  rootDir: string
}

export class LibraryService {
  private readonly rootDir: string
  constructor(options: LibraryServiceOptions) {
    if (!options || typeof options.rootDir !== 'string' || !options.rootDir)
      throw new LibraryApiError(500, '资料库根目录未配置')
    this.rootDir = path.resolve(options.rootDir)
  }
  get root(): string { return this.rootDir }

  private toAbs(relative: string): string {
    const parts = validateRelPath(relative)
    return parts.length ? path.join(this.rootDir, ...parts) : this.rootDir
  }
  private async secure(relative: string): Promise<string> {
    const abs = this.toAbs(relative)
    await assertLibraryBoundary(abs, this.rootDir)
    return abs
  }
  private joinRel(dir: string, name: string): string {
    return dir ? `${dir}/${name}` : name
  }
  private async entryAt(full: string, relative: string): Promise<LibraryEntry> {
    const stat = await fs.stat(full)
    const isDir = stat.isDirectory()
    return {
      path: relative,
      name: relative.split('/').pop() ?? relative,
      kind: isDir ? 'folder' : 'file',
      ext: isDir ? '' : path.extname(full).slice(1).toLowerCase(),
      bytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
      createdAt: stat.birthtime && !Number.isNaN(stat.birthtime.getTime())
        ? stat.birthtime.toISOString()
        : stat.mtime.toISOString(),
    }
  }
  private async requireDir(dirAbs: string, dir: string): Promise<void> {
    let stat = await fs.stat(dirAbs).catch(() => null)
    // 根目录缺失时惰性创建(list 同款语义),保证首次新建/导入即可用
    if (!stat && dir === '') {
      await fs.mkdir(dirAbs, { recursive: true })
      stat = await fs.stat(dirAbs)
    }
    if (!stat) throw new LibraryApiError(404, `文件夹不存在: ${dir || '/'}`)
    if (!stat.isDirectory()) throw new LibraryApiError(400, '目标路径不是文件夹')
  }
  /** 目标已存在时自动改为「名字 (2)」「名字 (3)」…;扩展名保持在末尾 */
  private async uniqueName(dirAbs: string, name: string): Promise<string> {
    const ext = path.extname(name)
    const stem = ext ? name.slice(0, -ext.length) : name
    let candidate = name
    for (let i = 2; ; i++) {
      if (!(await fs.stat(path.join(dirAbs, candidate)).catch(() => null))) return candidate
      if (i > 200) throw new LibraryApiError(409, '同名条目过多,请手动重命名')
      candidate = validateName(`${stem} (${i})${ext}`)
    }
  }

  /** 单层列表:文件夹在前、名称升序;隐藏条目与原子写临时文件不出现;根目录不存在时惰性创建。 */
  async list(dir = ''): Promise<LibraryEntry[]> {
    const abs = await this.secure(dir)
    let stat = await fs.stat(abs).catch(() => null)
    if (!stat && dir === '') {
      await fs.mkdir(abs, { recursive: true })
      stat = await fs.stat(abs)
    }
    if (!stat) throw new LibraryApiError(404, `文件夹不存在: ${dir}`)
    if (!stat.isDirectory()) throw new LibraryApiError(400, '目标路径不是文件夹')
    const dirents = await fs.readdir(abs, { withFileTypes: true })
    const entries: LibraryEntry[] = []
    for (const d of dirents) {
      if (entries.length >= MAX_LIBRARY_LIST_ENTRIES) break
      if (d.name.startsWith('.')) continue
      if (!d.isDirectory() && !d.isFile()) continue // 符号链接等不入列表
      const full = path.join(abs, d.name)
      await assertLibraryBoundary(full, this.rootDir)
      entries.push(await this.entryAt(full, this.joinRel(dir, d.name)))
    }
    return entries.sort((a, b) =>
      Number(a.kind !== 'folder') - Number(b.kind !== 'folder') || a.name.localeCompare(b.name, 'zh-Hans-CN'))
  }

  async createFolder(dir: string, name: string): Promise<LibraryEntry> {
    const dirAbs = await this.secure(dir)
    await this.requireDir(dirAbs, dir)
    const validated = validateName(name)
    let full = ''
    let finalName = ''
    // uniqueName 检查与 mkdir 之间有并发窗口:同名并发创建捕获 EEXIST 后换名重试
    for (let attempt = 0; ; attempt++) {
      const candidate = await this.uniqueName(dirAbs, validated)
      const target = path.join(dirAbs, candidate)
      await assertLibraryBoundary(target, this.rootDir)
      try {
        await fs.mkdir(target)
        finalName = candidate
        full = target
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 3) throw err
      }
    }
    return this.entryAt(full, this.joinRel(dir, finalName))
  }

  /**
   * 新建文件:内容按扩展名决定——.docx 生成合法空白 Word 文档,
   * .md/.markdown 写入「# 标题」模板,其余写空文本。重名自动加 (2)。
   */
  async createFile(dir: string, name: string, kind: LibraryNewFileKind): Promise<LibraryEntry> {
    if (!NEW_FILE_KINDS.includes(kind)) throw new LibraryApiError(400, `Unknown file kind: ${String(kind)}`)
    const dirAbs = await this.secure(dir)
    await this.requireDir(dirAbs, dir)
    const validated = validateName(name)
    // 以"意图名"为队列 key:并发同名创建串行化,后到者在临界区内看到前者 → 自动 (2),
    // 否则两个同名创建都会拿到原名、第二个的原子 rename 直接覆盖第一个
    const full = await enqueueLibraryWrite(path.join(dirAbs, validated), async () => {
      const finalName = await this.uniqueName(dirAbs, validated)
      const target = path.join(dirAbs, finalName)
      await assertLibraryBoundary(target, this.rootDir)
      const ext = path.extname(finalName).slice(1).toLowerCase()
      if (ext === 'docx') {
        const uint8 = await buildBlankDocx()
        await createDocxExclusive(target, uint8, this.rootDir)
      } else if (ext === 'md' || ext === 'markdown') {
        const stem = path.basename(finalName, path.extname(finalName))
        await atomicLibraryWrite(target, `# ${stem}\n`)
      } else {
        await atomicLibraryWrite(target, '')
      }
      return target
    })
    return this.entryAt(full, this.joinRel(dir, path.basename(full)))
  }

  /** 读取文本文件(≤1MB,扩展名白名单内);docx 等二进制请走 word 编辑器链路。 */
  async read(relPath: string): Promise<LibraryTextContent> {
    if (typeof relPath !== 'string' || !relPath) throw new LibraryApiError(400, '缺少文件路径')
    const ext = path.extname(relPath).slice(1).toLowerCase()
    if (!LIBRARY_TEXT_EXTS.has(ext)) throw new LibraryApiError(400, '该文件类型不支持以文本读取')
    const full = await this.secure(relPath)
    const stat = await fs.stat(full).catch(() => null)
    if (!stat) throw new LibraryApiError(404, '文件不存在')
    if (!stat.isFile()) throw new LibraryApiError(400, '路径不是文件')
    if (stat.size > MAX_LIBRARY_TEXT_BYTES) throw new LibraryApiError(400, '文件超过 1 MB,无法在应用内编辑')
    const content = await fs.readFile(full, 'utf8')
    return { path: relPath, content, bytes: stat.size, updatedAt: stat.mtime.toISOString() }
  }

  async write(input: LibraryWriteInput): Promise<LibraryTextContent> {
    if (!input || typeof input.path !== 'string' || !input.path || typeof input.content !== 'string')
      throw new LibraryApiError(400, 'Invalid write input')
    if (Buffer.byteLength(input.content) > MAX_LIBRARY_TEXT_BYTES)
      throw new LibraryApiError(400, '内容超过 1 MB 限制')
    // 乐观并发因子成对出现(对齐 MemoryFileService:updatedAt+bytes 一起传一起比)
    const { expectedUpdatedAt: revision, expectedBytes: bytes } = input
    if ((revision === undefined) !== (bytes === undefined) || (revision !== undefined &&
      (typeof revision !== 'string' || !revision || !Number.isSafeInteger(bytes) || bytes! < 0)))
      throw new LibraryApiError(400, '文件版本校验需要 updatedAt 与 bytes 成对提供')
    const relPath = input.path
    const ext = path.extname(relPath).slice(1).toLowerCase()
    if (!LIBRARY_TEXT_EXTS.has(ext)) throw new LibraryApiError(400, '仅支持编辑文本类文件')
    // 词法校验在队外;fs 级边界校验移入队列临界区——与同 key 的 delete/rename/move 完全串行,
    // 根治"边界探测与并发删除竞态"(Windows 删除挂起窗口 lstat/realpath 抛 EPERM/ENOENT)
    const full = this.toAbs(relPath)
    return enqueueLibraryWrite(full, async () => {
      await assertLibraryBoundary(full, this.rootDir)
      const current = await fs.stat(full).catch(() => null)
      if (!current?.isFile()) throw new LibraryApiError(404, '文件不存在')
      if (revision !== undefined &&
        (current.mtime.toISOString() !== revision || current.size !== bytes))
        throw new LibraryApiError(409, '文件已被其他修改更新,请刷新后再试')
      await atomicLibraryWrite(full, input.content)
      const after = await fs.stat(full)
      return { path: relPath, content: input.content, bytes: after.size, updatedAt: after.mtime.toISOString() }
    })
  }

  async rename(relPath: string, newName: string): Promise<LibraryEntry> {
    if (typeof relPath !== 'string' || !relPath) throw new LibraryApiError(400, '缺少路径')
    const name = validateName(newName)
    const full = this.toAbs(relPath)
    const dir = libraryParentDir(relPath)
    // 在源 key 上与 write/delete/move 互斥:防止"删除后又复活/改名中被并发写覆盖";
    // fs 级边界校验在队列内执行(同 write 的竞态注记)
    return enqueueLibraryWrite(full, async () => {
      await assertLibraryBoundary(full, this.rootDir)
      const stat = await fs.stat(full).catch(() => null)
      if (!stat) throw new LibraryApiError(404, '条目不存在')
      const target = path.join(path.dirname(full), name)
      if (path.resolve(target) === path.resolve(full)) return this.entryAt(full, relPath)
      // 大小写不变文件系统上 stat 命中大小写不同的同名文件——纯大小写改名是合法操作,跳过 409
      const onlyCaseDiffers = process.platform === 'win32' && target.toLowerCase() === full.toLowerCase()
      if (!onlyCaseDiffers && await fs.stat(target).catch(() => null))
        throw new LibraryApiError(409, '同名条目已存在')
      await assertLibraryBoundary(target, this.rootDir)
      await fs.rename(full, target)
      return this.entryAt(target, this.joinRel(dir, name))
    })
  }

  async move(relPath: string, toDir: string): Promise<LibraryEntry> {
    if (typeof relPath !== 'string' || !relPath) throw new LibraryApiError(400, '缺少路径')
    if (typeof toDir !== 'string') throw new LibraryApiError(400, '缺少目标文件夹')
    const full = this.toAbs(relPath)
    const toDirAbs = await this.secure(toDir)
    // 源 key 串行(同 write 竞态注记);目标文件夹校验在队列内重验,防移动瞬间目标被删
    return enqueueLibraryWrite(full, async () => {
      await assertLibraryBoundary(full, this.rootDir)
      const stat = await fs.stat(full).catch(() => null)
      if (!stat) throw new LibraryApiError(404, '条目不存在')
      await this.requireDir(toDirAbs, toDir)
      if (stat.isDirectory() && inside(toDirAbs, full))
        throw new LibraryApiError(400, '不能把文件夹移动到它自身内部')
      const name = path.basename(full)
      const target = path.join(toDirAbs, name)
      if (path.resolve(target) === path.resolve(full)) return this.entryAt(full, relPath)
      if (await fs.stat(target).catch(() => null)) throw new LibraryApiError(409, '目标位置已有同名条目')
      await assertLibraryBoundary(target, this.rootDir)
      await fs.rename(full, target)
      return this.entryAt(target, this.joinRel(toDir, name))
    })
  }

  /** 永久删除(IPC 层优先走系统回收站;本方法在源 key 上与 write/rename/move 互斥)。 */
  async deleteEntry(relPath: string): Promise<void> {
    if (typeof relPath !== 'string' || !relPath) throw new LibraryApiError(400, '缺少路径')
    const full = this.toAbs(relPath)
    if (path.resolve(full) === path.resolve(this.rootDir)) throw new LibraryApiError(400, '不能删除资料库根目录')
    await enqueueLibraryWrite(full, async () => {
      await assertLibraryBoundary(full, this.rootDir)
      const stat = await fs.stat(full).catch(() => null)
      if (!stat) throw new LibraryApiError(404, '条目不存在')
      await fs.rm(full, { recursive: true })
    })
  }

  /**
   * 把外部绝对路径文件复制入库(仅由主进程的导入对话框调用,renderer 不接触绝对路径)。
   * 目录、缺失文件、点开头文件跳过并在 skipped 中返回名字。
   */
  async importFiles(dir: string, sources: unknown): Promise<LibraryImportResult> {
    if (!Array.isArray(sources)) throw new LibraryApiError(400, 'Invalid import sources')
    const dirAbs = await this.secure(dir)
    await this.requireDir(dirAbs, dir)
    const imported: LibraryEntry[] = []
    const skipped: string[] = []
    const list = sources.slice(0, 200)
    // 超出单次上限(200)的源不静默截断,名字进 skipped 由 renderer 提示
    for (const source of sources.slice(200)) {
      skipped.push(typeof source === 'string' ? path.basename(source) : String(source))
    }
    for (const source of list) {
      const label = typeof source === 'string' ? path.basename(source) : String(source)
      try {
        if (typeof source !== 'string' || !path.isAbsolute(source) || path.resolve(source) === path.resolve(this.rootDir))
          throw new LibraryApiError(400, 'invalid source')
        const stat = await fs.stat(source)
        if (!stat.isFile()) throw new LibraryApiError(400, 'not a file')
        if (!label || label.startsWith('.')) throw new LibraryApiError(400, 'hidden name')
        const finalName = await this.uniqueName(dirAbs, label)
        const target = path.join(dirAbs, finalName)
        await assertLibraryBoundary(target, this.rootDir)
        await fs.copyFile(source, target)
        imported.push(await this.entryAt(target, this.joinRel(dir, finalName)))
      } catch (err) {
        if (err instanceof LibraryApiError && err.status === 409) throw err
        skipped.push(label)
      }
    }
    return { imported, skipped }
  }

  /** 库内相对路径 → 绝对路径(用于回收站/资源管理器定位/Word 编辑器打开)。 */
  async absolutePath(relPath: string): Promise<string> {
    if (typeof relPath !== 'string' || !relPath) throw new LibraryApiError(400, '缺少路径')
    const full = await this.secure(relPath)
    const stat = await fs.stat(full).catch(() => null)
    if (!stat) throw new LibraryApiError(404, '条目不存在')
    return full
  }
}
