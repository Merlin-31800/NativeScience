import fs from 'fs/promises'
import path from 'path'
import { createHash } from 'node:crypto'
import type { ToolContentBlock } from '@shared/types'

// Default UTF-8 byte threshold for tool result persistence (legacy field name retained)
export const DEFAULT_MAX_RESULT_SIZE_CHARS = 50_000

// Preview size in bytes/characters for the reference message
export const PREVIEW_SIZE_BYTES = 2_000

// XML tags used to wrap persisted output messages (1:1 with Claude Code)
export const PERSISTED_OUTPUT_TAG = '<persisted-output>'
export const PERSISTED_OUTPUT_CLOSING_TAG = '</persisted-output>'
export const TOOL_RESULTS_SUBDIR = 'tool-results'
export const SESSION_ARTIFACTS_SUBDIR = 'sessions'

/** Keep artifact paths inside the workspace even when a remote caller supplies a session id. */
export function safeSessionId(sessionId?: string): string | undefined {
  if (!sessionId) return undefined
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 200)
  if (!safe) return undefined
  if (safe === sessionId && sessionId.length <= 200) return safe
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
  return `${safe.slice(0, 180)}-${digest}`
}

export function getSessionArtifactsDir(workspaceRoot: string, sessionId?: string): string {
  const safe = safeSessionId(sessionId)
  if (!safe) return path.join(workspaceRoot, '.nexus', 'temp')
  return path.join(workspaceRoot, '.nexus', SESSION_ARTIFACTS_SUBDIR, safe)
}

export interface PersistedToolResult {
  filepath: string
  originalSize: number
  isJson: boolean
  preview: string
  hasMore: boolean
}

export interface ProcessToolResultOptions {
  workspaceRoot: string
  sessionId?: string
  maxResultSizeChars?: number
}

export function formatFileSize(charsOrBytes: number): string {
  if (charsOrBytes < 1024) {
    return `${charsOrBytes} B`
  } else if (charsOrBytes < 1024 * 1024) {
    return `${(charsOrBytes / 1024).toFixed(1)} KB`
  }
  return `${(charsOrBytes / (1024 * 1024)).toFixed(1)} MB`
}

export function getToolResultsDir(workspaceRoot: string, sessionId?: string): string {
  return path.join(getSessionArtifactsDir(workspaceRoot, sessionId), TOOL_RESULTS_SUBDIR)
}

export async function removeSessionArtifacts(workspaceRoot: string, sessionId: string): Promise<void> {
  const safe = safeSessionId(sessionId)
  if (!safe || !workspaceRoot || !path.isAbsolute(workspaceRoot)) return
  const root = path.resolve(workspaceRoot)
  const target = path.resolve(getSessionArtifactsDir(root, safe))
  if (!target.startsWith(`${root}${path.sep}`)) throw new Error('Session artifact path escaped workspace')
  await fs.rm(target, { recursive: true, force: true })
}

export async function ensureToolResultsDir(dir: string): Promise<void> {
  try {
    await fs.mkdir(dir, { recursive: true })
  } catch (err: any) {
    if (err.code !== 'EEXIST') {
      throw err
    }
  }
}

function truncateMiddleUtf8(content: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.byteLength <= maxBytes) return { text: content, truncated: false }
  const chars = Array.from(content)
  const leftBudget = Math.floor(maxBytes / 2)
  const rightBudget = maxBytes - leftBudget
  let leftBytes = 0
  let leftCount = 0
  while (leftCount < chars.length) {
    const nextBytes = Buffer.byteLength(chars[leftCount], 'utf8')
    if (leftBytes + nextBytes > leftBudget) break
    leftBytes += nextBytes
    leftCount++
  }
  let rightBytes = 0
  let rightCount = 0
  while (rightCount < chars.length - leftCount) {
    const next = chars.length - 1 - rightCount
    const nextBytes = Buffer.byteLength(chars[next], 'utf8')
    if (rightBytes + nextBytes > rightBudget) break
    rightBytes += nextBytes
    rightCount++
  }
  const removedChars = chars.length - leftCount - rightCount
  const preview = `${chars.slice(0, leftCount).join('')}…${removedChars} chars truncated…${chars.slice(chars.length - rightCount).join('')}`
  return { text: preview, truncated: true }
}

export function generatePreview(content: string, maxBytes: number = PREVIEW_SIZE_BYTES): { preview: string; hasMore: boolean } {
  const preview = truncateMiddleUtf8(content, maxBytes)
  return { preview: preview.text, hasMore: preview.truncated }
}

/**
 * Apply the same text budget to typed tool payloads while keeping media blocks.
 * Codex truncates text content items but preserves images/audio in the payload.
 */
export function truncateToolContentBlocks(
  content: ToolContentBlock[] | undefined,
  maxBytes: number
): ToolContentBlock[] | undefined {
  if (!content?.length || !Number.isFinite(maxBytes)) return content

  let remaining = Math.max(0, Math.floor(maxBytes))
  let omittedTextItems = 0
  const result: ToolContentBlock[] = []

  // Codex renders an all-text content payload as one logical text item before
  // truncation, so keep the same warning-bearing shape for that case.
  const nonEmptyBlocks = content.filter((block) => block.type === 'image' || block.text.length > 0)
  const textBlocks = nonEmptyBlocks.filter((block): block is Extract<ToolContentBlock, { type: 'text' }> =>
    block.type === 'text'
  )
  if (textBlocks.length === nonEmptyBlocks.length) {
    const combined = textBlocks.map((block) => block.text).join('\n')
    if (Buffer.byteLength(combined, 'utf8') <= remaining) return textBlocks
    const truncated = truncateMiddleUtf8(combined, remaining).text
    const originalTokenCount = Math.ceil(Buffer.byteLength(combined, 'utf8') / 4)
    const lines = combined.split(/\r?\n/)
    const totalLines = lines.length > 1 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
    return [{
      type: 'text',
      text: `Warning: truncated output (original token count: ${originalTokenCount})\nTotal output lines: ${totalLines}\n\n${truncated}`
    }]
  }

  for (const block of nonEmptyBlocks) {
    if (block.type === 'image') {
      result.push(block)
      continue
    }

    const bytes = Buffer.byteLength(block.text, 'utf8')
    if (bytes <= remaining) {
      result.push(block)
      remaining -= bytes
      continue
    }

    if (remaining > 0) {
      result.push({ ...block, text: truncateMiddleUtf8(block.text, remaining).text })
      remaining = 0
    } else {
      omittedTextItems++
    }
  }

  if (omittedTextItems > 0) {
    result.push({ type: 'text', text: `[omitted ${omittedTextItems} text items ...]` })
  }
  return result
}

export function buildLargeToolResultMessage(result: PersistedToolResult): string {
  let message = `${PERSISTED_OUTPUT_TAG}\n`
  message += `Output too large (${formatFileSize(result.originalSize)}). Full output saved to: ${result.filepath}\n\n`
  message += `Preview (head/tail, ${formatFileSize(PREVIEW_SIZE_BYTES)}):\n`
  message += result.preview
  message += '\n'
  message += PERSISTED_OUTPUT_CLOSING_TAG
  return message
}

export async function persistToolResult(
  content: string,
  toolCallId: string,
  options: ProcessToolResultOptions
): Promise<PersistedToolResult> {
  const dir = getToolResultsDir(options.workspaceRoot, options.sessionId)
  await ensureToolResultsDir(dir)

  let isJson = false
  const trimmed = content.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      JSON.parse(trimmed)
      isJson = true
    } catch {}
  }

  const safeId = (toolCallId || Date.now().toString(36)).replace(/[^a-zA-Z0-9_-]/g, '_')
  const filename = `${safeId}.${isJson ? 'json' : 'txt'}`
  const filepath = path.join(dir, filename)

  // Write content to disk
  await fs.writeFile(filepath, content, 'utf-8')

  const { preview, hasMore } = generatePreview(content, PREVIEW_SIZE_BYTES)
  return {
    filepath,
    originalSize: Buffer.byteLength(content, 'utf8'),
    isJson,
    preview,
    hasMore
  }
}

/**
 * 1:1 with Claude Code isToolResultContentEmpty:
 * True when a tool_result's content is empty or whitespace-only.
 */
export function isToolResultContentEmpty(content: string | undefined | null): boolean {
  if (!content) return true
  return content.trim() === ''
}

/**
 * 1:1 with Claude Code processToolResultBlock:
 * Checks tool output against maxResultSizeChars.
 * If output exceeds threshold, writes output to disk and returns a concise preview
 * with file path, preventing context window explosion.
 * Also handles inc-4586 (empty tool results stop-token prevention).
 *
 * NOTE: Tools with maxResultSizeChars === Infinity (e.g. view_file) are never persisted,
 * preventing recursive Read -> Persist -> Read infinite loops.
 */
export async function processToolResult(
  tool: { name: string; maxResultSizeChars?: number },
  output: string,
  toolCallId: string,
  options: ProcessToolResultOptions
): Promise<{ output: string; persisted?: PersistedToolResult }> {
  // inc-4586 (Claude Code parity): Empty tool_result content causes models
  // to emit stop sequence and end turn with zero output.
  // Inject a short marker so the model always has something to react to.
  if (isToolResultContentEmpty(output)) {
    return {
      output: `(${tool.name} completed with no output)`
    }
  }

  // Hard opt-out for tools like view_file / read_file
  if (tool.maxResultSizeChars === Infinity || !Number.isFinite(tool.maxResultSizeChars ?? DEFAULT_MAX_RESULT_SIZE_CHARS)) {
    return { output }
  }

  const threshold = tool.maxResultSizeChars ?? options.maxResultSizeChars ?? DEFAULT_MAX_RESULT_SIZE_CHARS

  if (Buffer.byteLength(output, 'utf8') <= threshold) {
    return { output }
  }

  try {
    const persisted = await persistToolResult(output, toolCallId, options)
    const formatted = buildLargeToolResultMessage(persisted)
    return {
      output: formatted,
      persisted
    }
  } catch (err: any) {
    // If persistence fails (e.g. disk permission), fallback to in-memory truncation with warning
    const truncated = truncateMiddleUtf8(output, threshold).text + `\n... [Output truncated at ${threshold} bytes due to disk write error: ${err.message}]`
    return { output: truncated }
  }
}
