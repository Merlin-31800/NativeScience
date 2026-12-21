import * as fs from 'fs'

/**
 * 指令文件（NEXUS.md / AGENTS.md / CLAUDE.md）的发现常量与有界读取。
 * 独立成模块供 ProjectInstructions 与 InstructionResolver 共用，避免循环依赖。
 */

export const CANDIDATE_INSTRUCTION_FILES = [
  'NEXUS.md',
  'AGENTS.md',
  'CLAUDE.md'
]

/**
 * 注入侧上限（nexus 自有，比官方更严）：合并后的指令段截断到 32KB，
 * 防止 prompt 体积失控。与"文件原始大小上限"语义不同，两者独立。
 */
export const MAX_INSTRUCTION_BYTES = 32_768 // 32KB injection cap

/**
 * Claude Code 对齐（官方 memory 文档）：CLAUDE.md 等指令文件的原始大小上限
 * 为 4 MiB，超过则告警并只读取前 4 MiB。
 */
export const MAX_CLAUDE_MD_BYTES = 4 * 1024 * 1024 // 4 MiB raw-file cap

/**
 * Claude Code 对齐：按需加载的单文件字符上限。默认模型窗口 40,000 字符，
 * 1M 上下文窗口模型为 200,000。用于 @import / rules 等按需文件。
 */
export const MAX_ONDEMAND_FILE_CHARS = 40_000
export const MAX_ONDEMAND_FILE_CHARS_LARGE = 200_000

export interface BoundedInstructionRead {
  content: string
  /** 原始文件超过 MAX_CLAUDE_MD_BYTES，内容已按上限截断。 */
  oversize: boolean
}

/**
 * Truncates to at most maxBytes UTF-8 bytes without splitting a multi-byte
 * character (backs off an incomplete trailing sequence).
 */
export function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let end = maxBytes
  // Back off continuation bytes (10xxxxxx) to the start of the sequence.
  while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) end--
  if (end > 0) {
    const lead = buf[end - 1]
    const seqLen =
      (lead & 0x80) === 0 ? 1
        : (lead & 0xe0) === 0xc0 ? 2
          : (lead & 0xf0) === 0xe0 ? 3
            : (lead & 0xf8) === 0xf0 ? 4
              : 1
    // Drop the lead byte too when its sequence would extend past the budget.
    if (end - 1 + seqLen > maxBytes) end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

/** Truncates to at most maxChars code units without splitting a surrogate pair. */
export function truncateToCodePoints(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let cut = text.slice(0, maxChars)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return cut
}

/**
 * 有界读取单个指令文件：先 stat 判大小，超过 4 MiB 只读取前 4 MiB，
 * 避免对畸形大文件做全量读入。
 */
export function readInstructionFileBounded(filePath: string): BoundedInstructionRead | null {
  let size: number
  try {
    size = fs.statSync(filePath).size
  } catch {
    return null
  }
  try {
    if (size > MAX_CLAUDE_MD_BYTES) {
      const handle = fs.openSync(filePath, 'r')
      try {
        const buffer = Buffer.allocUnsafe(MAX_CLAUDE_MD_BYTES)
        const read = fs.readSync(handle, buffer, 0, MAX_CLAUDE_MD_BYTES, 0)
        return { content: buffer.subarray(0, read).toString('utf-8').trim(), oversize: true }
      } finally {
        fs.closeSync(handle)
      }
    }
    return { content: fs.readFileSync(filePath, 'utf-8').trim(), oversize: false }
  } catch {
    return null
  }
}
