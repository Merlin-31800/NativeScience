/**
 * 资料库(本地文档库)共享契约:
 * renderer ↔ preload ↔ main 之间的 DTO 与错误编解码,模式对齐 shared/memory.ts。
 * 相对路径一律用 '/' 分隔、以资料库根目录为基准('' 即根目录)。
 */

export type LibraryEntryKind = 'file' | 'folder'

export interface LibraryEntry {
  /** 相对资料库根的路径('' 为根;条目永远非空) */
  path: string
  /** 条目名(文件含扩展名) */
  name: string
  kind: LibraryEntryKind
  /** 小写扩展名(无点);文件夹为 '' */
  ext: string
  bytes: number
  updatedAt: string
  createdAt: string
}

export type LibraryNewFileKind = 'word' | 'markdown' | 'text'

/** 可在应用内以文本读写的扩展名(小写、无点);read/write 以此为白名单 */
export const LIBRARY_TEXT_EXTS: ReadonlySet<string> = new Set([
  'md', 'markdown', 'txt', 'log', 'json', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'ini',
  'xml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'sh', 'bat', 'ps1'
])

export function isLibraryTextExt(ext: string): boolean {
  return LIBRARY_TEXT_EXTS.has(ext.toLowerCase())
}

export interface LibraryTextContent {
  path: string
  content: string
  bytes: number
  updatedAt: string
}

export interface LibraryWriteInput {
  path: string
  content: string
  /** 乐观并发:与文件当前 mtime 不一致时 409(memory 契约同款) */
  expectedUpdatedAt?: string
  /** 乐观并发第二因子:与 expectedUpdatedAt 必须成对出现、与当前 size 同比(memory 契约同款,
   *  防 ISO 毫秒精度在同毫秒内不同大小的外部写入漏检) */
  expectedBytes?: number
}

export interface LibraryImportResult {
  imported: LibraryEntry[]
  skipped: string[]
}

// Electron contextBridge 只复制 Error.message、丢弃自定义字段:
// 把 status 编进 message 前缀,renderer 侧再还原(见 shared/memory.ts 同款注释)。
export function encodeLibraryApiError(status: number, message: string): string {
  return `[NEXUS_LIBRARY_STATUS:${status}] ${message}`
}
export function decodeLibraryApiError(error: unknown): Error & { status?: number } {
  const original = error as Error & { status?: number }
  const message = original?.message ?? String(error)
  const match = message.match(/\[NEXUS_LIBRARY_STATUS:(\d{3})\] ([\s\S]*)/)
  return match ? Object.assign(new Error(match[2]), { status: Number(match[1]) }) : original
}
