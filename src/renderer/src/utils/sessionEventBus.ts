import type { AgentEvent } from '@shared/types'

export interface OutboundAgentEvent {
  sessionId: string
  seq: number
  event: AgentEvent
  hostEpoch?: string
  runId?: string
}

type Listener = (event: AgentEvent) => void

/**
 * 渲染进程按会话分发事件总线(计划 §8.1,S6)。
 *
 * 多 pane 流式隔离的核心机制:主进程批量通道(单订阅)→ 本总线按 sessionId
 * 精确投递到各 pane 自己的 useReducer。A 会话的 delta 永远不触发 B 的渲染。
 *
 * seq 语义(§7.3 v1):主进程合帧器保证同会话 seq 单调无洞;
 * 这里只做廉价保险——重复 seq(乱序旧包)丢弃、断档 console.warn 告警,投递不中断。
 */
export class SessionEventBus {
  private listeners = new Map<string, Set<Listener>>()
  private lastSeqBySession = new Map<string, number>()
  private activeRunBySession = new Map<string, string>()
  private latestTodoBySession = new Map<string, Extract<AgentEvent, { type: 'todo_updated' }>>()
  private currentHostEpoch?: string
  private retiredHostEpochs = new Set<string>()

  /** 摄入主进程批量通道;单监听者抛错不影响同批其他投递 */
  ingestBatch(batch: OutboundAgentEvent[]): void {
    for (const { sessionId, seq, event, hostEpoch, runId: envelopeRunId } of batch) {
      if (hostEpoch) {
        if (this.retiredHostEpochs.has(hostEpoch)) continue
        if (hostEpoch !== this.currentHostEpoch) {
          if (this.currentHostEpoch) this.retiredHostEpochs.add(this.currentHostEpoch)
          this.currentHostEpoch = hostEpoch
          this.lastSeqBySession.clear()
          this.activeRunBySession.clear()
          this.latestTodoBySession.clear()
        }
      } else if (this.currentHostEpoch) {
        // Once the Host transport is established, ignore packets from legacy transports.
        continue
      }
      const set = this.listeners.get(sessionId)
      const last = this.lastSeqBySession.get(sessionId) ?? 0
      if (seq <= last) continue // 乱序旧包/重复,丢弃
      if (seq > last + 1) {
        console.warn(
          `[SessionEventBus] seq gap for session ${sessionId}: expected ${last + 1}, got ${seq} (stream may be degraded)`
        )
      }
      this.lastSeqBySession.set(sessionId, seq)
      const runId = 'runId' in event ? event.runId : envelopeRunId
      if (event.type === 'turn_started') this.activeRunBySession.set(sessionId, event.runId)
      else if (runId) {
        const active = this.activeRunBySession.get(sessionId)
        if (active && active !== runId) continue
        if (!active) this.activeRunBySession.set(sessionId, runId)
      }
      if (event.type === 'todo_updated') {
        this.latestTodoBySession.set(sessionId, event)
      }
      if (!set || set.size === 0) continue
      for (const fn of [...set]) {
        try {
          fn(event)
        } catch (err) {
          console.error(`[SessionEventBus] listener error for session ${sessionId}:`, err)
        }
      }
    }
  }

  /** 订阅某会话的事件流;返回退订函数(最后一个退订清理会话条目) */
  subscribe(sessionId: string, fn: Listener): () => void {
    let set = this.listeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.listeners.set(sessionId, set)
    }
    set.add(fn)
    let subscribed = true
    // ChatPane clears and reloads history during the same effect pass. Replay
    // in a microtask so the latest Todo snapshot wins that initialization clear
    // and a remounted pane immediately shows the current checklist.
    const latestTodo = this.latestTodoBySession.get(sessionId)
    if (latestTodo) {
      queueMicrotask(() => {
        if (!subscribed || !this.listeners.get(sessionId)?.has(fn)) return
        if (this.latestTodoBySession.get(sessionId) !== latestTodo) return
        try {
          fn({ type: 'todo_updated', todos: [...latestTodo.todos] })
        } catch (err) {
          console.error(`[SessionEventBus] listener error during todo replay for session ${sessionId}:`, err)
        }
      })
    }
    return () => {
      subscribed = false
      const s = this.listeners.get(sessionId)
      if (!s) return
      s.delete(fn)
      if (s.size === 0) this.listeners.delete(sessionId)
    }
  }

  listenerCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0
  }

  sessionCount(): number {
    return this.listeners.size
  }
}

/** App 单例:挂载一次 onAgentEventBatch → ingestBatch,各 pane 经 useSessionChat 使用 */
export const sessionEventBus = new SessionEventBus()
