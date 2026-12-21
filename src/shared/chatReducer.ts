import type { AgentEvent, AgentStatus, ApprovalRequest, ChatMessage, MessageBlock, SessionRecord } from './types'
import { appendToolProgress, normalizeToolProgress } from './toolProgress'

/** Resolve a reopened pane's runtime only while its load is newer than all live events. */
export function resolveLoadedSessionRuntime(
  session: SessionRecord,
  requestedEventVersion: number,
  currentEventVersion: number
): { status: AgentStatus; pendingApprovals: ApprovalRequest[] } | null {
  if (requestedEventVersion !== currentEventVersion) return null
  return {
    status: session.runtime?.status ?? (session.messages.some((message) => message.isStreaming) ? 'thinking' : 'idle'),
    pendingApprovals: session.runtime?.pendingApprovals ?? []
  }
}

export interface ChatState {
  messages: ChatMessage[]
  activeTurnId: string | null
  /** The host run, distinct from the streaming assistant's message ID. */
  activeRunId?: string
  /** 1:1 cc TodoWrite:当前会话任务清单(todo_updated 事件维护;可选以兼容逐字面量返回的旧分支) */
  todos?: import('./types').TodoItem[]
  /** 上下文容量快照(context_usage 事件维护;随事件流实时更新) */
  contextUsage?: import('./types').ContextUsage
}

const STEER_PREFIX = 'steer_'

/** The journal and live clients must assign the same ID to an accepted instruction. */
export function steerMessageId(commandId: string): string {
  return STEER_PREFIX + commandId
}

export function isSteerMessage(message: ChatMessage): boolean {
  return message.role === 'user' && message.id.startsWith(STEER_PREFIX)
}

function mergeLiveHistory(history: ChatMessage[], live: ChatMessage[]): ChatMessage[] {
  const merged = new Map(history.map(message => [message.id, message]))
  // A stale snapshot may already contain the assistant but lack its newest
  // parent. Reinsert that reply after the live instructions, not before them.
  for (const message of live) {
    if (message.role === 'assistant' && message.parentId?.startsWith(STEER_PREFIX) && !merged.has(message.parentId)) {
      merged.delete(message.id)
    }
  }
  for (const message of live) merged.set(message.id, message)
  return [...merged.values()]
}

export function createInitialChatState(): ChatState {
  return {
    messages: [],
    activeTurnId: null
  }
}

function sealMessage(message: ChatMessage): ChatMessage {
  return normalizeToolProgress({ ...message, isStreaming: false }, 'history')
}

/**
 * Normalizes a ChatMessage into an ordered list of MessageBlock.
 * If msg.blocks is already populated, returns it directly.
 * Otherwise, falls back to composing blocks from thinking, toolCalls, and content.
 */
export function normalizeMessageBlocks(msg: ChatMessage): MessageBlock[] {
  if (msg.blocks && msg.blocks.length > 0) {
    return msg.blocks
  }
  const blocks: MessageBlock[] = []
  if (msg.thinking) {
    blocks.push({
      type: 'thinking',
      id: `norm_th_${msg.id}`,
      content: msg.thinking
    })
  }
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    for (const tc of msg.toolCalls) {
      const result = msg.toolResults?.find((r) => r.toolCallId === tc.id)
      blocks.push({
        type: 'tool',
        id: tc.id,
        toolCall: tc,
        result,
        status: result ? (result.isError ? 'error' : 'completed') : 'completed'
      })
    }
  }
  if (msg.content) {
    blocks.push({
      type: 'text',
      id: `norm_tx_${msg.id}`,
      content: msg.content
    })
  }
  return blocks
}

/**
 * Initiates a user prompt and provisions a single streaming assistant placeholder.
 * Strictly idempotent: invoking with the same turnId will not create duplicate messages.
 */
export function startUserTurn(state: ChatState, prompt: string, turnId: string, userMessageId?: string, timestamp?: number, attachments?: ChatMessage['attachments']): ChatState {
  if (state.activeTurnId === turnId || state.messages.some((message) => message.id === turnId)) {
    return state
  }

  const now = timestamp ?? Date.now()
  const userMsgId = userMessageId ?? `user_${now}_${Math.random().toString(36).slice(2, 7)}`

  // Defensively seal any prior streaming messages so old turns never keep streaming
  const sanitizedMessages = state.messages.map((msg) =>
    msg.isStreaming ? sealMessage(msg) : msg
  )

  return {
    messages: [
      ...sanitizedMessages,
      {
        id: userMsgId,
        role: 'user',
        content: prompt,
        ...(attachments?.length ? { attachments } : {}),
        timestamp: now
      },
      {
        id: turnId,
        role: 'assistant',
        content: '',
        thinking: '',
        toolCalls: [],
        toolResults: [],
        blocks: [],
        isStreaming: true,
        timestamp: now
      }
    ],
    activeTurnId: turnId
  }
}

export type ChatAction =
  | AgentEvent
  | { type: 'start_turn'; prompt: string; turnId: string; userMessageId?: string; timestamp?: number }
  | { type: 'clear' }
  | { type: 'load_history'; messages: ChatMessage[]; preserveLive?: boolean; resumeLive?: boolean }
  /** 本地记录(如 @委派回执):只追加一条非流式 user 消息,不创建 assistant 占位 */
  | { type: 'local_note'; text: string }

/**
 * Pure state reducer processing Agent streaming events in strict FIFO order.
 * Guarantees in-place updates, zero message duplication, and idempotency on status changes.
 */
export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  const next = chatReducerInner(state, action)
  // 会话任务清单保留:todo_updated 之外的分支返回对象字面量(不带 todos 字段),
  // 若不补回,回合末尾的 turn_snapshot 会把清单抹掉(真链路 GUI E2E 抓到)
  if (next !== state && next.todos === undefined && state.todos !== undefined && action.type !== 'clear') {
    return { ...next, todos: state.todos }
  }
  // 上下文用量同理:只在 context_usage 分支更新,其余分支需原样保留
  if (next !== state && next.contextUsage === undefined && state.contextUsage !== undefined && action.type !== 'clear') {
    return { ...next, contextUsage: state.contextUsage }
  }
  // 浏览器进度只在下一回合/清空/加载历史时重置，其余分支保留到卡片被替换
  return next
}

function chatReducerInner(state: ChatState, action: ChatAction): ChatState {
  if (action.type === 'todo_updated') {
    return { ...state, todos: action.todos }
  }
  if (action.type === 'context_usage') {
    return { ...state, contextUsage: action.usage }
  }
  if (action.type === 'token_usage') {
    // 本条助手消息的消耗：回合内每次模型响应累计（含工具往返的多轮调用）
    const activeId = state.activeTurnId
    if (!activeId) return state
    return {
      ...state,
      messages: state.messages.map((msg) => {
        if (msg.id !== activeId) return msg
        const prev = msg.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 }
        return {
          ...msg,
          usage: {
            input: prev.input + Math.max(0, action.promptTokens || 0),
            output: prev.output + Math.max(0, action.completionTokens || 0),
            cacheRead: prev.cacheRead + Math.max(0, action.cacheReadTokens ?? 0),
            cacheWrite: prev.cacheWrite + Math.max(0, action.cacheWriteTokens ?? 0),
            requests: prev.requests + 1
          }
        }
      })
    }
  }
  if (action.type === 'turn_started') {
    const started = startUserTurn(state, action.prompt, action.assistantMessageId, action.userMessageId, action.timestamp, action.attachments)
    return started === state ? state : { ...started, activeRunId: action.runId }
  }
  if (action.type === 'turn_steered') {
    if (!action.commandId || state.activeTurnId !== action.assistantMessageId ||
        (state.activeRunId && state.activeRunId !== action.runId)) return state
    const id = steerMessageId(action.commandId)
    if (state.messages.some(message => message.id === id)) return state
    const index = state.messages.findIndex(message => message.id === action.assistantMessageId)
    const reply = state.messages[index]
    if (reply?.role !== 'assistant' || !reply.isStreaming) return state
    const instruction: ChatMessage = {
      id,
      parentId: reply.parentId ?? state.messages[index - 1]?.id,
      role: 'user',
      content: action.prompt,
      timestamp: action.timestamp,
      ...(action.attachments?.length ? { attachments: action.attachments } : {})
    }
    const messages = state.messages.slice()
    messages.splice(index, 1, instruction, { ...reply, parentId: id })
    return { ...state, messages, activeRunId: action.runId }
  }
  if (action.type === 'turn_snapshot') {
    const existing = state.messages.find((message) => message.id === action.message.id)
    const message = normalizeToolProgress({ ...action.message }, 'live')
    return {
      messages: existing
        ? state.messages.map((candidate) => candidate.id === message.id ? message : candidate)
        : [...state.messages, message],
      activeTurnId: message.isStreaming ? message.id : state.activeTurnId === message.id ? null : state.activeTurnId,
      activeRunId: message.isStreaming ? action.runId : state.activeTurnId === message.id ? undefined : state.activeRunId
    }
  }
  if (action.type === 'start_turn') {
    return startUserTurn(state, action.prompt, action.turnId, action.userMessageId, action.timestamp)
  }
  if (action.type === 'local_note') {
    const note: ChatMessage = {
      id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      content: action.text,
      timestamp: Date.now()
    }
    // 密封可能残留的流式占位(防御),然后追加本地记录
    const sealed = state.messages.map((m) =>
      m.isStreaming ? sealMessage(m) : m
    )
    return { ...state, activeTurnId: null, activeRunId: undefined, messages: [...sealed, note] }
  }

  if (action.type === 'clear') {
    return createInitialChatState()
  }

  if (action.type === 'load_history') {
    const messages = action.preserveLive
      ? mergeLiveHistory(action.messages || [], state.messages)
      : action.messages || []
    const restored = action.resumeLive || action.preserveLive
      ? messages.map(message => normalizeToolProgress(message, 'live'))
      : messages.map(sealMessage)
    const activeTurnId = [...restored].reverse().find((message) => message.isStreaming)?.id ?? null
    return {
      messages: restored,
      activeTurnId,
      activeRunId: activeTurnId && activeTurnId === state.activeTurnId ? state.activeRunId : undefined
    }
  }

  const activeId = state.activeTurnId

  switch (action.type) {
    case 'thinking_delta': {
      if (!activeId) return state
      return {
        ...state,
        messages: state.messages.map((msg) => {
          if (msg.id !== activeId) return msg
          const prevBlocks = msg.blocks || []
          const lastBlock = prevBlocks[prevBlocks.length - 1]
          let newBlocks: MessageBlock[]

          if (lastBlock && lastBlock.type === 'thinking') {
            newBlocks = [
              ...prevBlocks.slice(0, -1),
              { ...lastBlock, content: lastBlock.content + action.delta }
            ]
          } else {
            newBlocks = [
              ...prevBlocks,
              {
                type: 'thinking',
                id: `blk_th_${activeId}_${prevBlocks.length}`,
                content: action.delta
              }
            ]
          }

          return {
            ...msg,
            thinking: (msg.thinking || '') + action.delta,
            blocks: newBlocks
          }
        })
      }
    }

    case 'message_delta': {
      if (!activeId) return state
      return {
        ...state,
        messages: state.messages.map((msg) => {
          if (msg.id !== activeId) return msg
          const prevBlocks = msg.blocks || []
          const lastBlock = prevBlocks[prevBlocks.length - 1]
          let newBlocks: MessageBlock[]

          if (lastBlock && lastBlock.type === 'text') {
            newBlocks = [
              ...prevBlocks.slice(0, -1),
              { ...lastBlock, content: lastBlock.content + action.delta }
            ]
          } else {
            newBlocks = [
              ...prevBlocks,
              {
                type: 'text',
                id: `blk_tx_${activeId}_${prevBlocks.length}`,
                content: action.delta
              }
            ]
          }

          return {
            ...msg,
            content: (msg.content || '') + action.delta,
            blocks: newBlocks
          }
        })
      }
    }

    case 'tool_call_start': {
      if (!activeId) return state
      return {
        ...state,
        messages: state.messages.map((msg) => {
          if (msg.id !== activeId) return msg
          const existing = msg.toolCalls || []
          if (existing.some((tc) => tc.id === action.toolCall.id)) return msg

          let prevBlocks = [...(msg.blocks || [])]
          // Trim empty whitespace-only trailing text block
          if (prevBlocks.length > 0) {
            const lastBlock = prevBlocks[prevBlocks.length - 1]
            if (lastBlock.type === 'text' && !lastBlock.content.trim()) {
              prevBlocks.pop()
            }
          }

          const toolBlock: MessageBlock = {
            type: 'tool',
            id: action.toolCall.id,
            toolCall: action.toolCall,
            status: 'running'
          }

          return {
            ...msg,
            toolCalls: [...existing, action.toolCall],
            blocks: [...prevBlocks, toolBlock]
          }
        })
      }
    }

    case 'tool_call_output': {
      if (!activeId || !action.toolCallId || typeof action.chunk !== 'string' || !action.chunk) return state
      const message = state.messages.find(m => m.id === activeId)
      if (!message?.isStreaming || !message.blocks) return state
      const block = message.blocks.find(b => b.type === 'tool' && b.id === action.toolCallId)
      if (block?.type !== 'tool' || block.status !== 'running') return state
      const liveOutput = appendToolProgress(block.liveOutput, action.chunk)
      const blocks = message.blocks.map(b => b === block ? { ...block, liveOutput } : b)
      return { ...state, messages: state.messages.map(m => m === message ? { ...m, blocks } : m) }
    }

    case 'tool_call_complete': {
      if (!activeId) return state
      return {
        ...state,
        messages: state.messages.map((msg) => {
          if (msg.id !== activeId) return msg
          const existingResults = msg.toolResults || []
          const updatedResults = existingResults.some(
            (r) => r.toolCallId === action.result.toolCallId
          )
            ? existingResults.map((r) =>
                r.toolCallId === action.result.toolCallId ? action.result : r
              )
            : [...existingResults, action.result]

          const prevBlocks = msg.blocks || []
          const updatedBlocks = prevBlocks.map((b) => {
            if (b.type === 'tool' && b.id === action.result.toolCallId) {
              const { liveOutput: _preview, ...tool } = b
              return {
                ...tool,
                result: action.result,
                status: (action.result.isError ? 'error' : 'completed') as 'error' | 'completed'
              }
            }
            return b
          })

          return {
            ...msg,
            toolResults: updatedResults,
            blocks: updatedBlocks
          }
        })
      }
    }

    case 'status_change': {
      if (
        action.status === 'completed' ||
        action.status === 'error' ||
        action.status === 'idle'
      ) {
        if (!activeId) return state // Already finalized — completely idempotent
        return {
          messages: state.messages.map((msg) => {
            if (msg.id !== activeId) return msg

            // Settle any remaining running tool blocks
            const prevBlocks = msg.blocks || []
            const settledBlocks = prevBlocks.map((b) => {
              if (b.type === 'tool' && b.status === 'running') {
                const { liveOutput: _preview, ...tool } = b
                return {
                  ...tool,
                  status: (action.status === 'error' ? 'error' : 'completed') as 'error' | 'completed'
                }
              }
              return b
            })

            const finalContent =
              action.status === 'error' && action.message && !msg.content
                ? `[Error: ${action.message}]`
                : action.status === 'completed' &&
                  !msg.content &&
                  !msg.thinking &&
                  (!msg.toolCalls || msg.toolCalls.length === 0)
                ? '(No response returned from model)'
                : msg.content

            return {
              ...msg,
              content: finalContent,
              blocks: settledBlocks,
              isStreaming: false
            }
          }),
          activeTurnId: null
        }
      }
      return state
    }

    case 'error': {
      const targetId =
        activeId ||
        (state.messages.length > 0
          ? state.messages[state.messages.length - 1].id
          : null)
      if (!targetId) return state
      return {
        messages: state.messages.map((msg) =>
          msg.id === targetId
            ? {
                ...sealMessage(msg),
                content: msg.content
                  ? (msg.content.includes(action.message) ? msg.content : `${msg.content}\n\n[Error: ${action.message}]`)
                  : `[Error: ${action.message}]`
              }
            : msg
        ),
        activeTurnId: null
      }
    }

    default:
      return state
  }
}
