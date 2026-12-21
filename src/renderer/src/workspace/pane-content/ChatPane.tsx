import React, { useState, useEffect, useRef, useCallback } from 'react'
import { FolderOpen, ChevronDown } from 'lucide-react'
import type { AgentEvent, AgentStatus, ApprovalRequest, ComposerHistoryBatchCursor, ComposerHistoryLogMetadata } from '@shared/types'
import { appendApproval, removeApproval, shouldAutoApproveOnDesktop } from '@shared/approvalQueue'
import { extractSessionTitle } from '@shared/sessionUtils'
import { resolveLoadedSessionRuntime } from '@shared/chatReducer'
import { ChatTimeline } from '../../components/ChatTimeline'
import { TodoCard } from '../../components/TodoCard'
import { showToast } from '../../components/word/components/toast-bus'
import { ApprovalCard } from '../../components/ApprovalCard'
import { FloatingInputDock } from '../../components/FloatingInputDock'
import { createScrollFollower, type ScrollFollower } from '../../utils/scrollFollower'
import { useSessionChat } from '../../hooks/useSessionChat'
import { sessionEventBus } from '../../utils/sessionEventBus'
import { useLayoutStore } from '../layout-store'
import { activeWordTab, followSavedWordDraft, freezeActiveWordTurn } from '../wordHost'
import { useLinkageStore } from '../linkage-store'
import { useSessionMetaStore } from '../session-meta'
import { normalizeKeyPath, samePath } from '@shared/paths'
import { useDroppable } from '@dnd-kit/core'
import { showSideTool } from '../desktopGrid'
import { findPaneById, collectAllPanes as collectPanes } from '../layout-model'
import { usePaneHost } from '../pane-host-context'
import { getSessionWordDoc, getRecentWordFiles } from '../../components/word/persistence'
import { resolveMentions, stripMentionTokens, buildSessionReferenceBlock, buildSessionLabel, type MentionCandidate } from '../../utils/mentions'
import { useI18n } from '../../i18n'
import { useDesktopText } from '../../i18n/desktop'
import { ComposerAttachment } from '../../types/composerAttachments'
import { buildPromptsWithAttachments, toChatAttachments } from '../../utils/attachmentUtils'
import { buildComposerHistory, composerHistoryEntriesFromHost, findPreviousComposerHistory, loadPersistentComposerHistory, mergeComposerHistory, rememberComposerHistory, restoreComposerAttachments, shouldHandleComposerNavigation, COMPOSER_HISTORY_STORAGE_KEY, RESTORED_IMAGE_PLACEHOLDER } from '../../utils/composerHistory'
import { isArtifactsCommand, expandSlashCommand } from '../../utils/slashCommands'
import { useArtifactStore } from '../../stores/artifactStore'
import { useWorkspaceCatalog } from '../../stores/workspaceCatalog'
import type { TabContentProps } from '../tab-registry'
import type { TabTarget } from '../layout-model'

const TERMINAL_STATUSES: AgentStatus[] = ['completed', 'error', 'idle']
const COMPOSER_HISTORY_OFFSET_WINDOW = 128
type ComposerHistoryEntry = ReturnType<typeof buildComposerHistory>[number]

function sameComposerHistoryEntry(left: ComposerHistoryEntry, right: ComposerHistoryEntry): boolean {
  return left.text === right.text && JSON.stringify(left.attachments) === JSON.stringify(right.attachments)
}

/**
 * 会话 pane 内容(计划 §8.1):App.tsx 主区按 sessionId 参数化。
 *
 * 每 pane 一份:chat 状态(useSessionChat)、status、待审批卡、输入草稿、
 * 滚动跟随互相隔离，A pane 流式 B pane 零渲染。
 * Agent Host 独占转录持久化；pane 的挂载和关闭不影响运行与保存。
 */
function committedClosedDoc(name: string, output?: string): boolean {
  if (output === 'applied') return true
  if (name !== 'docx_replace_blocks' || !output) return false
  try {
    const receipt = JSON.parse(output)
    // New drafts already follow the authenticated post-commit event.
    if (Array.isArray(receipt?.structure)) return false
    return receipt?.status === 'applied' && Number.isSafeInteger(receipt.deletedPictures) && receipt.deletedPictures > 0
  } catch {
    return false
  }
}

export function ChatPane({ target, active }: TabContentProps<Extract<TabTarget, { kind: 'chat' }>>) {
  const sessionId = target.sessionId
  const host = usePaneHost()
  const { t } = useI18n()
  const text = useDesktopText()
  const { state: chatState, dispatch } = useSessionChat(sessionId)
  const messages = chatState.messages

  const [status, setStatus] = useState<AgentStatus>('idle')
  const [promptInput, setPromptInput] = useState('')
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const [composerSearchStatus, setComposerSearchStatus] = useState<string | null>(null)
  type DocTarget = { path: string; name: string; sessionId: string }
  const pendingDocTargets = useRef(new Map<string, DocTarget>())
  const completedDocTarget = useRef<DocTarget | null>(null)
  useEffect(() => {
    const { workspaceId, workspace } = host
    if (!active || !workspaceId || !workspace) return
    let listening = true
    const unsubscribe = window.electronAPI?.onWordDraftSaved?.(event => {
      if (event.sessionId !== sessionId || !event.filePath) return
      void followSavedWordDraft(event.filePath, workspace, workspaceId, sessionId, () => listening)
    })
    return () => {
      listening = false
      unsubscribe?.()
    }
  }, [active, sessionId, host.workspaceId, host.workspace])
  useEffect(() => {
    pendingDocTargets.current.clear()
    completedDocTarget.current = null
  }, [sessionId, host.workspaceId])
  const [approvalQueue, setApprovalQueue] = useState<ApprovalRequest[]>([])
  const [title, setTitle] = useState<string>('New Conversation')
  const [mentionCandidates, setMentionCandidates] = useState<MentionCandidate[]>([])
  const [persistentComposerHistory, setPersistentComposerHistory] = useState<ReturnType<typeof buildComposerHistory>>([])
  const persistentComposerHistoryRef = useRef<ReturnType<typeof buildComposerHistory>>([])
  const legacyComposerHistoryRef = useRef<ReturnType<typeof buildComposerHistory>>([])
  const persistentHistoryMetadataRef = useRef<ComposerHistoryLogMetadata | null>(null)
  const persistentHistoryCacheRef = useRef<Map<number, ComposerHistoryEntry | null>>(new Map())
  const persistentHistoryLookupInFlightRef = useRef<Map<number, Promise<ComposerHistoryEntry | null>>>(new Map())
  const persistentHistoryBatchCursorRef = useRef<ComposerHistoryBatchCursor | null>(null)
  const persistentHistoryBatchInFlightRef = useRef<Promise<boolean> | null>(null)
  const persistentHistoryBatchExhaustedRef = useRef(false)
  const messagesRef = useRef(messages)
  persistentComposerHistoryRef.current = persistentComposerHistory
  messagesRef.current = messages

  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const scrollFollowerRef = useRef<ScrollFollower | null>(null)
  const sendingRef = useRef<number | null>(null)
  const writingStop = useRef(0)
  const submissionBinding = useRef<{ id: string; workspaceId?: string; workspacePath: string } | null>(null)
  const composerHistoryIndexRef = useRef<number | null>(null)
  const composerDraftRef = useRef<{ text: string; attachments: ComposerAttachment[] } | null>(null)
  const composerSearchDraftRef = useRef<{ text: string; attachments: ComposerAttachment[] } | null>(null)
  const composerLastRecalledTextRef = useRef<string | null>(null)
  const composerSearchRef = useRef<{ query: string; beforeIndex: number } | null>(null)
  const composerSearchSeenRef = useRef<Set<string>>(new Set())
  const composerSearchMatchesRef = useRef<Array<{ index: number; entry: ReturnType<typeof buildComposerHistory>[number] }>>([])
  const composerSearchMatchPositionRef = useRef(-1)
  const composerHistoryLoadedRef = useRef(false)
  const composerHistoryReadyRef = useRef<Promise<void>>(Promise.resolve())
  const composerHistoryLoadGenerationRef = useRef(0)
  const composerHistoryMountedRef = useRef(false)
  const pendingComposerSearchRef = useRef<{ query: string; count: number; generation: number; scheduled: boolean } | null>(null)
  const pendingComposerNavigationRef = useRef(false)
  const persistentHistoryNewerSearchInFlightRef = useRef<Promise<boolean> | null>(null)
  const composerPathPreviewRequestsRef = useRef<Set<string>>(new Set())
  const composerPathPreviewGenerationRef = useRef(0)
  const runtimeEventVersionRef = useRef(0)
  const statusRef = useRef<AgentStatus>('idle')
  statusRef.current = status

  const refreshPersistentComposerHistory = () => {
    const hostEntries = [...persistentHistoryCacheRef.current.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, entry]) => entry)
      .filter((entry): entry is ComposerHistoryEntry => Boolean(entry))
    const visibleEntries = mergeComposerHistory([], [...hostEntries, ...legacyComposerHistoryRef.current])
    persistentComposerHistoryRef.current = visibleEntries
    if (composerHistoryMountedRef.current) setPersistentComposerHistory(visibleEntries)
  }

  // —— 会话历史装载(挂载/切会话时)——
  useEffect(() => {
    let cancelled = false
    composerHistoryMountedRef.current = true
    composerHistoryLoadGenerationRef.current += 1
    setStatus('idle')
    setApprovalQueue([])
    setPromptInput('')
    setAttachments([])
    setPersistentComposerHistory([])
    persistentComposerHistoryRef.current = []
    legacyComposerHistoryRef.current = []
    persistentHistoryMetadataRef.current = null
    persistentHistoryCacheRef.current.clear()
    persistentHistoryLookupInFlightRef.current.clear()
    persistentHistoryBatchCursorRef.current = null
    persistentHistoryBatchInFlightRef.current = null
    persistentHistoryBatchExhaustedRef.current = false
    persistentHistoryNewerSearchInFlightRef.current = null
    composerPathPreviewGenerationRef.current += 1
    composerPathPreviewRequestsRef.current.clear()
    composerHistoryLoadedRef.current = false
    setComposerSearchStatus(null)
    composerHistoryIndexRef.current = null
    composerDraftRef.current = null
    composerSearchDraftRef.current = null
    composerLastRecalledTextRef.current = null
    composerSearchRef.current = null
    composerSearchSeenRef.current = new Set()
    composerSearchMatchesRef.current = []
    composerSearchMatchPositionRef.current = -1
    pendingComposerSearchRef.current = null
    pendingComposerNavigationRef.current = false
    dispatch({ type: 'clear' })
    const loadComposerHistory = async () => {
      const legacy = loadPersistentComposerHistory()
      const api = window.electronAPI
      let migrationSucceeded = false
      if (legacy.length && api?.migrateComposerHistory) {
        try {
          const migrated = await api.migrateComposerHistory(sessionId, legacy)
          if (migrated) {
            migrationSucceeded = true
            try { window.localStorage.removeItem(COMPOSER_HISTORY_STORAGE_KEY) } catch {}
          }
        } catch {}
      }
      if (cancelled) return
      legacyComposerHistoryRef.current = migrationSucceeded ? [] : legacy
      if (api?.getComposerHistoryMetadata && (api.lookupComposerHistoryBatch || api.lookupComposerHistory)) {
        try {
          const metadata = await api.getComposerHistoryMetadata()
          if (cancelled) return
          persistentHistoryMetadataRef.current = metadata
          refreshPersistentComposerHistory()
          return
        } catch {}
      }
      if (api?.getComposerHistory) {
        try {
          const records = await api.getComposerHistory()
          const hostEntries = composerHistoryEntriesFromHost(records)
          // Keep legacy entries visible if a mixed-version host has not yet
          // reflected migration; exact duplicates collapse during the merge.
          const visibleEntries = migrationSucceeded ? hostEntries : mergeComposerHistory([], [...hostEntries, ...legacy])
          if (!cancelled) {
            persistentComposerHistoryRef.current = visibleEntries
            setPersistentComposerHistory(visibleEntries)
          }
          return
        } catch {}
      }
      if (!cancelled) {
        refreshPersistentComposerHistory()
      }
    }
    const historyReady = loadComposerHistory().finally(() => {
      if (!cancelled) composerHistoryLoadedRef.current = true
    })
    composerHistoryReadyRef.current = historyReady
    const requestEventVersion = runtimeEventVersionRef.current
    window.electronAPI
      ?.getSession?.(sessionId)
      .then((session) => {
        if (cancelled || !session) return
        submissionBinding.current = { id: session.id, workspaceId: session.workspaceId, workspacePath: session.workspacePath }
        setTitle(session.title || 'New Conversation')
        useSessionMetaStore.getState().setSessionTitle(sessionId, session.title || 'New Conversation')
        dispatch({ type: 'load_history', messages: session.messages || [], preserveLive: true })
        // A slow history response must not overwrite a newer turn/status/approval event.
        const runtime = resolveLoadedSessionRuntime(session, requestEventVersion, runtimeEventVersionRef.current)
        if (runtime) {
          setStatus(runtime.status)
          setApprovalQueue((runtime.pendingApprovals ?? []).filter(request =>
            !shouldAutoApproveOnDesktop(host.permissionMode, request)
          ))
        }
        const boundDoc = getSessionWordDoc(sessionId)
        if (boundDoc) {
          // Every retained chat loads history. Only restore the focused chat's
          // binding to an already selected Word tab. WordPane owns the open.
          const { layout } = useLayoutStore.getState()
          const pane = findPaneById(layout.root, layout.focusedPaneId ?? '')
          const chat = pane?.tabs.find(tab => tab.tabId === pane.focusedTabId)?.target
          const word = activeWordTab(useLayoutStore.getState())?.target
          if (chat?.kind === 'chat' && chat.sessionId === sessionId &&
              word?.kind === 'word' && samePath(word.path, boundDoc)) {
            useLinkageStore.getState().setLastTouch(boundDoc, sessionId)
          }
        }
      })
      .catch((err) => console.error('[ChatPane] Failed to load session history:', err))
    return () => {
      cancelled = true
      composerHistoryMountedRef.current = false
      composerHistoryLoadGenerationRef.current += 1
      pendingComposerNavigationRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  useEffect(() => {
    const readAttachmentImage = window.electronAPI?.readAttachmentImage
    if (!readAttachmentImage) return
    const generation = composerPathPreviewGenerationRef.current
    const pending = attachments.filter((attachment): attachment is Extract<ComposerAttachment, { type: 'image' }> & { path: string } =>
      attachment.type === 'image' &&
      typeof attachment.path === 'string' &&
      !attachment.dataUrl &&
      attachment.previewUrl === RESTORED_IMAGE_PLACEHOLDER
    )
    for (const attachment of pending) {
      const path = attachment.path
      const requestKey = `${attachment.id}:${path}`
      if (composerPathPreviewRequestsRef.current.has(requestKey)) continue
      composerPathPreviewRequestsRef.current.add(requestKey)
      void readAttachmentImage(path).then((result) => {
        if (!composerHistoryMountedRef.current || generation !== composerPathPreviewGenerationRef.current || !result.ok || !result.base64 || !result.mime) return
        const dataUrl = `data:${result.mime};base64,${result.base64}`
        setAttachments((current) => current.map((candidate) =>
          candidate.id === attachment.id && candidate.type === 'image'
            ? { ...candidate, dataUrl, previewUrl: dataUrl }
            : candidate
        ))
      }).catch(() => {
        composerPathPreviewRequestsRef.current.delete(requestKey)
      })
    }
  }, [attachments])

  const resetPersistentHistoryCursor = (metadata: ComposerHistoryLogMetadata) => {
    persistentHistoryMetadataRef.current = metadata
    persistentHistoryCacheRef.current.clear()
    persistentHistoryBatchCursorRef.current = null
    persistentHistoryBatchExhaustedRef.current = metadata.entryCount <= 0
    refreshPersistentComposerHistory()
  }

  const loadNextPersistentHistoryBatch = async (): Promise<boolean> => {
    const api = window.electronAPI
    const metadata = persistentHistoryMetadataRef.current
    const lookupBatch = api?.lookupComposerHistoryBatch
    const generation = composerHistoryLoadGenerationRef.current
    if (!metadata || persistentHistoryBatchExhaustedRef.current) return false
    if (persistentHistoryBatchInFlightRef.current) return persistentHistoryBatchInFlightRef.current
    const request = (async () => {
      // Mixed-version hosts may expose metadata + single-offset lookup before
      // the batch endpoint is available. Keep Ctrl+R useful there by reading
      // a bounded older window one offset at a time.
      if (!lookupBatch) {
        if (!api.lookupComposerHistory) return false
        let targetOffset = persistentHistoryCacheRef.current.size > 0
          ? Math.min(...persistentHistoryCacheRef.current.keys()) - 1
          : metadata.entryCount - 1
        let loaded = false
        for (let count = 0; count < COMPOSER_HISTORY_OFFSET_WINDOW && targetOffset >= 0; count++, targetOffset--) {
          await loadPersistentHistoryOffset(targetOffset)
          if (generation !== composerHistoryLoadGenerationRef.current) return false
          loaded = loaded || persistentHistoryCacheRef.current.has(targetOffset)
        }
        if (targetOffset < 0) persistentHistoryBatchExhaustedRef.current = true
        refreshPersistentComposerHistory()
        return loaded
      }
      let cursor: ComposerHistoryBatchCursor | undefined = persistentHistoryBatchCursorRef.current ?? undefined
      for (let attempt = 0; attempt < 3; attempt++) {
        const currentMetadata = persistentHistoryMetadataRef.current
        if (!currentMetadata || currentMetadata.entryCount <= 0) {
          persistentHistoryBatchExhaustedRef.current = true
          return false
        }
        if (!cursor) {
          const cachedOffsets = [...persistentHistoryCacheRef.current.keys()]
          const endOffset = cachedOffsets.length > 0
            ? Math.min(...cachedOffsets) - 1
            : currentMetadata.entryCount - 1
          if (endOffset < 0) {
            persistentHistoryBatchExhaustedRef.current = true
            return false
          }
          cursor = { logId: currentMetadata.logId, endOffset, expectedCount: currentMetadata.entryCount }
        }
        const batch = await lookupBatch(cursor)
        if (generation !== composerHistoryLoadGenerationRef.current) return false
        if (batch.stale) {
          const freshMetadata = await api.getComposerHistoryMetadata?.()
          if (!freshMetadata || generation !== composerHistoryLoadGenerationRef.current) return false
          resetPersistentHistoryCursor(freshMetadata)
          cursor = undefined
          continue
        }
        for (const item of batch.entries) {
          persistentHistoryCacheRef.current.set(item.offset, item.entry
            ? { text: item.entry.text, attachments: item.entry.attachments }
            : null)
        }
        persistentHistoryBatchCursorRef.current = batch.nextOlderCursor ?? null
        persistentHistoryBatchExhaustedRef.current = !batch.nextOlderCursor
        refreshPersistentComposerHistory()
        return batch.entries.length > 0 || Boolean(batch.nextOlderCursor)
      }
      return false
    })()
    let promise: Promise<boolean>
    promise = request.finally(() => {
      if (persistentHistoryBatchInFlightRef.current === promise) persistentHistoryBatchInFlightRef.current = null
    })
    persistentHistoryBatchInFlightRef.current = promise
    return promise
  }

  const loadPersistentHistoryOffset = async (offset: number): Promise<ComposerHistoryEntry | null> => {
    if (offset < 0) return null
    const generation = composerHistoryLoadGenerationRef.current
    if (persistentHistoryCacheRef.current.has(offset)) return persistentHistoryCacheRef.current.get(offset) ?? null
    const inFlight = persistentHistoryLookupInFlightRef.current.get(offset)
    if (inFlight) return inFlight
    const request = (async () => {
      const api = window.electronAPI
      const metadata = persistentHistoryMetadataRef.current
      if (!metadata || offset >= metadata.entryCount) return null
      if (api?.lookupComposerHistory) {
        let currentMetadata = metadata
        for (let attempt = 0; attempt < 2; attempt++) {
          const record = await api.lookupComposerHistory(currentMetadata.logId, offset)
          if (generation !== composerHistoryLoadGenerationRef.current) return null
          if (record) {
            const entry = { text: record.text, attachments: record.attachments }
            persistentHistoryCacheRef.current.set(offset, entry)
            refreshPersistentComposerHistory()
            return entry
          }
          const freshMetadata = await api.getComposerHistoryMetadata?.()
          if (generation !== composerHistoryLoadGenerationRef.current) return null
          if (!freshMetadata || (freshMetadata.logId === currentMetadata.logId && freshMetadata.entryCount === currentMetadata.entryCount)) {
            persistentHistoryCacheRef.current.set(offset, null)
            return null
          }
          resetPersistentHistoryCursor(freshMetadata)
          currentMetadata = freshMetadata
          if (offset >= currentMetadata.entryCount) break
        }
        persistentHistoryCacheRef.current.set(offset, null)
        return null
      }
      if (api?.lookupComposerHistoryBatch) {
        while (!persistentHistoryCacheRef.current.has(offset) && !persistentHistoryBatchExhaustedRef.current) {
          if (!await loadNextPersistentHistoryBatch()) break
        }
        return persistentHistoryCacheRef.current.get(offset) ?? null
      }
      return null
    })()
    let promise: Promise<ComposerHistoryEntry | null>
    promise = request.finally(() => {
      if (persistentHistoryLookupInFlightRef.current.get(offset) === promise) {
        persistentHistoryLookupInFlightRef.current.delete(offset)
      }
    })
    persistentHistoryLookupInFlightRef.current.set(offset, promise)
    return promise
  }

  const hasMorePersistentHistory = () => {
    const metadata = persistentHistoryMetadataRef.current
    if (!metadata || metadata.entryCount <= 0) return false
    if (window.electronAPI?.lookupComposerHistoryBatch) return !persistentHistoryBatchExhaustedRef.current
    if (persistentHistoryCacheRef.current.size === 0) return true
    return [...persistentHistoryCacheRef.current.keys()].some(offset => offset > 0)
  }

  // —— @ 提及候选(§6.7):会话 + 最近文档 ——
  useEffect(() => {
    void (async () => {
      try {
        const sessions = (await window.electronAPI?.listSessions?.(host.workspace || undefined)) || []
        const docs = getRecentWordFiles()
        const used = new Map<string, number>()
        setMentionCandidates([
          ...sessions
            .filter((s) => s.id !== sessionId)
            .slice(0, 10)
            .map((s) => ({
              type: 'session' as const,
              id: s.id,
              name: buildSessionLabel(s.title, s.lastPrompt, s.id, used)
            })),
          ...docs.map((p) => ({ type: 'doc' as const, id: p, name: p.split(/[\/]/).pop() || p }))
        ])
      } catch {}
    })()
  }, [host.workspace])

  // 拖会话 tab 到本输入框 → 注入委派 token(§6.7/条目28)
  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent<{ composerSessionId: string; droppedSessionId: string }>).detail
      if (!d || d.composerSessionId !== sessionId) return
      const cand = mentionCandidates.find((c) => c.type === 'session' && c.id === d.droppedSessionId)
      const token = cand ? `@${cand.name} ` : `@${d.droppedSessionId.slice(0, 8)} `
      setPromptInput((prev) => (prev.startsWith('@') ? prev : token + prev))
    }
    window.addEventListener('nexus-composer-mention', handler)
    return () => window.removeEventListener('nexus-composer-mention', handler)
  }, [sessionId, mentionCandidates])

  // 接收产物画板选中文本提问或快速填词
  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent<{ text: string }>).detail
      if (d?.text) {
        setPromptInput(d.text)
        const ta = document.querySelector('textarea') as HTMLTextAreaElement | null
        if (ta) {
          ta.focus()
          setTimeout(() => {
            ta.setSelectionRange(d.text.length, d.text.length)
          }, 0)
        }
      }
    }
    window.addEventListener('nexus-composer-prefill', handler)
    return () => window.removeEventListener('nexus-composer-prefill', handler)
  }, [])

  // Retained tabs can all hear the event. Only an available, focused composer
  // may claim it, and the review must never submit or replace an existing draft.
  useEffect(() => {
    if (!active) return
    function appendReview(event: Event) {
      if (event.defaultPrevented || sendingRef.current) return
      const { layout,workspaceId } = useLayoutStore.getState()
      const pane = findPaneById(layout.root,layout.focusedPaneId ?? '')
      const focused = pane?.tabs.find(tab=>tab.tabId===pane.focusedTabId)?.target
      const primary = collectPanes(layout.root)[0]
      const target = focused?.kind === 'chat' ? focused : primary?.tabs.find(tab => tab.tabId === primary.focusedTabId)?.target
      if (target?.kind !== 'chat' || target.sessionId !== sessionId ||
          (workspaceId ?? undefined) !== host.workspaceId) return
      const value = (event as CustomEvent<{text?:string}>).detail?.text
      const input = scrollContainerRef.current?.parentElement?.querySelector<HTMLTextAreaElement>('.ns-composer textarea')
      if (!input || input.disabled || input.readOnly || typeof value !== 'string' || !value.trim()) return
      event.preventDefault()
      setPromptInput(current=>current ? current+'\n\n'+value : value)
      requestAnimationFrame(()=>{
        if (input.isConnected) {
          input.focus()
          input.setSelectionRange(input.value.length,input.value.length)
        }
      })
    }
    window.addEventListener('nexus-review-draft',appendReview)
    return ()=>window.removeEventListener('nexus-review-draft',appendReview)
  },[active,host.workspaceId,sessionId])

  // —— 滚动跟随 ——
  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el) return
    const follower = createScrollFollower(el)
    scrollFollowerRef.current = follower
    return () => {
      follower.detach()
      scrollFollowerRef.current = null
    }
  }, [])

  useEffect(() => {
    scrollFollowerRef.current?.follow()
  }, [messages, approvalQueue])

  // —— 会话级副作用:status/审批/docx 联动(仅本会话事件)——
  useEffect(() => {
    const unsubscribe = sessionEventBus.subscribe(sessionId, (event: AgentEvent) => {
      if (['turn_started', 'turn_snapshot', 'status_change', 'approval_required', 'error'].includes(event.type)) {
        runtimeEventVersionRef.current++
      }
      if (event.type === 'turn_started') {
        pendingDocTargets.current.clear()
        completedDocTarget.current = null
        setStatus('thinking')
        setApprovalQueue([])
      } else if (event.type === 'status_change') {
        setStatus(event.status)
        if (TERMINAL_STATUSES.includes(event.status)) {
          const target = completedDocTarget.current
          pendingDocTargets.current.clear()
          completedDocTarget.current = null
          if (event.status === 'completed' && target?.sessionId === sessionId) {
            const link = useLinkageStore.getState()
            link.setLastTouch(target.path, sessionId)
            if (!activeWordTab(useLayoutStore.getState()) && !link.isSuppressed(target.path) && !link.pathToTab[normalizeKeyPath(target.path)]) {
              placeWordTab(target.path)
            }
          }
          setApprovalQueue([])
          host.notifyFilesDirty()
        }
      } else if (event.type === 'error') {
        pendingDocTargets.current.clear()
        completedDocTarget.current = null
        setStatus('error')
        setApprovalQueue([])
      } else if (event.type === 'approval_resolved') {
        setApprovalQueue(queue => removeApproval(queue, event.requestId))
      } else if (event.type === 'approval_required') {
        // 与全局自动响应互斥。手机指定权限的任务仍需显示人工审批卡。
        if (!shouldAutoApproveOnDesktop(host.permissionMode, event.request)) {
          setApprovalQueue(queue => appendApproval(queue, event.request))
        }
      } else if (event.type === 'tool_call_start') {
        // Opening the target here turns a closed-file lease into LIVE_DOCUMENT
        // before its transaction commits. Only follow a successful edit at turn end.
        const { name, id, arguments: args } = event.toolCall
        if (name.startsWith('docx_') && name !== 'docx_create' && !activeWordTab(useLayoutStore.getState()) &&
            typeof args?.filePath === 'string' && args.filePath) {
          pendingDocTargets.current.set(id, { name, path: args.filePath, sessionId })
        }
      } else if (event.type === 'tool_call_complete') {
        const result = event.result
        const target = pendingDocTargets.current.get(result.toolCallId)
        pendingDocTargets.current.delete(result.toolCallId)
        if (target?.sessionId === sessionId && target.name === result.name &&
            !result.isError && !result.error && committedClosedDoc(result.name, result.output)) {
          completedDocTarget.current = target
        }
        // R5 正名双覆盖：Bash/Read/Write/Edit/Glob/Grep/LS + 旧名
        const n = event.result.name
        if (
          ['Bash', 'run_command', 'Write', 'Edit', 'Read', 'Grep', 'Glob', 'LS'].includes(n) ||
          n.includes('file') ||
          n.includes('File') ||
          n.startsWith('docx_')
        ) {
          host.notifyFilesDirty()
        }
      }
    })
    return unsubscribe
  }, [sessionId, host])

  // 文档跟随使用辅助区，不覆盖主会话。
  const placeWordTab = (path: string) => {
    const pane = showSideTool({kind:'word', path})
    useLinkageStore.getState().setPanePreference(sessionId, pane)
  }

  // —— 发送(按会话)——
  const submitPrompt = useCallback(
    async (text: string, currentAttachments: ComposerAttachment[] = attachments) => {
      const prompt = text.trim()
      const generation = composerHistoryLoadGenerationRef.current
      if ((!prompt && currentAttachments.length === 0) || sendingRef.current === generation || statusRef.current === 'thinking' || statusRef.current === 'tool_executing') return
      sendingRef.current = generation
      const sameComposer = () => composerHistoryMountedRef.current && composerHistoryLoadGenerationRef.current === generation
      composerHistoryIndexRef.current = null
      composerDraftRef.current = null
      composerLastRecalledTextRef.current = null
      composerSearchRef.current = null
      pendingComposerSearchRef.current = null
      composerSearchSeenRef.current = new Set()
      composerSearchDraftRef.current = null
      composerSearchMatchesRef.current = []
      composerSearchMatchPositionRef.current = -1
      setComposerSearchStatus(null)
      try {
        // 斜杠命令（Artifacts 启用时）：/artifacts 只打开列表模态，不进入对话
        if (useArtifactStore.getState().enabled && isArtifactsCommand(prompt)) {
          setPromptInput('')
          useArtifactStore.getState().openGallery()
          return
        }
        // Capture the original chat and the visible document before the first await.
        // The singleton editor and the current desktop workspace can both change in flight.
        const saved = submissionBinding.current?.id === sessionId ? submissionBinding.current : null
        const { catalog } = useWorkspaceCatalog.getState()
        // An unassigned legacy record cannot inherit the currently selected sibling.
        const workspaceId = saved?.workspaceId ?? catalog?.sessionWorkspaces[sessionId] ?? (saved ? null : host.workspaceId ?? null)
        const owner = catalog?.workspaces.find(w => w.id === workspaceId)
        const workspacePath = saved?.workspacePath ?? owner?.path ?? host.workspace
        const stop = ++writingStop.current
        const freeze = workspaceId && samePath(workspacePath, host.workspace)
          ? freezeActiveWordTurn(workspaceId, sessionId, () => stop === writingStop.current && sameComposer())
          : null
        if (!freeze) {
          const state = useLayoutStore.getState()
          if (!activeWordTab(state) && collectPanes(state.layout.root).some(p => !p.hidden &&
              p.tabs.some(t => t.tabId === p.focusedTabId && t.target.kind === 'word'))) {
            showToast('没有明确的活动文档，本次仅发送聊天消息。如需操作，请先选中文档和内容。', 'error')
          }
        }
        scrollFollowerRef.current?.forceFollow()
        if (statusRef.current === 'awaiting_confirmation') {
          try {
            await window.electronAPI?.abort?.(sessionId)
          } catch {}
        }
        // @ 引用语义(§6.7):@会话 = 把该会话近期内容作为上下文拉进本任务,由本会话 agent 回答。
        // 不委派、不跨 pane;被引用会话只是素材。
        const resolvedEarly = resolveMentions(prompt, mentionCandidates)
        const referencedSessionIds = resolvedEarly.delegatedSessionIds
        const cleanPrompt = stripMentionTokens(prompt, mentionCandidates) || prompt
        const now = Date.now()

        // 组装引用上下文块(每个被引用会话一份,受预算约束)
        let referenceContext = ''
        for (const rid of referencedSessionIds) {
          try {
            const ref = await window.electronAPI?.getSession?.(rid)
            if (ref?.messages?.length) {
              referenceContext += '\n\n' + buildSessionReferenceBlock(ref.title || '会话', ref.messages)
            }
          } catch {}
        }
        if (referencedSessionIds.length > 0 && !referenceContext) {
          referenceContext = '\n\n(引用的会话暂无可读内容)'
        }

        // 组装附件/折叠代码片段上下文
        const { outgoingPrompt: baseOutgoing, displayPrompt } = buildPromptsWithAttachments(cleanPrompt, currentAttachments)
        const persistedAttachments = await toChatAttachments(currentAttachments)
        // /slides /design /doc → 引擎侧展开为模板提示词；聊天气泡保留用户原文
        const slashExpanded = useArtifactStore.getState().enabled ? expandSlashCommand(cleanPrompt) : null

        let outgoingPrompt = (slashExpanded ?? baseOutgoing) + referenceContext
        // @仅文档 → 上下文随本会话任务注入(评审缺口修复)
        const resolvedDocs = resolveMentions(prompt, mentionCandidates)
        if (resolvedDocs.delegatedSessionIds.length === 0 && resolvedDocs.docPaths.length > 0) {
          outgoingPrompt += '\n\n【涉及文档】(可直接用 docx 工具读写):\n' + resolvedDocs.docPaths.map((p) => '- ' + p).join('\n')
        }
        const ready = freeze ? await freeze() : null
        const writing = ready?.()
        if (freeze && !writing) {
          if (sameComposer()) showToast('活动文档或选区已经变化，请重新选择后发送。', 'error')
          return
        }
        let acceptedRun: string | undefined
        try {
          const accepted = await window.electronAPI.sendMessage(outgoingPrompt, workspacePath, sessionId,
            displayPrompt, persistedAttachments, workspaceId, writing?.turn)
          acceptedRun = accepted?.runId
        } finally {
          writing?.accept(acceptedRun)
        }
        if (sameComposer()) {
          setPromptInput(value => value === text ? '' : value)
          setAttachments(value => value === currentAttachments ? [] : value)
        }
        if (!title || title === 'New Conversation' || title === 'New Session') {
          const derived = extractSessionTitle([{ id: 'temp', role: 'user', content: displayPrompt || prompt, timestamp: now }])
          if (sameComposer()) setTitle(derived)
          useSessionMetaStore.getState().setSessionTitle(sessionId, derived)
        }
        const historyEntry = { text: cleanPrompt, attachments: persistedAttachments }
        if (window.electronAPI?.appendComposerHistory) {
          try {
            const appended = await window.electronAPI.appendComposerHistory(sessionId, historyEntry)
            if (appended && sameComposer()) setPersistentComposerHistory(previous => {
              const next = mergeComposerHistory([], [...previous, historyEntry])
              persistentComposerHistoryRef.current = next
              return next
            })
          } catch {
            if (sameComposer()) setPersistentComposerHistory(previous => {
              const next = rememberComposerHistory([...previous, historyEntry])
              persistentComposerHistoryRef.current = next
              return next
            })
          }
        } else if (sameComposer()) {
          setPersistentComposerHistory(previous => {
            const next = rememberComposerHistory([...previous, historyEntry])
            persistentComposerHistoryRef.current = next
            return next
          })
        }
      } catch (err) {
        if (sameComposer()) setStatus('error')
        console.error('[ChatPane] Send failed:', err)
      } finally {
        if (sendingRef.current === generation) sendingRef.current = null
      }
    },
    [sessionId, host.workspace, host.workspaceId, title, mentionCandidates, attachments]
  )

  const applyComposerSearch = (query: string, history: ReturnType<typeof buildComposerHistory>) => {
    const beforeIndex = composerSearchMatchesRef.current.length > 0
      ? composerSearchRef.current?.beforeIndex ?? history.length
      : history.length
    const match = findPreviousComposerHistory(history, query, beforeIndex, composerSearchSeenRef.current)
    if (!match) {
      composerSearchRef.current = { query, beforeIndex }
      setComposerSearchStatus('反向搜索: ' + (query || '全部') + '（' + (composerSearchSeenRef.current.size ? '已到边界' : '无匹配') + '）')
      return false
    }
    composerSearchSeenRef.current.add(match.entry.text)
    composerSearchMatchesRef.current = [
      ...composerSearchMatchesRef.current,
      { index: match.index, entry: match.entry }
    ]
    composerSearchMatchPositionRef.current = composerSearchMatchesRef.current.length - 1
    composerSearchRef.current = { query, beforeIndex: match.index }
    composerHistoryIndexRef.current = match.index
    composerLastRecalledTextRef.current = match.entry.text
    setPromptInput(match.entry.text)
    setAttachments(restoreComposerAttachments(match.entry.attachments))
    setComposerSearchStatus('反向搜索: ' + (query || '全部'))
    return true
  }

  const runComposerSearch = async (query: string, count = 1) => {
    try {
      for (let step = 0; step < count; step++) {
        let found = false
        while (composerSearchRef.current?.query === query) {
          found = applyComposerSearch(query, mergeComposerHistory(buildComposerHistory(messagesRef.current), persistentComposerHistoryRef.current))
          if (found || !hasMorePersistentHistory()) break
          setComposerSearchStatus('反向搜索: ' + (query || '全部') + '（正在加载历史）')
          if (!await loadNextPersistentHistoryBatch()) break
          if (composerSearchRef.current?.query !== query) return
          composerSearchRef.current = {
            query,
            beforeIndex: mergeComposerHistory(buildComposerHistory(messagesRef.current), persistentComposerHistoryRef.current).length
          }
        }
        if (!found || composerSearchRef.current?.query !== query) return
      }
    } catch {
      if (composerHistoryMountedRef.current) setComposerSearchStatus('历史读取失败')
    }
  }

  const runComposerNewerSearch = async (query: string, selectedEntry: ComposerHistoryEntry): Promise<boolean> => {
    if (persistentHistoryNewerSearchInFlightRef.current) {
      setComposerSearchStatus('反向搜索: ' + (query || '全部') + '（正在加载历史）')
      return false
    }
    const generation = composerHistoryLoadGenerationRef.current
    const request = (async () => {
      const matchesQuery = (entry: ComposerHistoryEntry) => {
        const normalized = query.trim().toLocaleLowerCase()
        return !normalized || entry.text.toLocaleLowerCase().includes(normalized)
      }
      const selectMatch = (entry: ComposerHistoryEntry) => {
        if (generation !== composerHistoryLoadGenerationRef.current || composerSearchRef.current?.query !== query) return false
        const history = mergeComposerHistory(buildComposerHistory(messagesRef.current), persistentComposerHistoryRef.current)
        const index = history.findIndex(candidate => sameComposerHistoryEntry(candidate, entry))
        if (index < 0) return false
        const existing = composerSearchMatchesRef.current.findIndex(match => sameComposerHistoryEntry(match.entry, entry))
        const position = existing >= 0 ? existing : 0
        if (existing < 0) {
          composerSearchMatchesRef.current = [
            { index, entry },
            ...composerSearchMatchesRef.current
          ]
        }
        composerSearchMatchPositionRef.current = position
        composerSearchRef.current = { query, beforeIndex: index }
        composerHistoryIndexRef.current = index
        composerLastRecalledTextRef.current = entry.text
        composerSearchSeenRef.current.add(entry.text)
        setPromptInput(entry.text)
        setAttachments(restoreComposerAttachments(entry.attachments))
        setComposerSearchStatus('反向搜索: ' + (query || '全部'))
        return true
      }

      const currentHistory = mergeComposerHistory(buildComposerHistory(messagesRef.current), persistentComposerHistoryRef.current)
      const selectedIndex = currentHistory.findIndex(entry => sameComposerHistoryEntry(entry, selectedEntry))
      for (let index = selectedIndex + 1; index < currentHistory.length; index++) {
        const entry = currentHistory[index]
        if (matchesQuery(entry) && !composerSearchSeenRef.current.has(entry.text)) return selectMatch(entry)
      }

      const selectedOffset = [...persistentHistoryCacheRef.current.entries()]
        .find(([, entry]) => entry && sameComposerHistoryEntry(entry, selectedEntry))?.[0]
      const metadata = persistentHistoryMetadataRef.current
      const lookup = window.electronAPI?.lookupComposerHistory
      if (selectedOffset === undefined || !metadata || !lookup) {
        if (composerHistoryMountedRef.current && composerSearchRef.current?.query === query) {
          setComposerSearchStatus('反向搜索: ' + (query || '全部') + '（已到边界）')
        }
        return false
      }
      setComposerSearchStatus('反向搜索: ' + (query || '全部') + '（正在加载历史）')
      for (let offset = selectedOffset + 1; offset < metadata.entryCount; offset++) {
        const entry = await loadPersistentHistoryOffset(offset)
        if (generation !== composerHistoryLoadGenerationRef.current || composerSearchRef.current?.query !== query) return false
        if (entry && matchesQuery(entry) && !composerSearchSeenRef.current.has(entry.text)) return selectMatch(entry)
      }
      if (composerHistoryMountedRef.current && composerSearchRef.current?.query === query) {
        setComposerSearchStatus('反向搜索: ' + (query || '全部') + '（已到边界）')
      }
      return false
    })()
    let promise: Promise<boolean>
    promise = request.finally(() => {
      if (persistentHistoryNewerSearchInFlightRef.current === promise) {
        persistentHistoryNewerSearchInFlightRef.current = null
      }
    })
    persistentHistoryNewerSearchInFlightRef.current = promise
    return promise
  }

  const recallOlderPersistentHistory = async () => {
    if (pendingComposerNavigationRef.current) {
      setComposerSearchStatus('正在加载历史')
      return
    }
    const generation = composerHistoryLoadGenerationRef.current
    pendingComposerNavigationRef.current = true
    setComposerSearchStatus('正在加载历史')
    let failed = false
    try {
      let targetOffset = persistentHistoryCacheRef.current.size > 0
        ? Math.min(...persistentHistoryCacheRef.current.keys()) - 1
        : (persistentHistoryMetadataRef.current?.entryCount ?? 0) - 1
      for (let attempt = 0; attempt < 64 && targetOffset >= 0; attempt++) {
        const entry = await loadPersistentHistoryOffset(targetOffset)
        if (generation !== composerHistoryLoadGenerationRef.current) return
        if (entry) {
          const history = mergeComposerHistory(buildComposerHistory(messagesRef.current), persistentComposerHistoryRef.current)
          const index = history.indexOf(entry)
          if (index >= 0) {
            composerHistoryIndexRef.current = index
            composerLastRecalledTextRef.current = entry.text
            setPromptInput(entry.text)
            setAttachments(restoreComposerAttachments(entry.attachments))
            return
          }
        }
        const cachedOffsets = [...persistentHistoryCacheRef.current.keys()]
        targetOffset = cachedOffsets.length > 0 ? Math.min(...cachedOffsets) - 1 : -1
      }
    } catch {
      failed = true
    } finally {
      if (generation === composerHistoryLoadGenerationRef.current) {
        pendingComposerNavigationRef.current = false
        setComposerSearchStatus(failed ? '历史读取失败' : null)
      }
    }
  }

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const history = mergeComposerHistory(buildComposerHistory(messages), persistentComposerHistory)
    if (e.ctrlKey && e.key.toLowerCase() === 'r') {
      e.preventDefault()
      const search = composerSearchRef.current
      if (!search) {
        composerSearchDraftRef.current = { text: promptInput, attachments }
        composerSearchMatchesRef.current = []
        composerSearchMatchPositionRef.current = -1
      }
      const query = search?.query ?? promptInput
      if (!composerHistoryLoadedRef.current) {
        composerSearchRef.current = { query, beforeIndex: history.length }
        setComposerSearchStatus('反向搜索: ' + (query || '全部') + '（正在加载历史）')
        const generation = composerHistoryLoadGenerationRef.current
        const pending = pendingComposerSearchRef.current
        if (pending && pending.generation === generation && pending.query === query) {
          pending.count += 1
        } else {
          pendingComposerSearchRef.current = { query, count: 1, generation, scheduled: false }
        }
        const request = pendingComposerSearchRef.current
        if (request && !request.scheduled) {
          request.scheduled = true
          void composerHistoryReadyRef.current.then(() => {
            const current = pendingComposerSearchRef.current
            if (!current || current.generation !== generation || current.query !== query || composerSearchRef.current?.query !== query) return
            pendingComposerSearchRef.current = null
            void runComposerSearch(query, current.count)
          })
        }
        return
      }
      composerSearchRef.current = composerSearchRef.current ?? { query, beforeIndex: history.length }
      void runComposerSearch(query)
      return
    }
    if (e.ctrlKey && e.key.toLowerCase() === 's' && composerSearchRef.current) {
      e.preventDefault()
      const position = composerSearchMatchPositionRef.current
      if (position <= 0) {
        const search = composerSearchRef.current
        const waitingForHistory = persistentHistoryBatchInFlightRef.current !== null ||
          persistentHistoryNewerSearchInFlightRef.current !== null ||
          pendingComposerSearchRef.current?.query === search.query
        if (waitingForHistory) {
          setComposerSearchStatus('反向搜索: ' + (search.query || '全部') + '（正在加载历史）')
          return
        }
        const selected = composerSearchMatchesRef.current[0]
        if (position === 0 && selected) {
          void runComposerNewerSearch(search.query, selected.entry)
          return
        }
        setComposerSearchStatus('反向搜索: ' + (search.query || '全部') + '（已到边界）')
        return
      }
      const next = composerSearchMatchesRef.current[position - 1]
      if (!next) return
      const currentHistory = mergeComposerHistory(buildComposerHistory(messagesRef.current), persistentComposerHistoryRef.current)
      const currentIndex = currentHistory.findIndex(entry => sameComposerHistoryEntry(entry, next.entry))
      if (currentIndex < 0) return
      composerSearchMatchPositionRef.current = position - 1
      composerSearchRef.current = { query: composerSearchRef.current.query, beforeIndex: currentIndex }
      composerHistoryIndexRef.current = currentIndex
      composerLastRecalledTextRef.current = next.entry.text
      setPromptInput(next.entry.text)
      setAttachments(restoreComposerAttachments(next.entry.attachments))
      setComposerSearchStatus('反向搜索: ' + (composerSearchRef.current.query || '全部'))
      return
    }
    if (e.key === 'Escape' && composerSearchRef.current) {
      e.preventDefault()
      const draft = composerSearchDraftRef.current
      composerSearchRef.current = null
      pendingComposerSearchRef.current = null
      composerSearchSeenRef.current = new Set()
      composerSearchDraftRef.current = null
      composerSearchMatchesRef.current = []
      composerSearchMatchPositionRef.current = -1
      composerHistoryIndexRef.current = null
      composerLastRecalledTextRef.current = null
      setComposerSearchStatus(null)
      if (draft) {
        setPromptInput(draft.text)
        setAttachments(draft.attachments)
      }
      return
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      composerSearchRef.current = null
      pendingComposerSearchRef.current = null
      composerSearchSeenRef.current = new Set()
      composerSearchMatchesRef.current = []
      composerSearchMatchPositionRef.current = -1
      setComposerSearchStatus(null)
      const browsing = composerHistoryIndexRef.current !== null
      const canNavigate = shouldHandleComposerNavigation(
        promptInput,
        e.currentTarget.selectionStart,
        e.currentTarget.selectionEnd,
        composerLastRecalledTextRef.current,
        history.length > 0
      )
      if (e.key === 'ArrowUp' && hasMorePersistentHistory() &&
        ((!browsing && history.length === 0) || (browsing && composerHistoryIndexRef.current === 0))) {
        e.preventDefault()
        if (!browsing) composerDraftRef.current = { text: promptInput, attachments }
        void recallOlderPersistentHistory()
        return
      }
      if (history.length > 0 && ((e.key === 'ArrowUp' && canNavigate) || (e.key === 'ArrowDown' && browsing))) {
        e.preventDefault()
        if (!browsing) {
          composerDraftRef.current = { text: promptInput, attachments }
          composerHistoryIndexRef.current = history.length
        }
        const current = composerHistoryIndexRef.current ?? history.length
        const next = e.key === 'ArrowUp' ? current - 1 : current + 1
        if (next >= 0 && next < history.length) {
          const entry = history[next]
          composerHistoryIndexRef.current = next
          composerLastRecalledTextRef.current = entry.text
          setPromptInput(entry.text)
          setAttachments(restoreComposerAttachments(entry.attachments))
        } else if (e.key === 'ArrowDown' && next >= history.length) {
          const draft = composerDraftRef.current ?? { text: '', attachments: [] }
          composerHistoryIndexRef.current = null
          composerDraftRef.current = null
          composerLastRecalledTextRef.current = null
          setPromptInput(draft.text)
          setAttachments(draft.attachments)
        } else if (e.key === 'ArrowUp' && next < 0 && hasMorePersistentHistory()) {
          void recallOlderPersistentHistory()
        }
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void submitPrompt(promptInput, attachments)
    }
  }

  const handleComposerChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (composerSearchRef.current) {
      const history = mergeComposerHistory(buildComposerHistory(messages), persistentComposerHistory)
      const query = e.target.value
      pendingComposerSearchRef.current = null
      composerSearchRef.current = { query, beforeIndex: history.length }
      composerSearchSeenRef.current = new Set()
      composerSearchMatchesRef.current = []
      composerSearchMatchPositionRef.current = -1
      composerHistoryIndexRef.current = null
      composerLastRecalledTextRef.current = null
      setComposerSearchStatus('反向搜索: ' + (query || '全部'))
      setPromptInput(query)
      return
    }
    if (composerHistoryIndexRef.current !== null) {
      composerHistoryIndexRef.current = null
      composerDraftRef.current = null
    }
    composerLastRecalledTextRef.current = null
    composerSearchRef.current = null
    pendingComposerSearchRef.current = null
    composerSearchSeenRef.current = new Set()
    composerSearchDraftRef.current = null
    composerSearchMatchesRef.current = []
    composerSearchMatchPositionRef.current = -1
    setComposerSearchStatus(null)
    setPromptInput(e.target.value)
  }
  // 分支/Fork 共享防重入锁:连点/双击只产生一个副本(否则重复会话 + 并发同名竞态)
  const forkInFlightRef = useRef(false)

  // 官方 /branch 语义:从此消息创建分支会话并切换过去(原会话保留)
  const handleBranchMessage = useCallback(
    async (messageId: string) => {
      if (forkInFlightRef.current) return
      forkInFlightRef.current = true
      try {
        const created = await window.electronAPI?.forkSession?.(sessionId, messageId)
        if (created) {
          useLayoutStore.getState().openTab({ kind: 'chat', sessionId: created.id })
          // 分支会话同样要进侧栏列表(官方 sessions.md:分叉会话 "appear as separate rows")
          window.dispatchEvent(new CustomEvent('nexus-sessions-changed'))
        } else {
          showToast('创建分支失败:未找到该消息之前的对话', 'error')
        }
      } catch (err) {
        console.error('[ChatPane] Branch failed:', err)
        showToast(`创建分支失败:${(err as Error)?.message || '未知错误'}`, 'error')
      } finally {
        forkInFlightRef.current = false
      }
    },
    [sessionId]
  )

  // 官方 /fork 语义:从此消息复制出新会话,但留在当前继续;
  // 侧栏经 nexus-sessions-changed 窗口事件感知新会话(跨组件解耦),toast 给出即时反馈
  const handleForkCopyMessage = useCallback(
    async (messageId: string) => {
      if (forkInFlightRef.current) return
      forkInFlightRef.current = true
      try {
        const created = await window.electronAPI?.forkSession?.(sessionId, messageId)
        if (created) {
          window.dispatchEvent(new CustomEvent('nexus-sessions-changed'))
          showToast(`已复制到新会话「${created.title || created.id.slice(0, 8)}」,可在侧栏打开`)
        } else {
          showToast('复制到新会话失败:未找到该消息之前的对话', 'error')
        }
      } catch (err) {
        console.error('[ChatPane] Fork copy failed:', err)
        showToast(`复制到新会话失败:${(err as Error)?.message || '未知错误'}`, 'error')
      } finally {
        forkInFlightRef.current = false
      }
    },
    [sessionId]
  )

  const handleAbort = useCallback(async () => {
    ++writingStop.current
    try {
      await window.electronAPI?.abort?.(sessionId)
    } catch (e) {
      console.error('[ChatPane] Failed to abort:', e)
    }
  }, [sessionId])

  const empty = messages.length === 0
  return (
    <div className="flex flex-col h-full min-h-0 chat-pane-container ns-chat" data-empty={empty}
      data-testid={`chat-pane-${sessionId}`}>
      <div ref={scrollContainerRef} className="chat-scroll flex-1 relative overflow-y-auto">
        {empty ? (
          <div className="ns-welcome">
            <h1>{text('What are we working on?')}</h1>
            <button onClick={host.onChangeWorkspace} title={host.workspace || t.projectOrFolder}>
              <FolderOpen size={16} />
              <span className="truncate">{host.workspace?.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || t.projectOrFolder}</span>
              <ChevronDown size={13} />
            </button>
          </div>
        ) : (
          <ChatTimeline messages={messages} onBranchMessage={handleBranchMessage} onForkCopyMessage={handleForkCopyMessage} streamInstant={!active} />
        )}
        {(chatState.todos?.length ?? 0) > 0 && <TodoCard todos={chatState.todos!} status={status} />}
      </div>

      {approvalQueue.length > 0 && approvalQueue[0] ? (
        /* 有待审批时卡片顶替输入框（同一位置二选一），响应后输入框原位恢复 */
        <div className="chat-content pb-4 shrink-0">
          <ApprovalCard
            key={JSON.stringify([sessionId, approvalQueue[0].expectedRunId, approvalQueue[0].id])}
            request={approvalQueue[0]}
            pendingBehind={approvalQueue.length - 1}
            onRespond={(approved, reason, updatedInput, decision, rulePrefix) => {
              // 显式指向本会话，避免同名请求在多个会话间误路由。
              const answered = approvalQueue[0]
              const outcome = window.electronAPI?.respondApproval?.(answered.id, approved, reason, updatedInput, decision, rulePrefix, sessionId, answered.expectedRunId)
              if (outcome) void outcome
                .then(ok => { if (ok === false) console.warn('[ChatPane] approval not routed (stale id):', answered.id) })
                .catch(error => console.warn('[ChatPane] approval respond failed:', error))
              setApprovalQueue(queue => removeApproval(queue, answered.id))
              // 任务列表「等待确认」胶囊：响应即递减（App 全局计数源）
              window.dispatchEvent(new CustomEvent('nexus:approval-responded', { detail: sessionId }))
            }}
          />
        </div>
      ) : (
          <ComposerDropArea sessionId={sessionId}>
          <FloatingInputDock
            active={active}
            sessionId={sessionId}
            contextUsage={chatState.contextUsage}
            promptInput={promptInput}
            attachments={attachments}
            onAttachmentsChange={setAttachments}
            onChange={handleComposerChange}
            onKeyDown={handleComposerKeyDown}
            onSend={() => void submitPrompt(promptInput, attachments)}
            onAbort={handleAbort}
            onScrollToBottom={() => scrollFollowerRef.current?.forceFollow()}
            currentModelId={host.currentModelId}
            currentProviderId={host.currentProviderId}
            onModelChange={host.onModelChange}
            reasoningEffort={host.reasoningEffort}
            onReasoningEffortChange={host.onReasoningEffortChange}
            status={status}
            onOpenSettings={host.onOpenSettings}
            providers={host.providers}
            permissionMode={host.permissionMode}
            onPermissionModeChange={host.onPermissionModeChange}
            mentionCandidates={mentionCandidates}
            historySearchStatus={composerSearchStatus}
          />
          </ComposerDropArea>
      )}
      {empty && !approvalQueue.length && (
        <div className="ns-suggestions">
          {[t.ideaDailyBriefing, t.ideaOrganizeInbox, t.ideaCustomizeCowork].map(idea => (
            <button key={idea} onClick={() => void submitPrompt(idea)}>{idea}</button>
          ))}
        </div>
      )}
    </div>
  )
}

/** composer 落点区(§6.7/条目28):拖会话 tab 到输入框 = 引用该会话 */
function ComposerDropArea({ sessionId, children }: { sessionId: string; children: React.ReactNode }) {
  const composerDrop = useDroppable({
    id: `composer:${sessionId}`,
    data: { kind: 'composer', sessionId }
  })
  return (
    <div
      ref={composerDrop.setNodeRef}
      className={`shrink-0 ${composerDrop.isOver ? 'ring-2 ring-inset ring-blue-300 rounded-b-2xl' : ''}`}
      data-testid={`composer-drop-${sessionId}`}
    >
      {children}
    </div>
  )
}






