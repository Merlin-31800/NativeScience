import type { ChatMessage, ChatAttachment } from '../../shared/types'
import type { LLMMessage } from '../agent/providers/LLMProvider'
import { imageDataUrlByteLength, loadImageInputs, MAX_TOTAL_IMAGE_BYTES } from '../host/imageAttachmentUtils'

export interface TurnStartOptions {
  runId: string
  userMessageId: string
  assistantMessageId: string
  timestamp: number
  remoteCommandId?: string
  remoteFingerprint?: string
  attachments?: ChatAttachment[]
}

export interface JournalTurn extends TurnStartOptions {
  parentId: string | null
  workspacePath?: string
  /** Keep the original userMessageId stable for retries of the initial submission. */
  latestSteerId?: string
  assistant?: ChatMessage
  checkpoint?: LLMMessage[]
  committed: boolean
  interrupted: boolean
  leafId?: string
}

/** Ignore torn JSONL fragments. A checkpoint becomes usable only after its commit marker. */
export function readTurnJournal(raw: string): Map<string, JournalTurn> {
  const turns = new Map<string, JournalTurn>()
  const turnsByAssistantId = new Map<string, JournalTurn>()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line)
      if (entry.type === 'turn-start' && typeof entry.runId === 'string' &&
          typeof entry.userMessageId === 'string' && typeof entry.assistantMessageId === 'string' && Number.isFinite(entry.timestamp)) {
        if (!turns.has(entry.runId)) {
          const turn: JournalTurn = {
            runId: entry.runId,
            userMessageId: entry.userMessageId,
            assistantMessageId: entry.assistantMessageId,
            timestamp: entry.timestamp,
            remoteCommandId: entry.remoteCommandId,
            remoteFingerprint: entry.remoteFingerprint,
            attachments: Array.isArray(entry.attachments) ? entry.attachments : undefined,
            workspacePath: entry.cwd,
            parentId: entry.parentId ?? null,
            committed: false,
            interrupted: false
          }
          turns.set(entry.runId, turn)
          turnsByAssistantId.set(turn.assistantMessageId, turn)
        }
        continue
      }
      if (entry.type === 'user' && entry.steerRunId) {
        const turn = turns.get(entry.steerRunId)
        if (turn && !turn.committed && !turn.interrupted && typeof entry.uuid === 'string' &&
            entry.parentUuid === (turn.latestSteerId ?? turn.userMessageId)) turn.latestSteerId = entry.uuid
        continue
      }
      // A crash can leave the complete final assistant ahead of a missing commit marker.
      // Keep that newer text for recovery, while its checkpoint remains uncommitted.
      if (entry.type === 'assistant' && typeof entry.message?.content === 'string') {
        const turn = turnsByAssistantId.get(entry.uuid)
        if (turn && !turn.committed && !turn.interrupted) {
          const timestamp = Date.parse(entry.timestamp)
          turn.assistant = { ...entry.message, id: turn.assistantMessageId, parentId: turn.latestSteerId ?? turn.userMessageId,
            role: 'assistant', timestamp: Number.isFinite(timestamp) ? timestamp : turn.timestamp, isStreaming: false }
        }
        continue
      }
      const turn = turns.get(entry.runId)
      if (!turn) continue
      if (entry.type === 'turn-snapshot' && !turn.committed && !turn.interrupted && entry.assistant?.id === turn.assistantMessageId) {
        turn.assistant = entry.assistant
      } else if (entry.type === 'model-checkpoint' && entry.version === 1 && !turn.committed && Array.isArray(entry.messages) && entry.leafUuid === turn.assistantMessageId) {
        turn.checkpoint = entry.messages
      } else if (entry.type === 'turn-commit' && entry.leafUuid === turn.assistantMessageId && !turn.interrupted) {
        turn.committed = true
        turn.leafId = entry.leafUuid
      } else if (entry.type === 'turn-interrupted' && !turn.committed) {
        turn.interrupted = true
        turn.leafId = entry.leafUuid
      }
    } catch {
      // A later append is separated by a newline, so a torn fragment cannot poison later entries.
    }
  }
  return turns
}

export function sealInterruptedMessage(message: ChatMessage | undefined, turn: JournalTurn): ChatMessage {
  const marker = '[Interrupted: Agent Host stopped before this turn was committed.]'
  const content = message?.content ? `${message.content}\n\n${marker}` : marker
  return {
    ...message,
    id: turn.assistantMessageId,
    parentId: turn.latestSteerId ?? turn.userMessageId,
    role: 'assistant',
    content,
    timestamp: message?.timestamp ?? turn.timestamp,
    isStreaming: false,
    blocks: [
      ...(message?.blocks ?? []).map((block) => block.type === 'tool' && block.status === 'running'
        ? { ...block, status: 'error' as const }
        : block),
      { type: 'text', id: `${turn.assistantMessageId}_interrupted`, content: marker }
    ]
  }
}

/** Legacy or interrupted turns are represented without re-executing recorded tool calls. */
export async function transcriptToModelMessages(
  messages: ChatMessage[],
  options: { workspaceRoot?: string; allowExternalPaths?: boolean } = {}
): Promise<LLMMessage[]> {
  const result: LLMMessage[] = []
  let totalHistoryImageBytes = 0
  for (const message of messages) {
    if (message.role === 'system') continue
    const paired = message.role === 'assistant' && !message.isStreaming
      ? (message.toolCalls ?? []).filter((call) => message.toolResults?.some((toolResult) => toolResult.toolCallId === call.id))
      : []
    if (paired.length) {
      result.push({ role: 'assistant', tool_calls: paired.map((call) => ({
        id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) }
      })) })
      for (const call of paired) {
        const toolResult = message.toolResults!.find((candidate) => candidate.toolCallId === call.id)!
        result.push({
          role: 'tool',
          name: call.name,
          tool_call_id: call.id,
          content: toolResult.output ?? toolResult.error ?? '',
          ...(toolResult.content?.length ? { toolContent: toolResult.content } : {})
        })
      }
    }
    let images: LLMMessage['images'] = []
    if (message.role === 'user' && message.attachments?.length) {
      const loaded = await loadImageInputs(message.attachments, options.workspaceRoot ?? '', options.allowExternalPaths === true, MAX_TOTAL_IMAGE_BYTES - totalHistoryImageBytes)
      if (loaded.length) {
        images = loaded
        totalHistoryImageBytes += loaded.reduce((sum, image) => sum + imageDataUrlByteLength(image.dataUrl), 0)
      }
    }
    result.push({ role: message.role, content: message.content || (message.toolCalls?.length
      ? `[Recorded tool activity: ${message.toolCalls.map((call) => call.name).join(', ')}]` : ''),
      ...(images?.length ? { images } : {})
    })
  }
  return result
}
