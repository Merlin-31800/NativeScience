import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Users } from 'lucide-react'
import { ChatTimeline, type ChatTimelineProcessData } from '../ChatTimeline'
import { FloatingInputDock } from '../FloatingInputDock'
import { ApprovalCard } from '../ApprovalCard'
import { CatHandoffModal } from './CatHandoffModal'
import { CatAvatarBadge } from './CatAvatarBadge'
import { useCatsText } from '../../i18n/cats'
import type { MentionCandidate } from '../../utils/mentions'
import {
  catsApi,
  catsMetaApi,
  catsRelayApi,
  isHumanGroupMessage,
  openCatsEventStream,
  type CatRecord,
  type CatsChatMessageEvent,
  type CatsRunUpdatedEvent,
  type GroupDetailResponse,
  type GroupMessage,
} from '../../services/catsApi'
import type { GroupTurnRecord } from '@shared/catsRelay'
import {
  neutralizeUpstreamMentions,
  resolveInlineMentionIds,
  truncateGroupBody,
} from '@shared/catsMentions'
import type { ApprovalRequest, ChatMessage } from '@shared/types'
import { redactFailureMessage } from './redact'
import { formatCatsError } from './errors'
import { useCatsPendingApprovals } from './useCatsPendingApprovals'
import { isActiveCatGroupTurnStatus } from './catsRunStatus'

const EMPTY_PROVIDERS: NonNullable<React.ComponentProps<typeof FloatingInputDock>['providers']> = []

/**
 * Failure state assembled from the Cats SSE stream for one relay step run.
 * Mirrors single-Cat Home Chat: the failed assistant `chat.message` row supplies
 * the bubble body, `run.updated` supplies `error_message`, and the renderer
 * folds them into a normal timeline message instead of a bespoke error banner.
 */
interface GroupRunNotice {
  turnId: string
  catId: string
  runId: string
  content: string
  errorMessage: string | null
  interrupted: boolean
  createdAt: string
  messageId: string
}

export function resolveMentionIds(body: string, candidates: MentionCandidate[]): string[] {
  return resolveInlineMentionIds(
    body,
    candidates.map(candidate => ({ catId: candidate.id, displayName: candidate.name }))
  )
}

function mapGroupMessage(
  message: GroupMessage,
  catsById: Map<string, CatRecord>,
  avatarsByCatId: Record<string, string>,
  avatarHashesByCatId: Record<string, string | null>,
  userMessageIds: Set<string>,
  messageDurations: Record<string, number>,
  messageRuns: Record<string, string>,
  unknownCatLabel: string
): ChatMessage {
  const parsed = Date.parse(message.created_at)
  // Missing/invalid timestamps stay NaN so ChatTimeline skips the <time> node instead of faking "now".
  const timestamp = Number.isFinite(parsed) ? parsed : Number.NaN
  const isHumanUser = isHumanGroupMessage(message, userMessageIds)
  if (isHumanUser) {
    return {
      id: message.message_id,
      role: 'user',
      content: message.body,
      timestamp,
    }
  }
  const authorId = message.sender_cat_id
  const author = catsById.get(authorId)
  // Prefer upstream duration_ms when present; otherwise use the host-persisted real
  // step_ms for this posted message. Unknown durations stay undefined (hidden in UI).
  const upstreamWorkedMs =
    typeof message.duration_ms === 'number' && Number.isFinite(message.duration_ms) && message.duration_ms >= 0
      ? message.duration_ms
      : undefined
  const localStepMs = messageDurations[message.message_id]
  const workedMs =
    upstreamWorkedMs ??
    (typeof localStepMs === 'number' && Number.isFinite(localStepMs) && localStepMs >= 0 ? localStepMs : undefined)
  const runId = typeof messageRuns[message.message_id] === 'string' ? messageRuns[message.message_id] : undefined
  return {
    id: message.message_id,
    role: 'assistant',
    content: message.body,
    timestamp,
    authorId,
    authorName: author?.display_name || authorId || unknownCatLabel,
    authorAvatar: avatarsByCatId[authorId] || undefined,
    authorAvatarHash:
      Object.prototype.hasOwnProperty.call(avatarHashesByCatId, authorId)
        ? avatarHashesByCatId[authorId]
        : undefined,
    runId,
    workedMs,
  }
}

export interface CatGroupHomeChatProps {
  groupId: string
  groupTitle?: string
  /** Whether this retained pane/tab is currently visible. Background relay turns continue in main process. */
  active?: boolean
}

type GroupReplyScope =
  | { kind: 'all' }
  | { kind: 'mentions_only' }
  | { kind: 'cat'; catId: string }

export function CatGroupHomeChat({ groupId, groupTitle: groupTitleProp, active = true }: CatGroupHomeChatProps) {
  const t = useCatsText()

  const [detail, setDetail] = useState<GroupDetailResponse | null>(null)
  const [cats, setCats] = useState<CatRecord[]>([])
  const [avatarsByCatId, setAvatarsByCatId] = useState<Record<string, string>>({})
  const [avatarHashesByCatId, setAvatarHashesByCatId] = useState<Record<string, string | null>>({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [promptInput, setPromptInput] = useState('')
  const [sending, setSending] = useState(false)
  const [activeTurn, setActiveTurn] = useState<GroupTurnRecord | null>(null)
  const [relayPrefs, setRelayPrefs] = useState<{
    relay_mode: 'off' | 'mentions_only' | 'all_bots'
    max_steps: number
    token_budget: number | null
  } | null>(null)
  const [handoffMessage, setHandoffMessage] = useState<ChatMessage | null>(null)
  const [userMessageIds, setUserMessageIds] = useState<Set<string>>(() => new Set())
  const [messageDurations, setMessageDurations] = useState<Record<string, number>>({})
  const [messageRuns, setMessageRuns] = useState<Record<string, string>>({})
  const [runNotices, setRunNotices] = useState<Record<string, GroupRunNotice>>({})
  const [replyTo, setReplyTo] = useState<{
    messageId: string
    authorId: string
    authorName: string
    snippet: string
  } | null>(null)
  const [replyScope, setReplyScope] = useState<GroupReplyScope>({ kind: 'all' })
  const [replyTargetMenuOpen, setReplyTargetMenuOpen] = useState(false)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const replyTargetMenuRef = useRef<HTMLDivElement | null>(null)
  const loadSeqRef = useRef(0)
  const lastGroupSigRef = useRef('')
  const activeTurnRef = useRef<GroupTurnRecord | null>(null)
  const relayRunOwnersRef = useRef<Map<string, { turnId: string; catId: string }>>(new Map())
  const cancelingRef = useRef(false)

  useEffect(() => {
    setReplyScope({ kind: 'all' })
    setReplyTargetMenuOpen(false)
  }, [groupId])

  useEffect(() => {
    if (!replyTargetMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      const root = replyTargetMenuRef.current
      if (root && !root.contains(event.target as Node)) {
        setReplyTargetMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setReplyTargetMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [replyTargetMenuOpen])

  const loadGroup = useCallback(
    async (initial: boolean) => {
      const seq = ++loadSeqRef.current
      if (initial) setLoading(true)
      try {
        const durationPromise =
          typeof catsMetaApi.listGroupMessageDurations === 'function'
            ? catsMetaApi
                .listGroupMessageDurations(groupId)
                .then(durations => ({ ok: true as const, durations }))
                .catch(() => ({ ok: false as const, durations: {} }))
            : Promise.resolve({ ok: true as const, durations: {} as Record<string, number> })
        const runsPromise =
          typeof catsMetaApi.listGroupMessageRuns === 'function'
            ? catsMetaApi
                .listGroupMessageRuns(groupId)
                .then(runs => ({ ok: true as const, runs }))
                .catch(() => ({ ok: false as const, runs: {} }))
            : Promise.resolve({ ok: true as const, runs: {} as Record<string, string> })
        const [response, durationResult, runResult] = await Promise.all([
          catsApi.getGroupDetail(groupId),
          durationPromise,
          runsPromise,
        ])
        if (seq !== loadSeqRef.current) return
        setDetail(response)
        if (durationResult.ok && durationResult.durations && typeof durationResult.durations === 'object') {
          setMessageDurations(durationResult.durations)
        }
        if (runResult.ok && runResult.runs && typeof runResult.runs === 'object') {
          setMessageRuns(runResult.runs)
        }
        setLoadError(null)
        const msgs = response.messages ?? []
        const sig = `${msgs.length}:${msgs[msgs.length - 1]?.message_id ?? ''}`
        if (sig !== lastGroupSigRef.current) {
          lastGroupSigRef.current = sig
          try {
            window.dispatchEvent(new CustomEvent('cats:inventory-changed', { detail: { groupId } }))
          } catch {
            // ignore non-browser environments
          }
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return
        setLoadError(formatCatsError(err, t))
      } finally {
        if (seq === loadSeqRef.current) setLoading(false)
      }
    },
    [groupId, t]
  )

  const applyTurn = useCallback((turn: GroupTurnRecord | null): boolean => {
    if (!turn) return false
    const previous = activeTurnRef.current
    if (previous && previous.updated_at > turn.updated_at) return false
    const changed = !previous || previous.current_step !== turn.current_step || previous.status !== turn.status
    activeTurnRef.current = turn
    setActiveTurn(turn)
    return changed
  }, [])

  const handleCatStreamMessage = useCallback((event: CatsChatMessageEvent) => {
    const message = event?.message
    if (!message || typeof message !== 'object') return
    const turn = activeTurnRef.current
    if (!turn) return
    if (message.role === 'user') {
      if (!message.run_id) return
      // Relay steps are the only runs created with `relay-<turnId>-<catId>`; tagging
      // them lets this chat ignore every other run the same Cat streams (Home Chat etc.).
      const clientMessageId = typeof message.client_message_id === 'string' ? message.client_message_id : ''
      if (!clientMessageId.startsWith(`relay-${turn.turn_id}-`)) return
      relayRunOwnersRef.current.set(message.run_id, { turnId: turn.turn_id, catId: event.cat_id })
      return
    }
    if (message.role !== 'assistant' || !message.run_id) return
    const owner = relayRunOwnersRef.current.get(message.run_id)
    if (!owner || owner.turnId !== turn.turn_id) return
    if (message.status !== 'failed' && message.status !== 'interrupted') return
    const runId = message.run_id
    setRunNotices(prev => {
      const existing = prev[runId]
      return {
        ...prev,
        [runId]: {
          turnId: owner.turnId,
          catId: owner.catId,
          runId,
          content: typeof message.content === 'string' ? message.content : '',
          errorMessage: existing?.errorMessage ?? null,
          interrupted: message.status === 'interrupted',
          createdAt: message.created_at || existing?.createdAt || new Date().toISOString(),
          messageId: `group-run-${runId}`,
        },
      }
    })
  }, [])

  const handleCatStreamRunUpdated = useCallback((event: CatsRunUpdatedEvent) => {
    const run = event?.run
    if (!run || typeof run.run_id !== 'string') return
    const turn = activeTurnRef.current
    const owner = relayRunOwnersRef.current.get(run.run_id)
    if (!turn || !owner || owner.turnId !== turn.turn_id) return
    const status = typeof run.status === 'string' ? run.status.toLowerCase() : ''
    if (status !== 'failed' && status !== 'interrupted') return
    const errorMessage =
      typeof run.error_message === 'string' && run.error_message.trim() ? run.error_message : null
    setRunNotices(prev => {
      const existing = prev[run.run_id]
      return {
        ...prev,
        [run.run_id]: {
          turnId: owner.turnId,
          catId: owner.catId,
          runId: run.run_id,
          content: existing?.content ?? '',
          errorMessage: errorMessage ?? existing?.errorMessage ?? null,
          interrupted: status === 'interrupted' ? true : existing?.interrupted ?? false,
          createdAt: existing?.createdAt ?? (run.updated_at || run.created_at || new Date().toISOString()),
          messageId: existing?.messageId ?? `group-run-${run.run_id}`,
        },
      }
    })
  }, [])

  useEffect(() => {
    let cancelled = false
    loadSeqRef.current += 1
    lastGroupSigRef.current = ''
    setDetail(null)
    setLoading(true)
    setLoadError(null)
    setActionError(null)
    setPromptInput('')
    setActiveTurn(null)
    activeTurnRef.current = null
    setUserMessageIds(new Set())
    setMessageDurations({})
    setMessageRuns({})
    setReplyTo(null)

    void loadGroup(true)

    void catsMetaApi
      .listGroupUserMessages(groupId)
      .then(ids => {
        if (!cancelled) setUserMessageIds(new Set(ids))
      })
      .catch(() => {
        if (!cancelled) setUserMessageIds(new Set())
      })

    void catsApi
      .listCats()
      .then(response => {
        if (!cancelled) setCats(response.items ?? [])
      })
      .catch(() => {
        if (!cancelled) setCats([])
      })

    void catsRelayApi
      .getPrefs(groupId)
      .then(prefs => {
        if (!cancelled) setRelayPrefs(prefs)
      })
      .catch(() => {
        if (!cancelled) setRelayPrefs(null)
      })

    void catsRelayApi
      .listTurns(groupId, 5)
      .then(turns => {
        if (cancelled) return
        const latest = turns[0] ?? null
        activeTurnRef.current = latest
        setActiveTurn(latest)
      })
      .catch(() => {
        if (!cancelled) {
          activeTurnRef.current = null
          setActiveTurn(null)
        }
      })

    return () => {
      cancelled = true
      loadSeqRef.current += 1
    }
  }, [groupId, loadGroup])

  useEffect(() => {
    let cancelled = false
    if (!catsMetaApi.isAvailable()) {
      setAvatarsByCatId({})
      setAvatarHashesByCatId({})
      return
    }
    void catsMetaApi
      .listCatMeta()
      .then(async rows => {
        const nextHashes: Record<string, string | null> = {}
        const dataHashRows = rows.filter(row => row.avatar_hash && /^[a-f0-9]{64}$/.test(row.avatar_hash))
        const pairs = await Promise.all(
          dataHashRows.map(async row => {
            try {
              const url = await catsMetaApi.getAvatarDataUrl(row.avatar_hash as string)
              return [row.cat_id, url] as const
            } catch {
              return [row.cat_id, null] as const
            }
          })
        )
        for (const row of rows) {
          // Keep preset:* hashes too: CatAvatarBadge renders them identically to the sidebar.
          nextHashes[row.cat_id] = typeof row.avatar_hash === 'string' ? row.avatar_hash : null
        }
        if (cancelled) return
        const next: Record<string, string> = {}
        for (const [catId, url] of pairs) {
          if (url) next[catId] = url
        }
        setAvatarHashesByCatId(nextHashes)
        setAvatarsByCatId(next)
      })
      .catch(() => {
        if (!cancelled) {
          setAvatarsByCatId({})
          setAvatarHashesByCatId({})
        }
      })
    return () => {
      cancelled = true
    }
  }, [groupId])

  const catsById = useMemo(() => {
    const map = new Map<string, CatRecord>()
    for (const cat of cats) map.set(cat.cat_id, cat)
    return map
  }, [cats])

  const nativeMessages = useMemo<ChatMessage[]>(() => {
    const source = detail?.messages ?? []
    const messages = source.map(message =>
      mapGroupMessage(
        message,
        catsById,
        avatarsByCatId,
        avatarHashesByCatId,
        userMessageIds,
        messageDurations,
        messageRuns,
        t('Unknown Cat')
      )
    )
    const currentTurnId = activeTurn?.turn_id
    if (!currentTurnId) return messages
    const existingIds = new Set(messages.map(message => message.id))
    const notices = Object.values(runNotices)
      .filter(notice => notice.turnId === currentTurnId && !existingIds.has(notice.messageId))
      .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))
    for (const notice of notices) {
      const parts: string[] = []
      if (notice.content.trim()) parts.push(notice.content)
      if (notice.interrupted) {
        parts.push(t('Reply interrupted — showing everything checkpointed before the stop.'))
      }
      const failureDetail = notice.errorMessage?.trim()
        ? redactFailureMessage(notice.errorMessage.trim())
        : null
      if (failureDetail) parts.push(t('Failure reason: {detail}', { detail: failureDetail }))
      if (parts.length === 0) continue
      const author = catsById.get(notice.catId)
      const parsed = Date.parse(notice.createdAt)
      messages.push({
        id: notice.messageId,
        role: 'assistant',
        content: parts.join('\n\n'),
        timestamp: Number.isFinite(parsed) ? parsed : Number.NaN,
        authorId: notice.catId,
        authorName: author?.display_name || notice.catId || t('Unknown Cat'),
        authorAvatar: avatarsByCatId[notice.catId] || undefined,
        authorAvatarHash: Object.prototype.hasOwnProperty.call(avatarHashesByCatId, notice.catId)
          ? avatarHashesByCatId[notice.catId]
          : undefined,
        runId: notice.runId,
      })
    }
    return messages
  }, [
    detail?.messages,
    catsById,
    avatarsByCatId,
    avatarHashesByCatId,
    userMessageIds,
    messageDurations,
    messageRuns,
    activeTurn?.turn_id,
    runNotices,
    t,
  ])

  // Lazy, read-only lookup against the existing host-traces endpoint. The run_id was
  // captured by the relay service alongside the message duration, so no new trace table is needed.
  const loadGroupProcess = useCallback((msg: ChatMessage): Promise<ChatTimelineProcessData> => {
    const catId = msg.authorId
    const runId = msg.runId
    if (!catId || !runId) return Promise.resolve({ thinking: '', toolSteps: [] })
    return catsApi.getHostTraces(catId).then(res => {
      const traces = res?.traces as unknown
      let trace: {
        thinking?: string
        thinking_duration_ms?: number
        tool_steps?: ChatTimelineProcessData['toolSteps']
      } | undefined
      if (Array.isArray(traces)) {
        trace = traces.find((item: any) => item && item.run_id === runId)
      } else if (traces && typeof traces === 'object') {
        trace = (traces as Record<string, any>)[runId]
      }
      if (!trace) return { thinking: '', thinkingDurationMs: 0, toolSteps: [] }
      return {
        thinking: typeof trace.thinking === 'string' ? trace.thinking : '',
        thinkingDurationMs:
          typeof trace.thinking_duration_ms === 'number' && Number.isFinite(trace.thinking_duration_ms)
            ? trace.thinking_duration_ms
            : 0,
        toolSteps: Array.isArray(trace.tool_steps) ? trace.tool_steps : [],
      }
    })
  }, [])

  const memberCandidates = useMemo<MentionCandidate[]>(() => {
    const seen = new Set<string>()
    const candidates: MentionCandidate[] = []
    for (const member of detail?.members ?? []) {
      if (seen.has(member.cat_id)) continue
      if (member.state === 'removed' || member.state === 'left') continue
      seen.add(member.cat_id)
      candidates.push({
        type: 'session',
        id: member.cat_id,
        name: catsById.get(member.cat_id)?.display_name || member.cat_id,
        kind: 'cat',
        avatar: avatarsByCatId[member.cat_id] || undefined,
        avatarHash: Object.prototype.hasOwnProperty.call(avatarHashesByCatId, member.cat_id)
          ? avatarHashesByCatId[member.cat_id]
          : undefined,
      })
    }
    return candidates
  }, [detail?.members, catsById, avatarsByCatId, avatarHashesByCatId])

  const groupReplyMembers = useMemo(() => {
    const members = detail?.members ?? []
    return members
      .filter(member => member.state !== 'removed' && member.state !== 'left')
      .map(member => {
        const cat = catsById.get(member.cat_id)
        const name = cat?.display_name || member.cat_id
        const seed = member.cat_id || name || 'cat'
        let hash = 0
        for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) % 360
        return {
          catId: member.cat_id,
          name,
          avatar: avatarsByCatId[member.cat_id] || '',
          avatarHash:
            Object.prototype.hasOwnProperty.call(avatarHashesByCatId, member.cat_id)
              ? avatarHashesByCatId[member.cat_id]
              : undefined,
          hue: hash,
          initial: name.trim().charAt(0).toUpperCase() || 'C',
        }
      })
  }, [detail?.members, catsById, avatarsByCatId, avatarHashesByCatId])

  const replyTargetLabel = useMemo(() => {
    if (replyScope.kind === 'all') return t('All Cats')
    if (replyScope.kind === 'mentions_only') return t('Only when mentioned')
    const found = groupReplyMembers.find(member => member.catId === replyScope.catId)
    return found?.name || catsById.get(replyScope.catId)?.display_name || replyScope.catId
  }, [replyScope, groupReplyMembers, catsById, t])

  const memberIdsKey = useMemo(
    () =>
      Array.from(new Set((detail?.members ?? []).map(member => member.cat_id)))
        .sort()
        .join('|'),
    [detail?.members]
  )
  const activeMemberIds = useMemo(
    () => (memberIdsKey ? memberIdsKey.split('|') : []),
    [memberIdsKey]
  )
  const {
    pendingApprovals,
    handleDecision: decidePendingApproval,
  } = useCatsPendingApprovals({ kind: 'group', memberIds: activeMemberIds }, { trackLoading: false })

  useEffect(() => {
    const off = catsRelayApi.onTurnUpdated(turn => {
      if (!turn || typeof turn.turn_id !== 'string' || turn.group_id !== groupId) return
      const changed = applyTurn(turn)
      if (changed || !isActiveCatGroupTurnStatus(turn.status)) void loadGroup(false)
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, [groupId, applyTurn, loadGroup])

  const runningTurnId = activeTurn?.turn_id
  const runningTurnStatus = activeTurn?.status
  const runningTurnStep = activeTurn?.current_step
  useEffect(() => {
    if (!runningTurnId || !isActiveCatGroupTurnStatus(runningTurnStatus)) return
    const timer = window.setInterval(() => {
      void catsRelayApi
        .listTurns(groupId, 5)
        .then(turns => {
          const matched = turns.find(turn => turn.turn_id === runningTurnId) ?? null
          if (!matched) return
          const changed = applyTurn(matched)
          if (changed || !isActiveCatGroupTurnStatus(matched.status)) void loadGroup(false)
        })
        .catch(() => {})
    }, 5_000)
    return () => window.clearInterval(timer)
  }, [groupId, runningTurnId, runningTurnStatus, runningTurnStep, applyTurn, loadGroup])

  // Reuse the same Cats SSE bridge as single-Cat Home Chat. Group relay steps are
  // ordinary runs on each member Cat, so `run.updated` (error_message) and
  // `chat.message` (failed assistant row) arrive on the member stream and the
  // failure renders through the normal ChatTimeline message, no dedicated error UI.
  // Keep streams open while this pane is visible or a relay turn is still running.
  const turnStreaming = isActiveCatGroupTurnStatus(activeTurn?.status)
  useEffect(() => {
    if (!active && !turnStreaming) return
    if (activeMemberIds.length === 0) return
    const controllers: AbortController[] = []
    for (const catId of activeMemberIds) {
      const controller = new AbortController()
      controllers.push(controller)
      void openCatsEventStream(
        catId,
        {
          onMessage: handleCatStreamMessage,
          onRunUpdated: handleCatStreamRunUpdated,
          onResyncRequired: () => {
            void loadGroup(false)
          },
        },
        controller.signal
      ).catch(() => {
        // Stream failures stay silent: REST polling remains the source of truth.
      })
    }
    return () => {
      for (const controller of controllers) controller.abort()
    }
  }, [activeMemberIds, active, turnStreaming, handleCatStreamMessage, handleCatStreamRunUpdated, loadGroup])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [nativeMessages.length, loading])

  const turnRunning = isActiveCatGroupTurnStatus(activeTurn?.status)
  const busy = sending || turnRunning
  const firstApproval = pendingApprovals[0]
  const approvalCatName = firstApproval
    ? catsById.get(firstApproval.cat_id)?.display_name || firstApproval.cat_id
    : ''
  const groupTitle = detail?.group.title || groupTitleProp || groupId
  const bannerError = actionError || loadError

  const handleCancel = useCallback(async () => {
    if (!activeTurn || cancelingRef.current) return
    cancelingRef.current = true
    try {
      const updated = await catsRelayApi.cancelTurn(activeTurn.turn_id)
      if (updated) applyTurn(updated)
    } catch (err) {
      setActionError(formatCatsError(err, t))
    } finally {
      cancelingRef.current = false
    }
  }, [activeTurn, applyTurn, t])

  const handleApprovalDecision = useCallback(
    async (approvalId: string, decision: 'approve' | 'reject', updatedInput?: Record<string, unknown>) => {
      const result = await decidePendingApproval(approvalId, decision, updatedInput)
      if (result.status === 'error') {
        setActionError(formatCatsError(result.error, t))
      }
    },
    [decidePendingApproval, t]
  )

  const handleSend = useCallback(async () => {
    const body = promptInput.trim()
    if (!body || busy) return
    const members = detail?.members ?? []
    const activeMembers = members.filter(member => {
      if (member.state === 'removed' || member.state === 'left') return false
      const cat = catsById.get(member.cat_id)
      return !cat || (cat.state !== 'paused' && cat.state !== 'retired')
    })
    if (activeMembers.length === 0) {
      setActionError(t('No active cats available.'))
      return
    }
    const inlineMentions = resolveMentionIds(body, memberCandidates)
    if (replyScope.kind === 'mentions_only' && inlineMentions.length === 0) {
      setActionError(
        t(
          'No Cat is @mentioned. In “Only when mentioned” mode this message will not wake any member. Mention a Cat with @ or choose another reply target.'
        )
      )
      return
    }
    const quotedReply = replyTo
    // Reply target selector: a specific Cat directs mentions_only to that Cat;
    // "仅在被提及时" routes mentions_only to inline @mentions; "所有 Cats" broadcasts all_bots.
    let mentions: string[]
    let relayMode: 'all_bots' | 'mentions_only'
    if (replyScope.kind === 'cat') {
      mentions = [replyScope.catId]
      relayMode = 'mentions_only'
    } else if (replyScope.kind === 'mentions_only') {
      mentions = inlineMentions
      relayMode = 'mentions_only'
    } else {
      mentions = []
      relayMode = 'all_bots'
    }
    const mentioned = new Set(mentions)
    const sender = activeMembers.find(member => !mentioned.has(member.cat_id))
    if (!sender) {
      setActionError(t('Every member is mentioned. Leave one Cat unmentioned as the sender.'))
      return
    }
    // Upstream auto-dispatches a group_mention run (a second model engine beside the host
    // relay) for any explicit `mentions` field or body `@<active member cat_id>` token.
    // The upstream POST therefore carries neither: only sender + defused, size-clamped body.
    // Batch F1: neutralizeUpstreamMentions is shape-based (defuses every upstream-shaped
    // `@handle` regardless of the member snapshot), so no pre-send getGroupDetail refresh is
    // needed. The host relay below still receives the raw `mentions` and raw message text.
    const activeCatIds = members
      .filter(member => member.state !== 'removed' && member.state !== 'left')
      .map(member => member.cat_id)
    // Batch F11/F1: fail closed unless prefs have loaded and explicitly enabled relay
    // (`mentions_only` or `all_bots`); null (loading/rejected) and `off` both skip
    // `startTurn` so the upstream POST still records the message without waking Cats.
    const relayEnabled =
      relayPrefs?.relay_mode === 'mentions_only' || relayPrefs?.relay_mode === 'all_bots'
    setSending(true)
    setActionError(null)
    try {
      const posted = await catsApi.postGroupMessage(groupId, {
        sender_cat_id: sender.cat_id,
        body: truncateGroupBody(neutralizeUpstreamMentions(body, activeCatIds)),
      })
      setPromptInput('')
      setReplyTo(null)
      setReplyScope({ kind: 'all' })
      setReplyTargetMenuOpen(false)
      const postedMessage = posted?.message
      if (postedMessage) {
        const postedId = postedMessage.message_id
        setUserMessageIds(prev => {
          const next = new Set(prev)
          next.add(postedId)
          return next
        })
        void catsMetaApi.markGroupUserMessage(groupId, postedId).catch(() => {})
        setDetail(prev => {
          if (!prev) return prev
          const rest = prev.messages.filter(message => message.message_id !== postedMessage.message_id)
          return { ...prev, messages: [...rest, postedMessage] }
        })
      }
      const triggerMessageId = postedMessage?.message_id
      if (triggerMessageId && relayEnabled) {
        const relayMessageText = quotedReply
          ? `[Replying to ${quotedReply.authorName}: ${quotedReply.snippet}] ${body}`
          : body
        try {
          const turn = await catsRelayApi.startTurn({
            groupId,
            triggerMessageId,
            messageText: relayMessageText,
            senderCatId: sender.cat_id,
            // Composer pseudo-sender is always the human's own send attribution;
            // never exclude an explicitly @mentioned member just for carrying it.
            isHumanTrigger: true,
            mentions,
            relayMode,
            maxSteps: relayPrefs?.max_steps,
            tokenBudget: relayPrefs?.token_budget,
          })
          applyTurn(turn)
        } catch (relayErr) {
          let relayAvailable = false
          try {
            relayAvailable = catsRelayApi.isAvailable()
          } catch {
            relayAvailable = false
          }
          if (relayAvailable) setActionError(formatCatsError(relayErr, t))
        }
      }
      void loadGroup(false)
    } catch (err) {
      setActionError(formatCatsError(err, t))
    } finally {
      setSending(false)
    }
  }, [
    promptInput,
    busy,
    detail?.members,
    catsById,
    memberCandidates,
    groupId,
    relayPrefs,
    applyTurn,
    loadGroup,
    replyTo,
    replyScope,
    t,
  ])

  return (
    <div
      data-testid="cat-group-home-chat"
      data-loaded={!loading && detail !== null}
      data-cats-loaded={cats.length > 0}
      className="chat-pane-container ns-chat flex h-full min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div
        data-testid="cat-group-home-header"
        className="chat-content shrink-0 flex items-center gap-2 py-2.5"
      >
        <Users className="h-4 w-4 text-neutral-400" />
        <span
          data-testid="cat-group-home-title"
          className="truncate text-[13.5px] font-semibold text-neutral-900 dark:text-neutral-100"
        >
          {groupTitle}
        </span>
        <span data-testid="cat-group-members-count" className="text-[12px] text-neutral-400">
          {t('Members: {n}', { n: detail?.members.length ?? 0 })}
        </span>
        {turnRunning && (
          <div
            data-testid="group-turn-banner"
            data-status={activeTurn?.status}
            data-step={activeTurn?.current_step}
            className="ml-auto flex items-center gap-1.5 rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] text-neutral-500 dark:bg-neutral-800 dark:text-neutral-300"
          >
            <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[#c96442]" />
            <span data-testid="group-turn-status">
              {t('Cats are thinking…')}
            </span>
          </div>
        )}
      </div>

      {relayPrefs?.relay_mode === 'off' && (
        <div
          data-testid="group-relay-off-notice"
          className="chat-content mb-2 shrink-0 rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-1.5 text-[11px] text-neutral-500 dark:border-neutral-700 dark:bg-neutral-800/60 dark:text-neutral-400"
        >
          {t(
            'Group auto-reply is off: messages are posted, but member Cats will not be triggered. Turn it on in group settings.'
          )}
        </div>
      )}

      {bannerError && (
        <div
          data-testid="chat-error"
          role="alert"
          className="chat-content mb-3 shrink-0 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          <div className="flex items-start gap-2">
            <span className="flex-1 break-words">{bannerError}</span>
            {loadError && (
              <button
                type="button"
                onClick={() => void loadGroup(false)}
                className="shrink-0 underline underline-offset-2"
              >
                {t('Retry')}
              </button>
            )}
          </div>
        </div>
      )}

      <div ref={scrollRef} data-testid="chat-scroll" className="chat-scroll min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <div data-testid="chat-loading" className="chat-content py-6 text-sm text-neutral-500">
            {t('Loading conversation…')}
          </div>
        ) : nativeMessages.length === 0 ? (
          <div className="ns-welcome" data-testid="cat-group-empty">
            <h1>{groupTitle}</h1>
            <p>{t('No group messages yet. Mention a Cat with @ to start.')}</p>
          </div>
        ) : (
          <ChatTimeline
            messages={nativeMessages}
            onLoadProcess={loadGroupProcess}
            onHandoffMessage={setHandoffMessage}
            onReplyMessage={message => {
              if (message.role !== 'assistant' || !message.authorId) return
              const normalized = message.content.replace(/\s+/g, ' ').trim()
              setReplyTo({
                messageId: message.id,
                authorId: message.authorId,
                authorName: message.authorName || message.authorId,
                snippet: normalized.length > 100 ? `${normalized.slice(0, 100)}…` : normalized,
              })
              setReplyScope({ kind: 'cat', catId: message.authorId })
              setReplyTargetMenuOpen(false)
            }}
            streamInstant={!active}
          />
        )}
      </div>

      {firstApproval ? (
        <div className="chat-content pb-4 shrink-0" data-testid="cat-group-approval-slot">
          <div
            data-testid="cat-group-approval-cat-name"
            className="mb-2 flex items-center gap-2 text-xs font-medium text-amber-700 dark:text-amber-300"
          >
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-500" />
            <span>
              {t('Waiting for {cat}', { cat: approvalCatName })}
            </span>
          </div>
          <ApprovalCard
            key={JSON.stringify([groupId, firstApproval.run_id, firstApproval.approval_id])}
            request={
              {
                id: firstApproval.approval_id,
                expectedRunId: firstApproval.run_id,
                toolCallId: firstApproval.tool_call_id,
                toolName: firstApproval.tool_name,
                arguments: firstApproval.tool_args ?? {},
                promptMessage:
                  firstApproval.tool_name === 'AskUserQuestion' ? '' : firstApproval.args_preview ?? '',
                timestamp: firstApproval.created_at,
                skipDesktopAutoApproval: true,
              } satisfies ApprovalRequest
            }
            pendingBehind={pendingApprovals.length - 1}
            onRespond={(approved, _reason, updatedInput) => {
              void handleApprovalDecision(
                firstApproval.approval_id,
                approved ? 'approve' : 'reject',
                updatedInput
              )
            }}
          />
        </div>
      ) : (
        <>
          {replyTo && (
            <div
              data-testid="group-reply-quote"
              className="chat-content mb-1 flex shrink-0 items-center gap-2 rounded-lg border border-neutral-200 bg-neutral-50 px-2.5 py-1.5 text-[11.5px] text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800/70 dark:text-neutral-300"
            >
              <span className="min-w-0 flex-1 truncate">
                {t('Reply {author}: {snippet}', {
                  author: replyTo.authorName,
                  snippet: replyTo.snippet,
                })}
              </span>
              <button
                type="button"
                data-testid="group-reply-cancel"
                onClick={() => setReplyTo(null)}
                className="shrink-0 rounded px-1 text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700 dark:hover:bg-neutral-700 dark:hover:text-neutral-100"
                aria-label={t('Cancel reply')}
                title={t('Cancel reply')}
              >
                ×
              </button>
            </div>
          )}
          <FloatingInputDock
            active={active}
            sessionId={`group:${groupId}`}
            promptInput={promptInput}
            onChange={e => setPromptInput(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void handleSend()
              }
            }}
            onSend={() => void handleSend()}
            onAbort={() => void handleCancel()}
            onScrollToBottom={() => {
              const el = scrollRef.current
              if (el) el.scrollTop = el.scrollHeight
            }}
            currentModelId=""
            providers={EMPTY_PROVIDERS}
            externalCatalog
            onModelChange={() => {}}
            permissionMode="guarded"
            onPermissionModeChange={() => {}}
            status={busy ? 'thinking' : 'idle'}
            mentionCandidates={memberCandidates}
            composerPlaceholder={t('Message the group, @ mention a Cat')}
            hideModelSelector
            hidePermissionMode
            leadingAccessory={
              <div ref={replyTargetMenuRef} className="relative shrink-0">
                <button
                  type="button"
                  data-testid="group-reply-target-trigger"
                  aria-haspopup="menu"
                  aria-expanded={replyTargetMenuOpen}
                  onClick={event => {
                    event.stopPropagation()
                    setReplyTargetMenuOpen(prev => !prev)
                  }}
                  className="flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                >
                  <span className="max-w-[132px] truncate">
                    {t('Reply: {target}', { target: replyTargetLabel })}
                  </span>
                  <span className="text-[9px] opacity-60">▾</span>
                </button>
                {replyTargetMenuOpen && (
                  <div
                    data-testid="group-reply-target-menu"
                    role="menu"
                    className="absolute bottom-full left-0 z-50 mb-2 w-60 rounded-xl border border-neutral-200 bg-white py-1.5 shadow-xl dark:border-neutral-700 dark:bg-neutral-900"
                  >
                    <div className="px-3 pb-1.5 pt-0.5 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                      {t('Who replies to your message')}
                    </div>
                    <div className="max-h-56 overflow-y-auto">
                      {groupReplyMembers.map(member => {
                        const selected =
                          replyScope.kind === 'cat' && replyScope.catId === member.catId
                        return (
                          <button
                            key={member.catId}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            data-testid={`group-reply-target-cat-${member.catId}`}
                            onClick={() => {
                              setReplyScope({ kind: 'cat', catId: member.catId })
                              setReplyTargetMenuOpen(false)
                            }}
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                          >
                            {member.avatar ? (
                              <img
                                data-testid={`group-reply-target-avatar-${member.catId}`}
                                src={member.avatar}
                                alt={member.name}
                                className="h-5 w-5 shrink-0 rounded-full object-cover"
                              />
                            ) : (
                              <span data-testid={`group-reply-target-avatar-${member.catId}`} className="inline-flex shrink-0 items-center justify-center">
                                <CatAvatarBadge
                                  avatarHash={member.avatarHash}
                                  displayName={member.name}
                                  size={20}
                                />
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate">{member.name}</span>
                            {selected && <span className="text-[11px] text-[#c96442]">✓</span>}
                          </button>
                        )
                      })}
                    </div>
                    <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={replyScope.kind === 'all'}
                      data-testid="group-reply-target-all"
                      onClick={() => {
                        setReplyScope({ kind: 'all' })
                        setReplyTargetMenuOpen(false)
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                    >
                      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-[10px] text-neutral-500 dark:bg-neutral-800 dark:text-neutral-300">
                        @
                      </span>
                      <span className="flex-1">
                        <span className="block">{t('All Cats')}</span>
                        <span
                          data-testid="group-reply-target-all-hint"
                          className="block text-[10px] leading-3 text-neutral-400 dark:text-neutral-500"
                        >
                          {t('Triggers one reply from every active member')}
                        </span>
                      </span>
                      {replyScope.kind === 'all' && (
                        <span className="text-[11px] text-[#c96442]">✓</span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={replyScope.kind === 'mentions_only'}
                      data-testid="group-reply-target-mentions-only"
                      onClick={() => {
                        setReplyScope({ kind: 'mentions_only' })
                        setReplyTargetMenuOpen(false)
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                    >
                      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-[10px] text-neutral-500 dark:bg-neutral-800 dark:text-neutral-300">
                        #
                      </span>
                      <span className="flex-1">{t('Only when mentioned')}</span>
                      {replyScope.kind === 'mentions_only' && (
                        <span className="text-[11px] text-[#c96442]">✓</span>
                      )}
                    </button>
                  </div>
                )}
              </div>
            }
          />
        </>
      )}

      {handoffMessage && (
        <CatHandoffModal
          source={{
            groupId,
            messageId: handoffMessage.id,
            messageText: handoffMessage.content,
            sessionTitle: groupTitle,
          }}
          onClose={() => setHandoffMessage(null)}
          onSuccess={() => {
            setHandoffMessage(null)
            window.dispatchEvent(new CustomEvent('cats:handoff-items-changed', { detail: { groupId } }))
          }}
        />
      )}
    </div>
  )
}
