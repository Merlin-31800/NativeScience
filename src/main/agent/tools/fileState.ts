import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'

/**
 * R7 read-before-write 状态机（1:1 cc readFileState 语义，数据安全级）：
 * Read 成功后记录 mtime/size（整文件读额外记录内容哈希）；Write/Edit
 * 对已存在文件执行前必须有记录且未漂移——防止模型盲写覆盖用户/linter 的并发修改。
 *
 * 陈旧判定（对齐 ZCode read-file-state.ts:51-67 + write.ts:306-337，P0-2 修复）：
 * - 整文件读（有内容哈希）：逐字节内容比对，任意方向的 mtime 漂移/同尺寸快改都能
 *   精确判定（内容一致即放行——mtime 回落不误报；内容变化即拒绝——2 秒内快改不漏检）。
 * - 范围读（无哈希）：mtime 取整毫秒后仅认"前进"方向 + size 变化——回落/同毫秒
 *   漂移不误报（旧实现 ±2s 双向容差两个方向都会判错）。
 */

interface FileReadRecord {
  /** 读取时 mtime（已 floor 到整毫秒） */
  mtimeMs: number
  /** 读取时文件字节数（范围读启发式判定用） */
  size?: number
  /** 整文件读的内容 sha256（严格整读豁免/精确判定用） */
  contentHash?: string
  /** 部分视图（token 截断初读）：模型未看过全文，不满足 read-before-write（ZCode isPartialView 语义） */
  partialView?: boolean
}

const fileStates = new Map<string, FileReadRecord>()

/**
 * file_unchanged 去重缓存（对齐 ZCode handlers/read.ts:186-198）：同 (path, offset, limit)
 * 视图的重复 Read，若 mtime（取整毫秒）与 size 均未变且非部分视图，直接短路返回 stub。
 */
interface ReadViewRecord {
  mtimeMs: number
  size: number
}
const readViewCache = new Map<string, ReadViewRecord>()

function readViewKey(fullPath: string, offset: number, limit: number | undefined): string {
  return `${stateKey(fullPath)}|${offset}|${limit ?? ''}`
}

/** 记录一次成功的读视图（部分视图不进缓存——截断内容不可作为"已看过"依据） */
export function recordReadView(
  fullPath: string,
  offset: number,
  limit: number | undefined,
  mtimeMs: number,
  size: number,
  isPartialView = false
): void {
  if (isPartialView) return
  readViewCache.set(readViewKey(fullPath, offset, limit), {
    mtimeMs: Math.floor(mtimeMs),
    size,
  })
}

/** 同视图且 mtime/size 未变 → 上次结果仍有效（可短路返回 Wasted call stub） */
export function isUnchangedRead(
  fullPath: string,
  offset: number,
  limit: number | undefined,
  mtimeMs: number,
  size: number
): boolean {
  const rec = readViewCache.get(readViewKey(fullPath, offset, limit))
  if (!rec) return false
  return rec.mtimeMs === Math.floor(mtimeMs) && rec.size === size
}

/** 归一键：Windows 大小写不敏感盘符上的路径统一小写 */
function stateKey(fullPath: string): string {
  return process.platform === 'win32' ? path.resolve(fullPath).toLowerCase() : path.resolve(fullPath)
}

/** 对原始字节（或字符串的 utf-8 字节）计算 sha256——无效 utf-8 的替换符不产生碰撞面 */
export function hashFileContent(content: string | Buffer): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

export function recordFileRead(
  fullPath: string,
  mtimeMs: number,
  extra?: { size?: number; contentHash?: string; partialView?: boolean }
): void {
  fileStates.set(stateKey(fullPath), {
    mtimeMs: Math.floor(mtimeMs),
    size: extra?.size,
    contentHash: extra?.contentHash,
    partialView: extra?.partialView,
  })
}

export function peekFileReadRecord(fullPath: string): FileReadRecord | undefined {
  return fileStates.get(stateKey(fullPath))
}

/**
 * cc FileEditTool error 6/7 文案（模型可自救：先 Read 再写）。
 * currentStats 需来自写前 fs.stat；有哈希记录时会读取当前内容做精确比对。
 */
export async function assertReadBeforeWrite(
  fullPath: string,
  exists: boolean,
  currentStats?: { mtimeMs?: number; size?: number }
): Promise<void> {
  if (!exists) return // 新建文件无需 read-first
  const record = fileStates.get(stateKey(fullPath))
  if (!record || record.partialView) {
    // 无记录，或最近一次是部分视图（模型未看过全文）——都要求先完整/范围读
    throw new Error(
      'File has not been read yet. Read it first before writing to it (use the Read tool).'
    )
  }

  let changed: boolean
  if (record.contentHash !== undefined) {
    // 严格整读：内容级精确判定（对原始字节取哈希，无效 utf-8 替换符不碰撞）
    const current = await fs.promises.readFile(fullPath)
    changed = hashFileContent(current) !== record.contentHash
  } else {
    // 范围读启发式：仅认 mtime 前进（floor 整毫秒）或 size 变化
    const curMs =
      currentStats?.mtimeMs === undefined ? undefined : Math.floor(currentStats.mtimeMs)
    changed =
      (currentStats?.size !== undefined && record.size !== undefined
        ? currentStats.size !== record.size
        : false) || (curMs !== undefined ? curMs > record.mtimeMs : false)
  }

  if (changed) {
    throw new Error(
      'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.'
    )
  }
}

/** 测试/清理钩子 */
export function clearFileStates(): void {
  fileStates.clear()
  readViewCache.clear()
}

/**
 * cc findSimilarFile/suggestPathUnderCwd 简化版：同目录下找"仅大小写/
 * 扩展名不同"或前缀相近的文件名，供 ENOENT 错误文案给出 Did you mean。
 */
export async function findSimilarFile(fullPath: string): Promise<string | null> {
  const dir = path.dirname(fullPath)
  const base = path.basename(fullPath)
  let entries: string[]
  try {
    entries = await fs.promises.readdir(dir)
  } catch {
    return null
  }
  const baseLower = base.toLowerCase()
  const stem = base.replace(/\.[^.]+$/, '')
  const stemLower = stem.toLowerCase()
  let best: string | null = null
  for (const entry of entries) {
    if (entry === base) continue
    const entryLower = entry.toLowerCase()
    const sameStem = entryLower.startsWith(stemLower) && stemLower.length >= 3
    const caseOnly = entryLower === baseLower
    if (caseOnly || sameStem) {
      best = entry
      break
    }
  }
  return best
}
