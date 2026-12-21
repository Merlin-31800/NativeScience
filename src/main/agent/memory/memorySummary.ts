import * as fs from 'fs'
import * as path from 'path'
import { MEMORY_SUMMARY_FILENAME } from './paths'
import { estimateTokens } from './ContextCompactor'
import { assertMemoryBoundary, atomicMemoryWrite, enqueueMemoryWrite } from './MemoryFileService'

/** Codex consolidation_v2.md: "comfortably under 10,000 UTF-8 bytes". */
export const MEMORY_SUMMARY_MAX_BYTES = 10_000
/** Codex ext/memories/src/prompts.rs 摘要注入 token 上限。 */
export const MEMORY_SUMMARY_MAX_TOKENS = 2_500

export interface MemorySummaryContent {
  content: string
  truncated: boolean
  /** mtimeMs:size，供 MemoryManager promptCache 复合 revision 用。 */
  revision: string
}

export function memorySummaryPath(memoryDir: string): string {
  return path.join(memoryDir, MEMORY_SUMMARY_FILENAME)
}

/** Largest prefix of text that fits maxBytes without splitting a UTF-8 character. */
function byteSafeSlice(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  return text.slice(0, lo)
}

/**
 * Truncates summary content to BOTH the byte and token caps, cutting only at
 * line boundaries (falls back to a byte-safe cut inside a single oversized
 * line). Mirrors Codex's bounded-injection guarantee: the injected summary can
 * never grow the system prompt beyond the budget regardless of file size.
 */
export function truncateMemorySummary(raw: string): { content: string; truncated: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) return { content: '', truncated: false }
  if (
    Buffer.byteLength(trimmed, 'utf8') <= MEMORY_SUMMARY_MAX_BYTES &&
    estimateTokens(trimmed) <= MEMORY_SUMMARY_MAX_TOKENS
  ) {
    return { content: trimmed, truncated: false }
  }

  let acc = ''
  for (const line of trimmed.split('\n')) {
    const candidate = acc ? `${acc}\n${line}` : line
    if (
      Buffer.byteLength(candidate, 'utf8') > MEMORY_SUMMARY_MAX_BYTES ||
      estimateTokens(candidate) > MEMORY_SUMMARY_MAX_TOKENS
    ) {
      // Single line larger than the whole budget: byte-safe cut inside the line.
      if (!acc) {
        const budget = Math.min(
          MEMORY_SUMMARY_MAX_BYTES,
          // Token cap in bytes is unknown for mixed scripts; iterate down from
          // the byte cap until the token estimate also fits.
          byteSafeSlice(line, MEMORY_SUMMARY_MAX_BYTES).length
        )
        let cut = byteSafeSlice(line, budget)
        while (cut && estimateTokens(cut) > MEMORY_SUMMARY_MAX_TOKENS) {
          cut = cut.slice(0, Math.floor(cut.length / 2))
        }
        return { content: cut, truncated: true }
      }
      return { content: acc, truncated: true }
    }
    acc = candidate
  }
  return { content: acc, truncated: false }
}

/**
 * Reads the bounded summary for injection. Returns null when the file is
 * missing or empty — callers fall back to the legacy full-index injection.
 */
export function readMemorySummary(memoryDir: string): MemorySummaryContent | null {
  const filePath = memorySummaryPath(memoryDir)
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
    if (!stat.isFile()) return null
  } catch {
    return null
  }
  let raw: string
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
  const { content, truncated } = truncateMemorySummary(raw)
  if (!content) return null
  return { content, truncated, revision: `${stat.mtimeMs}:${stat.size}` }
}

/**
 * Persists the consolidated summary. Enforces the byte cap at write time so a
 * runaway consolidation agent cannot blow the injection budget; callers decide
 * how to surface the rejection.
 */
export async function writeMemorySummary(memoryDir: string, content: string): Promise<void> {
  const trimmed = content.trim()
  const bytes = Buffer.byteLength(trimmed, 'utf8')
  if (bytes > MEMORY_SUMMARY_MAX_BYTES) {
    throw new Error(
      `memory_summary.md exceeds ${MEMORY_SUMMARY_MAX_BYTES} bytes (${bytes}); consolidate before writing`
    )
  }
  const filePath = memorySummaryPath(memoryDir)
  await assertMemoryBoundary(filePath, memoryDir)
  await enqueueMemoryWrite(filePath, () => atomicMemoryWrite(filePath, `${trimmed}\n`))
}
