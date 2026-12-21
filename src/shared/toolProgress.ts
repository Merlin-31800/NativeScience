import type { ChatMessage } from './types'

const MAX_TOOL_PROGRESS_CHARS = 4096

/** The same tail limit applies to queued events and live snapshots. */
export function appendToolProgress(previous: string | undefined, chunk: string): string {
  const tail = chunk.length >= MAX_TOOL_PROGRESS_CHARS
    ? chunk.slice(-MAX_TOOL_PROGRESS_CHARS)
    : ((previous ?? '') + chunk).slice(-MAX_TOOL_PROGRESS_CHARS)
  // Don't start a truncated preview halfway through a UTF-16 surrogate pair.
  const first = tail.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail
}

/** Reconnects use the live Host snapshot. Historical messages and the journal keep only results. */
export function normalizeToolProgress(message: ChatMessage, mode: 'live' | 'history'): ChatMessage {
  if (!message.blocks?.some(b => b.type === 'tool' && b.liveOutput !== undefined)) return message
  const blocks = message.blocks.map(block => {
    if (block.type !== 'tool' || block.liveOutput === undefined) return block
    const { liveOutput, ...rest } = block
    if (mode === 'history' || !message.isStreaming || block.status !== 'running' || typeof liveOutput !== 'string') return rest
    return { ...block, liveOutput: appendToolProgress(undefined, liveOutput) }
  })
  return { ...message, blocks }
}
