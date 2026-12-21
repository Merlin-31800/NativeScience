import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  Folder,
  FolderGit2,
  FolderOpen,
  Home,
  Mail,
  MessageSquare,
  MoreHorizontal,
  Moon,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Share2,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  PRESET_AVATARS,
  DEFAULT_CAT_NOTIFICATION_PREFS,
  DEFAULT_CAT_PREFERENCES,
  parsePresetAvatarId,
  toPresetAvatarHash,
  type CatMetaRecord,
  type CatNotificationPrefs,
  type CatPreferences,
  type CatStaleAfterDays,
  type CatWhoCanAsk,
  type PresetAvatarId,
} from '../../../../shared/catsTemplates'
import { ToggleSwitch } from './ToggleSwitch'
import {
  catsApi,
  catsMetaApi,
  CatsApiError,
  isHumanGroupMessage,
  type CatActivityResponse,
  type CatAutomationRecord,
  type CatFileEntry,
  type CatFileReadResponse,
  type CatConnectorRecord,
  type CatConnectorType,
  type CatConnectorMember,
  type CatMemoryHistoryRecord,
  type CatRecord,
  type ChatGenerationSummary,
  type ChatMessageRecord,
  type CatsEffort,
  type CatsModelInfo,
  type CatsModelsResponse,
  type CatsPermissionMode,
  type UpsertCatConnectorInput,
  type WorkspaceBindingRecord,
} from '../../services/catsApi'
import type { CatsTextFn } from '../../i18n/cats'
import { showToast } from '../word/components/toast-bus'
import { formatCatsError } from './errors'
import { useCatsText } from '../../i18n/cats'
import { formatBytes, formatDateTime } from '../../utils/format'
import { CatToolPolicyPanel } from './CatToolPolicyPanel'
import { CatHomeActivityPanel } from './CatHomeActivityPanel'
import { CatItemsPanel } from './CatItemsPanel'
import { FeishuOnboardingModal } from './FeishuOnboardingModal'

export interface CatRightSidebarProps {
  catId: string
  onClose: () => void
  onDeleted?: (catId: string) => void
  /** Monotonic signal from App: directly open `< Cat / 设置` for this cat. */
  settingsRequestKey?: number
}

type SidebarTab = 'home' | 'tools' | 'chat' | 'files'

const APP_VERSION = '0.1.0'
function permissionModeLabel(mode: CatsPermissionMode, t: CatsTextFn): string {
  if (mode === 'read_only') return t('Read only')
  if (mode === 'controlled') return t('Controlled')
  return t('Full access · workspace_write')
}
function effortLabel(effort: CatsEffort, t: CatsTextFn): string {
  if (effort === 'low') return t('Low')
  if (effort === 'medium') return t('Medium')
  if (effort === 'high') return t('High')
  return t('Max')
}
function stateLabelFor(state: string | undefined, t: CatsTextFn): string {
  if (state === 'active') return t('Active')
  if (state === 'paused') return t('Paused')
  if (state === 'retired') return t('Archived')
  return state || t('Unknown')
}

function defaultPreferences(catId: string): CatPreferences {
  return {
    cat_id: catId,
    ...DEFAULT_CAT_PREFERENCES,
    notifications: { ...DEFAULT_CAT_NOTIFICATION_PREFS },
    updated_at: '',
  }
}


function shortText(text: string, max = 110): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}

const CAT_TIME_OPTIONS = {
  locale: 'zh-CN',
  timeZone: 'local',
  hour12: false,
} as const

const CAT_COMPACT_TIME_OPTIONS = {
  locale: 'zh-CN',
  timeZone: 'local',
  pattern: 'MM/DD HH:mm',
} as const

function formatTime(value?: string | null): string {
  if (!value) return '—'
  return formatDateTime(value, { ...CAT_TIME_OPTIONS, fallback: value })
}

function formatCompactTime(value?: string | null): string {
  if (!value) return '—'
  return formatDateTime(value, { ...CAT_COMPACT_TIME_OPTIONS, fallback: value })
}

function formatFileSize(bytes: number): string {
  return formatBytes(bytes, { unknownText: '' })
}

// Batch D2: defensive normalizer for GET /api/cats/{cat_id}/chat/generations.
// Returns null when the payload does not carry a generations array so callers
// can tell "API absent / malformed" apart from a genuinely empty list.
function normalizeChatGenerations(raw: unknown): ChatGenerationSummary[] | null {
  if (!raw || typeof raw !== 'object') return null
  const list = (raw as { generations?: unknown }).generations
  if (!Array.isArray(list)) return null
  const out: ChatGenerationSummary[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const row = item as Partial<ChatGenerationSummary>
    const gen = Number(row.generation)
    if (!Number.isInteger(gen) || gen <= 0) continue
    const count = Number(row.message_count)
    out.push({
      generation: gen,
      current: Boolean(row.current),
      message_count: Number.isFinite(count) ? count : 0,
      first_user_preview: typeof row.first_user_preview === 'string' ? row.first_user_preview : null,
      last_assistant_preview:
        typeof row.last_assistant_preview === 'string' ? row.last_assistant_preview : null,
      state: typeof row.state === 'string' ? row.state : null,
      created_at: typeof row.created_at === 'string' ? row.created_at : null,
      updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
    })
  }
  return out.sort((a, b) => b.generation - a.generation)
}

function sectionTitle(title: string, description?: string) {
  return (
    <div className="mb-2">
      <div className="text-[13px] font-semibold text-neutral-900 dark:text-neutral-100">{title}</div>
      {description && (
        <div className="mt-0.5 text-[11px] leading-4 text-neutral-500 dark:text-neutral-400">{description}</div>
      )}
    </div>
  )
}

const cardClass =
  'rounded-xl border border-neutral-200/80 dark:border-neutral-800 bg-white dark:bg-[#171613] p-3 mb-3 shadow-[0_1px_2px_rgba(0,0,0,0.02)]'
const inputClass =
  'w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#11100d] px-2.5 py-1.5 text-xs text-neutral-900 dark:text-neutral-100 outline-none focus:border-neutral-400 dark:focus:border-neutral-500'
const buttonClass =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#171613] px-2.5 py-1.5 text-xs text-neutral-700 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0'
const primaryButtonClass =
  'inline-flex items-center justify-center gap-1.5 rounded-lg bg-neutral-900 dark:bg-neutral-100 px-2.5 py-1.5 text-xs font-medium text-white dark:text-neutral-900 hover:bg-neutral-800 dark:hover:bg-neutral-200 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0'
function connectorTypeLabel(type: CatConnectorType, t: CatsTextFn): string {
  return type === 'feishu' ? t('Feishu') : t('QQ Mail')
}
const MEMORY_AUTOMATION_KEY = 'memory_maintenance'

function automationStatus(automation: CatAutomationRecord): string {
  return String(automation.last_status || '').trim().toLowerCase()
}

function automationSortRank(automation: CatAutomationRecord): number {
  // R3: paused automations always sink to the bottom, even if their last run failed.
  if (automation.enabled === false) return 3
  const status = automationStatus(automation)
  if (status === 'error' || status === 'failed') return 0
  if (status === 'running' || status === 'in_progress' || status === 'started') return 1
  return 2
}

// R7: translate Feishu probe states into concise, readable guidance instead of
// pretending an abnormal connection is fully healthy.
function describeFeishuProbeWarning(
  probeStatus: string | undefined,
  appEnabled: boolean | undefined,
  groupMsgStatus: string | undefined,
  t: CatsTextFn
): string | null {
  const status = String(probeStatus || '').trim().toLowerCase()
  const warnings: string[] = []
  if (status === 'auth_error') {
    warnings.push(
      t(
        'Feishu app credentials check failed (auth_error): verify App ID / App Secret, or scan/reconnect manually.'
      )
    )
  } else if (status === 'connect_failed') {
    warnings.push(
      t(
        'Unable to connect to Feishu right now (connect_failed): check your network, then click “Test connectivity” to retry.'
      )
    )
  } else if (status === 'pending_enable') {
    warnings.push(
      t(
        'Feishu app is not enabled yet (pending_enable): enable the app and bot capabilities in the Feishu Open Platform.'
      )
    )
  } else if (status === 'pending_admin') {
    warnings.push(
      t(
        'Feishu permission is waiting for an admin (pending_admin): ask your org admin to grant the app authorization.'
      )
    )
  } else if (status && status !== 'connected' && status !== 'ok') {
    warnings.push(t('Feishu connection status is unconfirmed ({status}): click “Test connectivity” to check.', { status: String(status) }))
  } else if (appEnabled === false) {
    warnings.push(
      t('Feishu app is not enabled yet: enable the app and bot capabilities in the Feishu Open Platform.')
    )
  }
  const groupStatus = String(groupMsgStatus || '').trim().toLowerCase()
  if (groupStatus === 'pending_admin') {
    warnings.push(
      t(
        'Feishu group message permission is waiting for an admin (pending_admin): ask your org admin to grant authorization.'
      )
    )
  } else if (
    groupStatus &&
    groupStatus !== 'unknown' &&
    groupStatus !== 'connected' &&
    groupStatus !== 'ok' &&
    groupStatus !== 'enabled'
  ) {
    warnings.push(t('Feishu group message status is unconfirmed ({status}): check your group chat permissions.', { status: groupStatus }))
  }
  return warnings.length > 0 ? warnings.join(' ') : null
}

function parseAutomationIntervalMs(expr: string): number {
  const match = String(expr || '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i)
  if (!match) return Number.POSITIVE_INFINITY
  const value = Number(match[1])
  const unit = (match[2] || 'm').toLowerCase()
  const multiplier = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'h' ? 3_600_000 : unit === 'd' ? 86_400_000 : 60_000
  const result = value * multiplier
  return Number.isFinite(result) && result > 0 ? result : Number.POSITIVE_INFINITY
}

function automationNextTriggerDelayMs(automation: CatAutomationRecord, nowMs: number): number {
  const scheduleType = automation.schedule_type
  const expr = String(automation.schedule_expr || '').trim()
  if (scheduleType === 'interval') {
    const interval = parseAutomationIntervalMs(expr)
    if (!Number.isFinite(interval)) return Number.POSITIVE_INFINITY
    const lastMs = Date.parse(automation.last_run_at || '')
    if (Number.isFinite(lastMs)) {
      const remaining = lastMs + interval - nowMs
      return Math.max(0, remaining)
    }
    return interval
  }
  if (scheduleType === 'daily') {
    const match = expr.match(/^(\d{1,2}):(\d{2})$/)
    if (!match) return Number.POSITIVE_INFINITY
    const hour = Number(match[1])
    const minute = Number(match[2])
    const next = new Date(nowMs)
    next.setHours(hour, minute, 0, 0)
    if (next.getTime() <= nowMs) next.setDate(next.getDate() + 1)
    return Math.max(0, next.getTime() - nowMs)
  }
  if (scheduleType === 'cron') {
    const parts = expr.split(/\s+/)
    if (parts.length === 5 && /^\d{1,2}$/.test(parts[0]) && /^\d{1,2}$/.test(parts[1])) {
      const hour = Number(parts[0])
      const minute = Number(parts[1])
      const next = new Date(nowMs)
      next.setHours(hour, minute, 0, 0)
      if (next.getTime() <= nowMs) next.setDate(next.getDate() + 1)
      return Math.max(0, next.getTime() - nowMs)
    }
  }
  return Number.POSITIVE_INFINITY
}

function sortAutomationsForDisplay(
  automations: CatAutomationRecord[],
  nowMs = Date.now()
): CatAutomationRecord[] {
  return automations
    .map((automation, index) => ({
      automation,
      index,
      rank: automationSortRank(automation),
      delay: automationNextTriggerDelayMs(automation, nowMs),
    }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank
      if (a.delay !== b.delay) return a.delay - b.delay
      if (a.automation.last_run_at !== b.automation.last_run_at) {
        return String(b.automation.last_run_at || '').localeCompare(String(a.automation.last_run_at || ''))
      }
      return a.index - b.index
    })
    .map(item => item.automation)
}

interface ConnectorFormState {
  connector_id?: string
  connector_type: CatConnectorType
  label: string
  webhook_url: string
  app_id: string
  app_secret: string
  email: string
  auth_code: string
  enabled: boolean
}

type MemoryScheduleFrequency = 'daily' | 'weekly' | 'hourly'

interface CatGroupPresence {
  groupId: string
  title: string
  latestReply?: { content: string; created_at: string }
  updatedAt: string
}

const MEMORY_TIME_OPTIONS = Array.from({ length: 24 }, (_, hour) => `${hour}:00`)

function parseMemorySchedule(expr?: string | null): {
  frequency: MemoryScheduleFrequency
  time: string
} {
  if (!expr) return { frequency: 'daily', time: '3:00' }
  const parts = expr.trim().split(/\s+/)
  if (parts.length < 5) return { frequency: 'daily', time: '3:00' }
  const minute = /^\d+$/.test(parts[0]) ? Number(parts[0]) : 0
  const hour = parts[1]
  const time = /^\d+$/.test(hour)
    ? `${Number(hour)}:${String(minute).padStart(2, '0')}`
    : '3:00'
  if (hour === '*') return { frequency: 'hourly', time: '0:00' }
  if (parts[4] !== '*') return { frequency: 'weekly', time }
  return { frequency: 'daily', time }
}

function buildMemoryScheduleExpr(frequency: MemoryScheduleFrequency, time: string): string {
  const [hourRaw, minuteRaw] = time.split(':')
  const hour = Number.isFinite(Number(hourRaw)) ? Number(hourRaw) : 3
  const minute = Number.isFinite(Number(minuteRaw)) ? Number(minuteRaw) : 0
  if (frequency === 'hourly') return `${minute} * * * *`
  if (frequency === 'weekly') return `${minute} ${hour} * * 1`
  return `${minute} ${hour} * * *`
}

function emptyConnectorForm(type: CatConnectorType = 'feishu'): ConnectorFormState {
  return {
    connector_type: type,
    label: '',
    webhook_url: '',
    app_id: '',
    app_secret: '',
    email: '',
    auth_code: '',
    enabled: true,
  }
}

function connectorFormFromRecord(connector: CatConnectorRecord): ConnectorFormState {
  const cfg = connector.config || {}
  return {
    connector_id: connector.connector_id,
    connector_type: connector.connector_type,
    label: connector.label || '',
    webhook_url: typeof cfg.webhook_url === 'string' ? cfg.webhook_url : '',
    app_id: typeof cfg.app_id === 'string' ? cfg.app_id : '',
    app_secret: typeof cfg.app_secret === 'string' ? cfg.app_secret : '',
    email: typeof cfg.email === 'string' ? cfg.email : '',
    auth_code: typeof cfg.auth_code === 'string' ? cfg.auth_code : '',
    // W-1: preserve the saved enabled state when editing instead of forcing true.
    enabled: connector.enabled !== false,
  }
}

export function CatRightSidebar({ catId, onClose, onDeleted, settingsRequestKey }: CatRightSidebarProps) {
  const t = useCatsText()
  const describeError = (err: unknown): string => formatCatsError(err, t)
  const [tab, setTab] = useState<SidebarTab>('home')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [memorySettingsOpen, setMemorySettingsOpen] = useState(false)
  const [memoryFrequency, setMemoryFrequency] = useState<MemoryScheduleFrequency>('daily')
  const [memoryTime, setMemoryTime] = useState('3:00')
  const [memoryHistory, setMemoryHistory] = useState<CatMemoryHistoryRecord[]>([])
  const [memoryHistoryLoading, setMemoryHistoryLoading] = useState(false)
  const [memoryHistoryError, setMemoryHistoryError] = useState<string | null>(null)
  const [catGroups, setCatGroups] = useState<CatGroupPresence[]>([])
  const [chatSearch, setChatSearch] = useState('')
  const [fileSearch, setFileSearch] = useState('')
  const [fileRoot, setFileRoot] = useState('')
  const [fileEntriesByDir, setFileEntriesByDir] = useState<Record<string, CatFileEntry[]>>({})
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({})
  const [fileDirLoading, setFileDirLoading] = useState<Record<string, boolean>>({})
  const [fileDirErrors, setFileDirErrors] = useState<Record<string, string>>({})
  const [fileTreeLoaded, setFileTreeLoaded] = useState(false)
  const [fileMenuOpen, setFileMenuOpen] = useState(false)
  const [showActivity, setShowActivity] = useState(false)
  const [previewTarget, setPreviewTarget] = useState<CatFileEntry | null>(null)
  const [previewFile, setPreviewFile] = useState<CatFileReadResponse | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [cat, setCat] = useState<CatRecord | null>(null)
  const [meta, setMeta] = useState<CatMetaRecord | null>(null)
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessageRecord[]>([])
  const [generation, setGeneration] = useState<number>(1)
  const [selectedGeneration, setSelectedGeneration] = useState<number | null>(null)
  // Batch D2: persisted chat generation list (read-only history recap).
  // null = generations API unavailable/failed -> degrade to legacy messages-derived list.
  const [generations, setGenerations] = useState<ChatGenerationSummary[] | null>(null)
  const [generationsUnavailable, setGenerationsUnavailable] = useState(false)
  const [historyView, setHistoryView] = useState<{
    generation: number
    messages: ChatMessageRecord[]
    loading: boolean
    error: string | null
  } | null>(null)
  const [historyNotice, setHistoryNotice] = useState<string | null>(null)
  const [sessionsExpanded, setSessionsExpanded] = useState(true)
  const [activity, setActivity] = useState<CatActivityResponse | null>(null)
  const [prefs, setPrefs] = useState<CatPreferences>(() => defaultPreferences(catId))
  const [memoryFileCount, setMemoryFileCount] = useState<number | null>(null)
  const [modelsCatalog, setModelsCatalog] = useState<CatsModelsResponse | null>(null)
  const [bindings, setBindings] = useState<WorkspaceBindingRecord[]>([])
  const [selectedBindingId, setSelectedBindingId] = useState('')
  const [automations, setAutomations] = useState<CatAutomationRecord[]>([])
  const [connectors, setConnectors] = useState<CatConnectorRecord[]>([])
  const [connectorFormOpen, setConnectorFormOpen] = useState(false)
  const [connectorForm, setConnectorForm] = useState<ConnectorFormState>(() => emptyConnectorForm())
  const [connectorTestResults, setConnectorTestResults] = useState<
    Record<
      string,
      {
        ok: boolean
        detail: string
        probe_status?: string
        app_enabled?: boolean
        group_msg_status?: string
      }
    >
  >({})
  const [confirmDeleteConnectorId, setConfirmDeleteConnectorId] = useState<string | null>(null)
  const [connectorView, setConnectorView] = useState<'list' | 'detail'>('list')
  const [selectedConnectorId, setSelectedConnectorId] = useState<string | null>(null)
  const [connectorDetailMenuOpen, setConnectorDetailMenuOpen] = useState(false)
  const [feishuModalOpen, setFeishuModalOpen] = useState(false)
  const [memberFormOpen, setMemberFormOpen] = useState(false)
  const [memberError, setMemberError] = useState<string | null>(null)
  const [memberKind, setMemberKind] = useState<'person' | 'group'>('person')
  const [memberId, setMemberId] = useState('')
  const [memberName, setMemberName] = useState('')
  const [showAdvancedTools, setShowAdvancedTools] = useState(false)
  const [confirmDeleteAutomationId, setConfirmDeleteAutomationId] = useState<string | null>(null)
  const [automationMenuJobId, setAutomationMenuJobId] = useState<string | null>(null)
  const [liveAction, setLiveAction] = useState<{ catId: string; actionText: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const [displayNameDraft, setDisplayNameDraft] = useState('')
  const [modelDraft, setModelDraft] = useState<{
    provider: string
    provider_account_id: string | null
    model: string
    effort: CatsEffort
  }>({ provider: '', provider_account_id: null, model: '', effort: 'medium' })
  const [permissionDraft, setPermissionDraft] = useState<CatsPermissionMode>('controlled')
  const [newRepoPath, setNewRepoPath] = useState('')
  const [newBaseRef, setNewBaseRef] = useState('')
  const [updateStatus, setUpdateStatus] = useState<string | null>(null)
  const [debugInfo, setDebugInfo] = useState<boolean>(() => {
    try {
      return localStorage.getItem('cats_sidebar_debug') === '1'
    } catch {
      return false
    }
  })
  const fileInputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const catGroupsRef = useRef<CatGroupPresence[]>([])
  const filePreviewRequestRef = useRef(0)
  const memoryHistoryRequestRef = useRef(0)
  const historyRequestRef = useRef(0)

  useEffect(() => {
    setTab('home')
    setSettingsOpen(false)
    setMemorySettingsOpen(false)
    memoryHistoryRequestRef.current += 1
    setMemoryHistory([])
    setMemoryHistoryLoading(false)
    setMemoryHistoryError(null)
    setMenuOpen(false)
    setConfirmDelete(false)
    setSelectedGeneration(null)
    historyRequestRef.current += 1
    setGenerations(null)
    setGenerationsUnavailable(false)
    setHistoryView(null)
    setHistoryNotice(null)
    setSessionsExpanded(true)
    setUpdateStatus(null)
    setConnectorFormOpen(false)
    setConnectorForm(emptyConnectorForm())
    setConfirmDeleteConnectorId(null)
    setConnectorTestResults({})
    setConnectorView('list')
    setSelectedConnectorId(null)
    setConnectorDetailMenuOpen(false)
    setFeishuModalOpen(false)
    setMemberFormOpen(false)
    setMemberError(null)
    setMemberKind('person')
    setMemberId('')
    setMemberName('')
    setShowAdvancedTools(false)
    setChatSearch('')
    setFileSearch('')
    setFileRoot('')
    setFileEntriesByDir({})
    setExpandedDirs({})
    setFileDirLoading({})
    setFileDirErrors({})
    setFileTreeLoaded(false)
    setFileMenuOpen(false)
    setShowActivity(false)
    setPreviewTarget(null)
    setPreviewFile(null)
    setPreviewLoading(false)
    setPreviewError(null)
    setLiveAction(null)
    filePreviewRequestRef.current += 1
  }, [catId])

  // Batch O3-M: direct Cat settings entrance (from Sidebar context menu / global signal).
  useEffect(() => {
    if (!settingsRequestKey) return
    setTab('home')
    setMemorySettingsOpen(false)
    setSettingsOpen(true)
  }, [settingsRequestKey, catId])

  useEffect(() => {
    const handleOpenSettings = (event: Event) => {
      const detail = (event as CustomEvent<{ catId?: string }>).detail
      if (!detail?.catId || detail.catId !== catId) return
      setTab('home')
      setMemorySettingsOpen(false)
      setSettingsOpen(true)
    }
    window.addEventListener('cats:open-cat-settings', handleOpenSettings as EventListener)
    return () =>
      window.removeEventListener('cats:open-cat-settings', handleOpenSettings as EventListener)
  }, [catId])

  useEffect(() => {
    const handleLiveAction = (event: Event) => {
      const detail = (event as CustomEvent<{ catId?: string; actionText?: string | null }>).detail
      if (!detail || detail.catId !== catId) return
      const text =
        typeof detail.actionText === 'string' && detail.actionText.trim()
          ? detail.actionText.trim()
          : null
      setLiveAction(text ? { catId, actionText: text } : null)
    }
    window.addEventListener('cats:live-action', handleLiveAction as EventListener)
    return () => window.removeEventListener('cats:live-action', handleLiveAction as EventListener)
  }, [catId])

  const loadAutomationRecords = useCallback(async () => {
    try {
      const res = await catsApi.listCatAutomations(catId)
      setAutomations(Array.isArray(res?.automations) ? res.automations : [])
    } catch {
      // keep existing rows if automation list fails transiently
    }
  }, [catId])

  const loadCatGroups = useCallback(async () => {
    try {
      if (typeof catsApi.listGroups !== 'function' || typeof catsApi.getGroupDetail !== 'function') {
        setCatGroups([])
        return
      }
      const listRes = await catsApi.listGroups()
      const groups = Array.isArray(listRes?.groups) ? listRes.groups : []
      const entries = await Promise.all(
        groups.map(async group => {
          const detail = await catsApi.getGroupDetail(group.group_id).catch(() => null)
          if (!detail) return null
          const members = Array.isArray(detail.members) ? detail.members : []
          if (!members.some(member => member.cat_id === catId)) return null
          let userMessageIds: string[] = []
          try {
            if (typeof catsMetaApi.listGroupUserMessages === 'function') {
              const ids = await catsMetaApi.listGroupUserMessages(group.group_id)
              userMessageIds = Array.isArray(ids) ? ids : []
            }
          } catch {
            userMessageIds = []
          }
          const humanIds = new Set(userMessageIds)
          const messages = Array.isArray(detail.messages) ? detail.messages : []
          let latestReply: { content: string; created_at: string } | undefined
          for (const message of messages) {
            if (message.sender_cat_id !== catId) continue
            if (isHumanGroupMessage(message, humanIds)) continue
            const summary = (message.body || '').replace(/\s+/g, ' ').trim()
            if (!summary) continue
            const ts = Date.parse(message.created_at) || 0
            if (!latestReply || ts >= (Date.parse(latestReply.created_at) || 0)) {
              latestReply = { content: summary, created_at: message.created_at }
            }
          }
          return {
            groupId: group.group_id,
            title: detail.group?.title || group.title || group.group_id,
            latestReply,
            updatedAt: latestReply?.created_at || group.updated_at || '',
          } as CatGroupPresence
        })
      )
      setCatGroups(
        entries
          .filter((entry): entry is CatGroupPresence => Boolean(entry))
          .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      )
    } catch {
      // Group aggregation is non-blocking; keep the previous rows on transient errors.
    }
  }, [catId])

  const loadFilesDir = useCallback(
    async (dirPath: string) => {
      const key = dirPath || ''
      setFileDirLoading(prev => ({ ...prev, [key]: true }))
      setFileDirErrors(prev => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      try {
        const res = await catsApi.listCatFiles(catId, key)
        const entries = Array.isArray(res?.entries) ? res.entries : []
        if (typeof res?.root === 'string') setFileRoot(res.root)
        setFileEntriesByDir(prev => ({ ...prev, [key]: entries }))
        setFileTreeLoaded(true)
      } catch (err) {
        setFileDirErrors(prev => ({ ...prev, [key]: describeError(err) }))
      } finally {
        setFileDirLoading(prev => {
          const next = { ...prev }
          delete next[key]
          return next
        })
      }
    },
    [catId]
  )

  useEffect(() => {
    if (tab !== 'files') return
    if (fileTreeLoaded) return
    if (fileDirLoading['']) return
    if (fileDirErrors['']) return
    void loadFilesDir('')
  }, [tab, catId, fileTreeLoaded, fileDirLoading, fileDirErrors, loadFilesDir])

  // Batch D2: refresh only the persisted generation list. A missing API or a
  // transient failure (503 / network) keeps the previous list (null stays null
  // so the chat tab degrades to the legacy messages-derived sessions).
  const refreshGenerations = useCallback(async () => {
    const fn = (
      catsApi as unknown as { getChatGenerations?: (id: string) => Promise<unknown> }
    ).getChatGenerations
    if (typeof fn !== 'function') {
      setGenerations(null)
      setGenerationsUnavailable(false)
      return null
    }
    try {
      const res = await fn(catId)
      const list = normalizeChatGenerations(res)
      if (list) {
        setGenerations(list)
        setGenerationsUnavailable(false)
        return list
      }
      setGenerationsUnavailable(true)
      return null
    } catch {
      setGenerationsUnavailable(true)
      return null
    }
  }, [catId])

  // Batch D2: external session changes (new session from another surface,
  // forgetCat, run resets) refresh the generation list and leave recap mode.
  useEffect(() => {
    const onExternalSessionChanged = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { catId?: string; generation?: number }
        | undefined
      if (detail?.catId && detail.catId !== catId) return
      historyRequestRef.current += 1
      setHistoryView(null)
      setHistoryNotice(null)
      if (typeof detail?.generation === 'number') setSelectedGeneration(null)
      void refreshGenerations()
    }
    window.addEventListener('nexus:cat-session-changed', onExternalSessionChanged)
    return () => window.removeEventListener('nexus:cat-session-changed', onExternalSessionChanged)
  }, [catId, refreshGenerations])

  const load = useCallback(async (quiet = false) => {
    void loadCatGroups()
    if (quiet) setRefreshing(true)
    else setLoading(true)
    setError(null)
    const call = <T,>(fn: (() => Promise<T>) | undefined): Promise<T | null> => {
      if (typeof fn !== 'function') return Promise.resolve(null)
      try {
        return Promise.resolve(fn()).catch(() => null)
      } catch {
        return Promise.resolve(null)
      }
    }
    const [
      catRes,
      histRes,
      actRes,
      metaRes,
      prefRes,
      memRes,
      modelsRes,
      bindRes,
      autoRes,
      connectorRes,
    ] = await Promise.allSettled([
        call(() => catsApi.getCat(catId)),
        call(() => catsApi.getChatMessages(catId)),
        call(() => catsApi.getCatActivity(catId, 20)),
        call(() => catsMetaApi.getCatMeta(catId)),
        call(() => catsMetaApi.getCatPreferences(catId)),
        call(() => catsApi.getCatsMemory()),
        call(() => catsApi.getModels()),
        call(() => catsApi.listWorkspaceBindings(catId)),
        call(() => catsApi.listCatAutomations(catId)),
        call(() => catsApi.listCatConnectors(catId)),
        // Batch D2: parallel generation list fetch (never rejects; records
        // availability itself so call() does not swallow the signal).
        refreshGenerations(),
      ])

    const nextCat = catRes.status === 'fulfilled' ? catRes.value : null
    if (nextCat?.cat) {
      setCat(nextCat.cat)
      setDisplayNameDraft(nextCat.cat.display_name)
      setPermissionDraft(nextCat.cat.permission_mode)
      setModelDraft({
        provider: nextCat.cat.provider ?? '',
        provider_account_id: nextCat.cat.provider_account_id ?? null,
        model: nextCat.cat.model ?? '',
        effort: (nextCat.cat.effort as CatsEffort | null) ?? 'medium',
      })
    } else if (catRes.status === 'fulfilled' && catRes.value === null) {
      setError(t('Load Cat info failed'))
    }

    if (histRes.status === 'fulfilled' && histRes.value) {
      setMessages(Array.isArray(histRes.value.messages) ? histRes.value.messages : [])
      setGeneration(Number(histRes.value.generation) || 1)
    }
    if (actRes.status === 'fulfilled' && actRes.value) setActivity(actRes.value)
    if (metaRes.status === 'fulfilled' && metaRes.value) {
      const foundMeta = metaRes.value
      setMeta(foundMeta)
      if (foundMeta.avatar_hash) {
        const presetId = parsePresetAvatarId(foundMeta.avatar_hash)
        if (!presetId) {
          const url = await Promise.resolve(catsMetaApi.getAvatarDataUrl(foundMeta.avatar_hash)).catch(
            () => null
          )
          setAvatarUrl(url)
        } else {
          setAvatarUrl(null)
        }
      } else {
        setAvatarUrl(null)
      }
    }
    if (prefRes.status === 'fulfilled' && prefRes.value) {
      setPrefs(prefRes.value)
    }
    if (memRes.status === 'fulfilled' && memRes.value) {
      const files = memRes.value.files && typeof memRes.value.files === 'object' ? memRes.value.files : {}
      setMemoryFileCount(Object.keys(files).length)
    }
    if (modelsRes.status === 'fulfilled' && modelsRes.value) setModelsCatalog(modelsRes.value)
    if (bindRes.status === 'fulfilled' && bindRes.value) {
      setBindings(Array.isArray(bindRes.value.bindings) ? bindRes.value.bindings : [])
    }
    if (autoRes.status === 'fulfilled' && autoRes.value) {
      const nextAutomations = Array.isArray(autoRes.value.automations) ? autoRes.value.automations : []
      setAutomations(nextAutomations)
      const memoryAutomationRow = nextAutomations.find(
        item => item.builtin || item.key === MEMORY_AUTOMATION_KEY
      )
      if (memoryAutomationRow) {
        setPrefs(prev => ({ ...prev, memory_maintenance_enabled: memoryAutomationRow.enabled }))
      }
    }
    if (connectorRes.status === 'fulfilled' && connectorRes.value) {
      setConnectors(Array.isArray(connectorRes.value.connectors) ? connectorRes.value.connectors : [])
    }
    setLoading(false)
    setRefreshing(false)
  }, [catId, loadCatGroups, refreshGenerations, t])

  useEffect(() => {
    void load(false)
  }, [load])

  useEffect(() => {
    catGroupsRef.current = catGroups
  }, [catGroups])

  // Batch P7 G2-2: another group tab/relay step emits `cats:inventory-changed`;
  // keep the sidebar home cross-group summary fresh with a 300ms debounce, and only
  // refresh when the changed group actually contains the currently open Cat.
  useEffect(() => {
    let disposed = false
    let debounceTimer: number | null = null

    const refreshForChangedGroup = async (groupId: string | null) => {
      if (groupId) {
        const knownMember = catGroupsRef.current.some(group => group.groupId === groupId)
        if (!knownMember) {
          try {
            if (typeof catsApi.getGroupDetail !== 'function') return
            const detail = await catsApi.getGroupDetail(groupId)
            const members = Array.isArray(detail?.members) ? detail.members : []
            if (!members.some(member => member?.cat_id === catId)) return
          } catch {
            return
          }
        }
      }
      if (!disposed) void loadCatGroups()
    }

    const handleInventoryChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ groupId?: unknown } | undefined>).detail
      const groupId =
        detail && typeof detail.groupId === 'string' && detail.groupId.trim() ? detail.groupId.trim() : null
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null
        void refreshForChangedGroup(groupId)
      }, 300)
    }

    window.addEventListener('cats:inventory-changed', handleInventoryChanged)
    return () => {
      disposed = true
      window.removeEventListener('cats:inventory-changed', handleInventoryChanged)
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
    }
  }, [catId, loadCatGroups])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  const announce = (message: string, kind: 'success' | 'error' = 'success') => {
    if (kind === 'error') setError(message)
    else setError(null)
    showToast(message, kind)
  }

  const emitInventoryChanged = () => {
    try {
      window.dispatchEvent(new CustomEvent('cats:inventory-changed', { detail: { catId } }))
    } catch {
      // ignore environment without window
    }
  }

  const handleTogglePause = async () => {
    if (!cat) return
    setMenuOpen(false)
    setBusy('pause')
    setError(null)
    try {
      const res =
        cat.state === 'paused'
          ? await catsApi.resumeCat(catId)
          : await catsApi.pauseCat(catId)
      if (res?.cat) setCat(res.cat)
      else await load(true)
      announce(cat.state === 'paused' ? t('Cat resumed') : t('Cat paused'))
      emitInventoryChanged()
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleConfirmDelete = async () => {
    setBusy('delete')
    setError(null)
    try {
      await catsApi.deleteCat(catId)
      let metaError: unknown = null
      try {
        await catsMetaApi.deleteCatMeta(catId)
      } catch (err) {
        metaError = err
      }
      emitInventoryChanged()
      showToast(
        metaError
          ? t('Cat deleted, but metadata cleanup failed: {detail}', { detail: describeError(metaError) })
          : t('Cat deleted'),
        metaError ? 'error' : 'success'
      )
      if (onDeleted) onDeleted(catId)
      else onClose()
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const refreshCatVersionAfterConflict = async () => {
    try {
      const latest = await catsApi.getCat(catId)
      if (latest?.cat) setCat(latest.cat)
      return latest?.cat?.config_version ?? null
    } catch {
      return null
    }
  }

  /**
   * Persist a Cat config patch. On 409 conflict, refresh the latest Cat version
   * while preserving the caller's draft fields so the next save can succeed.
   */
  const saveCatConfigWithConflictRefresh = async (
    patch: Omit<Parameters<typeof catsApi.updateCatConfig>[1], 'expected_config_version'>,
    options: { busyKey: string; successMessage: string; errorPrefix?: string }
  ): Promise<boolean> => {
    if (!cat) return false
    setBusy(options.busyKey)
    setError(null)
    try {
      const res = await catsApi.updateCatConfig(catId, {
        expected_config_version: cat.config_version,
        ...patch,
      })
      if (res?.cat) setCat(res.cat)
      announce(options.successMessage)
      emitInventoryChanged()
      return true
    } catch (err) {
      if (err instanceof CatsApiError && err.status === 409) {
        const version = await refreshCatVersionAfterConflict()
        const suffix =
          version !== null
            ? t('Refreshed to the latest version (v{version}); your draft is preserved—please save again', {
                version,
              })
            : t('Tried to refresh to the latest version—please try saving again later')
        announce(
          t('{prefix}: {detail}; {suffix}', {
            prefix: options.errorPrefix ?? t('Save failed'),
            detail: describeError(err),
            suffix,
          }),
          'error'
        )
      } else {
        announce(describeError(err), 'error')
      }
      return false
    } finally {
      setBusy(null)
    }
  }

  const handleSaveGeneral = async () => {
    if (!cat) return
    const trimmed = displayNameDraft.trim()
    if (!trimmed) {
      announce(t('Display name cannot be empty'), 'error')
      return
    }
    await saveCatConfigWithConflictRefresh(
      { display_name: trimmed },
      {
        busyKey: 'general',
        successMessage: t('General settings saved'),
        errorPrefix: t('Failed to save general settings'),
      }
    )
  }

  const handleAvatarUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    setBusy('avatar')
    setError(null)
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ''))
        reader.onerror = () => reject(reader.error ?? new Error(t('Failed to read avatar')))
        reader.readAsDataURL(file)
      })
      const uploaded = await catsMetaApi.uploadAvatar({
        catId,
        base64: dataUrl,
        mimeType: file.type || undefined,
      })
      setAvatarUrl(uploaded.dataUrl)
      setMeta(prev =>
        prev
          ? { ...prev, avatar_hash: uploaded.avatar_hash }
          : {
              cat_id: catId,
              avatar_hash: uploaded.avatar_hash,
              template_id: null,
              template_version: null,
              soul_pending: 0,
              metadata_pending: 0,
              updated_at: new Date().toISOString(),
            }
      )
      announce(t('Avatar updated'))
      emitInventoryChanged()
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
      if (event.target) event.target.value = ''
    }
  }

  const handleSelectPresetAvatar = async (presetId: PresetAvatarId) => {
    setBusy('avatar')
    setError(null)
    try {
      const saved = await catsMetaApi.upsertCatMeta({
        cat_id: catId,
        avatar_hash: toPresetAvatarHash(presetId),
      })
      setMeta(saved)
      setAvatarUrl(null)
      announce(t('Avatar updated'))
      emitInventoryChanged()
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleSaveModel = async () => {
    if (!cat) return
    await saveCatConfigWithConflictRefresh(
      {
        provider: modelDraft.provider || null,
        provider_account_id: modelDraft.provider_account_id,
        model: modelDraft.model || null,
        effort: modelDraft.effort,
      },
      {
        busyKey: 'model',
        successMessage: t('Model settings saved'),
        errorPrefix: t('Failed to save model settings'),
      }
    )
  }

  const savePreferences = async (
    patch: Partial<Omit<CatPreferences, 'notifications'>> & { notifications?: Partial<CatNotificationPrefs> }
  ) => {
    const base = prefs ?? defaultPreferences(catId)
    const next: CatPreferences = {
      ...base,
      ...patch,
      notifications: { ...base.notifications, ...(patch.notifications ?? {}) } as CatNotificationPrefs,
    }
    setPrefs(next)
    setError(null)
    try {
      const saved = await catsMetaApi.updateCatPreferences({
        cat_id: catId,
        memory_maintenance_enabled: next.memory_maintenance_enabled,
        stale_after_days: next.stale_after_days,
        who_can_ask: next.who_can_ask,
        notifications: next.notifications,
      })
      setPrefs(saved)
      announce(t('Behavior preferences saved'))
    } catch (err) {
      announce(describeError(err), 'error')
      void load(true)
    }
  }

  const handlePermissionSave = async () => {
    if (!cat) return
    await saveCatConfigWithConflictRefresh(
      { permission_mode: permissionDraft },
      {
        busyKey: 'permission',
        successMessage: t('Workspace permission saved'),
        errorPrefix: t('Failed to save workspace permission'),
      }
    )
  }

  const handleAddWorkspace = async () => {
    const repo = newRepoPath.trim()
    if (!repo) {
      announce(t('Enter a workspace path'), 'error')
      return
    }
    setBusy('workspace-add')
    setError(null)
    try {
      const ref = newBaseRef.trim()
      await catsApi.createWorkspaceBinding(catId, ref ? { repo_path: repo, base_ref: ref } : { repo_path: repo })
      const list = await catsApi.listWorkspaceBindings(catId)
      setBindings(Array.isArray(list.bindings) ? list.bindings : [])
      setNewRepoPath('')
      setNewBaseRef('')
      announce(t('Workspace binding added'))
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleDeleteWorkspace = async (bindingId: string) => {
    setBusy(`workspace-delete-${bindingId}`)
    setError(null)
    try {
      await catsApi.deleteWorkspaceBinding(catId, bindingId)
      setBindings(prev => prev.filter(item => item.binding_id !== bindingId))
      announce(t('Workspace binding removed'))
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleNewSession = async () => {
    setBusy('new-session')
    setError(null)
    try {
      const res = await catsApi.forgetCat(catId)
      try {
        window.dispatchEvent(
          new CustomEvent('nexus:cat-session-changed', {
            detail: { catId, generation: res.generation },
          })
        )
      } catch {
        // ignore
      }
      historyRequestRef.current += 1
      setGeneration(res.generation)
      setSelectedGeneration(res.generation)
      setMessages([])
      setHistoryView(null)
      setHistoryNotice(null)
      announce(t('Created a new session (generation {gen})', { gen: res.generation }))
      void refreshGenerations()
      void load(true)
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  // Batch D2: load a past generation into a read-only recap panel. Never
  // overwrites the live `messages` timeline and never issues a write request.
  const loadHistoricalGeneration = async (gen: number) => {
    const token = ++historyRequestRef.current
    setHistoryNotice(null)
    setHistoryView({ generation: gen, messages: [], loading: true, error: null })
    try {
      const res = await catsApi.getChatMessages(catId, gen)
      if (historyRequestRef.current !== token) return
      const list = res && Array.isArray(res.messages) ? res.messages : []
      setHistoryView({ generation: gen, messages: list, loading: false, error: null })
    } catch (err) {
      if (historyRequestRef.current !== token) return
      const code = (err as { code?: unknown } | null)?.code
      const status = (err as { status?: unknown } | null)?.status
      if (code === 'chat_generation_not_found' || status === 404) {
        // The generation disappeared server-side: refresh list and fall back
        // to the current generation without crashing.
        setHistoryView(null)
        setSelectedGeneration(null)
        setHistoryNotice(t('That historical session no longer exists; returned to the current session'))
        await refreshGenerations()
        return
      }
      setHistoryView({
        generation: gen,
        messages: [],
        loading: false,
        error: t('Failed to load historical session: {detail}', { detail: formatCatsError(err, t) }),
      })
    }
  }

  const handleSelectSession = (gen: number) => {
    setSelectedGeneration(gen)
    try {
      window.dispatchEvent(
        new CustomEvent('nexus:cat-session-selected', {
          detail: { catId, generation: gen },
        })
      )
    } catch {
      // ignore
    }
    const isCurrent =
      gen === generation || Boolean(generations?.some(item => item.generation === gen && item.current))
    if (isCurrent) {
      historyRequestRef.current += 1
      setHistoryView(null)
      setHistoryNotice(null)
      return
    }
    // Only fetch a historical generation when the persisted generation list is
    // available; otherwise keep the pre-D2 legacy selection behaviour.
    if (generations !== null) void loadHistoricalGeneration(gen)
  }

  const handleResetPreferences = async () => {
    await savePreferences({
      stale_after_days: DEFAULT_CAT_PREFERENCES.stale_after_days,
      who_can_ask: DEFAULT_CAT_PREFERENCES.who_can_ask,
      notifications: { ...DEFAULT_CAT_NOTIFICATION_PREFS },
    })
  }

  const generalDirty = Boolean(cat) && displayNameDraft.trim() !== (cat?.display_name ?? '')
  const stateLabel = stateLabelFor(cat?.state, t)
  const permissionDirty = Boolean(cat) && permissionDraft !== (cat?.permission_mode ?? 'controlled')
  const modelDirty =
    Boolean(cat) &&
    (modelDraft.provider !== (cat?.provider ?? '') ||
      (modelDraft.provider_account_id ?? null) !== (cat?.provider_account_id ?? null) ||
      modelDraft.model !== (cat?.model ?? '') ||
      (modelDraft.effort ?? 'medium') !== ((cat?.effort as CatsEffort | null) ?? 'medium'))

  const summary = useMemo(() => {
    const assistant = [...messages].reverse().find(m => m.role === 'assistant' && m.content.trim())
    if (assistant?.content.trim()) return shortText(assistant.content, 120)
    const audit = activity?.audit_events?.[0]?.summary?.trim()
    if (audit) return shortText(audit, 120)
    return t('No summary yet')
  }, [messages, activity, t])

  const recentMessage = useMemo(() => {
    const latest = [...messages].reverse().find(m => m.content.trim())
    if (!latest) return null
    return {
      role: latest.role === 'assistant' ? 'Cat' : latest.role === 'user' ? t('You') : t('System'),
      text: shortText(latest.content, 140),
      time: latest.created_at,
    }
  }, [messages, t])

  const aggregatedRecentLine = useMemo(() => {
    const latestGroup = catGroups.reduce<CatGroupPresence | null>((best, group) => {
      if (!group.latestReply) return best
      if (!best?.latestReply) return group
      return (Date.parse(group.latestReply.created_at) || 0) >=
        (Date.parse(best.latestReply.created_at) || 0)
        ? group
        : best
    }, null)
    const latestMain = [...messages].reverse().find(m => m.content.trim())
    const mainTs = latestMain ? Date.parse(latestMain.created_at) || 0 : 0
    const groupTs = latestGroup?.latestReply
      ? Date.parse(latestGroup.latestReply.created_at) || 0
      : 0
    if (latestGroup?.latestReply && (!latestMain || groupTs > mainTs)) {
      return `${latestGroup.title} · ${shortText(latestGroup.latestReply.content, 140)}`
    }
    return recentMessage ? recentMessage.text : t('No recent messages')
  }, [catGroups, messages, recentMessage, t])
  const liveActionText = liveAction?.catId === catId ? liveAction.actionText : null
  const headerPreviewLine = liveActionText ?? aggregatedRecentLine

  const copyText = async (text: string, successMessage: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = text
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
        document.body.removeChild(textarea)
        if (!ok) throw new Error(t('Clipboard is unavailable'))
      }
      announce(successMessage)
    } catch (err) {
      announce(t('Copy failed: {detail}', { detail: describeError(err) }), 'error')
    }
  }

  const buildSharePayload = () => {
    const payload = {
      cat_id: catId,
      display_name: cat?.display_name || 'Cat',
      state: cat?.state ?? null,
      provider: cat?.provider ?? null,
      model: cat?.model ?? null,
      effort: cat?.effort ?? null,
      permission_mode: cat?.permission_mode ?? null,
      config_version: cat?.config_version ?? null,
      created_at: cat?.created_at ?? null,
      updated_at: cat?.updated_at ?? null,
      summary,
      recent_message: recentMessage?.text ?? null,
      memory_file_count: memoryFileCount ?? 0,
      workspaces: bindings.map(b => ({ repo_path: b.repo_path, base_ref: b.base_ref ?? null })),
    }
    return JSON.stringify(payload, null, 2)
  }

  const handleShareCat = () => {
    void copyText(buildSharePayload(), t('Copied Cat export JSON / summary'))
  }

  const handleCopyPath = () => {
    const pathValue = bindings[0]?.repo_path ?? `cats://${catId}`
    void copyText(pathValue, t('Copied path: {path}', { path: pathValue }))
  }

  const memoryAutomation = useMemo(
    () =>
      automations.find(
        automation => automation.builtin || automation.key === MEMORY_AUTOMATION_KEY
      ) ?? null,
    [automations]
  )

  useEffect(() => {
    if (!memoryAutomation) return
    const parsed = parseMemorySchedule(memoryAutomation.schedule_expr)
    setMemoryFrequency(parsed.frequency)
    setMemoryTime(parsed.time)
  }, [memoryAutomation?.automation_id, memoryAutomation?.schedule_expr])

  const handleAutomationGuide = () => {
    try {
      window.dispatchEvent(
        new CustomEvent('nexus:cat-composer-prefill', {
          detail: { catId, text: t('Set up an automation to') },
        })
      )
    } catch {
      // ignore environments without window
    }
  }

  const loadMemoryHistory = useCallback(async () => {
    if (typeof catsApi.listCatMemoryHistory !== 'function') {
      setMemoryHistory([])
      setMemoryHistoryLoading(false)
      return
    }
    const requestId = ++memoryHistoryRequestRef.current
    setMemoryHistoryLoading(true)
    setMemoryHistoryError(null)
    try {
      const raw = (await catsApi.listCatMemoryHistory(catId, 20)) as
        | CatMemoryHistoryRecord[]
        | { items?: CatMemoryHistoryRecord[]; history?: CatMemoryHistoryRecord[] }
        | null
        | undefined
      if (requestId !== memoryHistoryRequestRef.current) return
      const rows = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.items)
          ? raw.items
          : Array.isArray(raw?.history)
            ? raw.history
            : []
      setMemoryHistory(
        rows
          .filter((row): row is CatMemoryHistoryRecord => Boolean(row && typeof row === 'object'))
          .map((row, index) => ({
            ...row,
            row_id: String(row.row_id || row.id || `${row.path || 'row'}@${row.version ?? index}`),
          }))
      )
    } catch (err) {
      if (requestId !== memoryHistoryRequestRef.current) return
      setMemoryHistory([])
      setMemoryHistoryError(describeError(err))
    } finally {
      if (requestId === memoryHistoryRequestRef.current) setMemoryHistoryLoading(false)
    }
  }, [catId])

  useEffect(() => {
    if (!memorySettingsOpen) {
      memoryHistoryRequestRef.current += 1
      setMemoryHistoryLoading(false)
      return
    }
    void loadMemoryHistory()
  }, [memorySettingsOpen, catId, loadMemoryHistory])

  const handleUndoMemoryHistory = async (row: CatMemoryHistoryRecord) => {
    const rowId = String(row.row_id || row.id || '').trim()
    if (!rowId) return
    setBusy(`memory-undo-${rowId}`)
    setMemoryHistoryError(null)
    try {
      const res = await catsApi.undoCatMemory(catId, rowId)
      if (res && res.ok === false) throw new Error(t('Undo did not complete'))
      if (res?.automation) upsertAutomationState(res.automation)
      else await loadAutomationRecords()
      await loadMemoryHistory()
      announce(t('Undid this memory consolidation'))
    } catch (err) {
      const message = describeError(err)
      setMemoryHistoryError(message)
      announce(message, 'error')
    } finally {
      setBusy(null)
    }
  }

  const handlePersistMemorySchedule = async (
    frequency: MemoryScheduleFrequency,
    time: string
  ) => {
    setMemoryFrequency(frequency)
    setMemoryTime(time)
    if (!memoryAutomation) return
    const scheduleExpr = buildMemoryScheduleExpr(frequency, time)
    setBusy(`automation-schedule-${memoryAutomation.automation_id}`)
    setError(null)
    try {
      const res = await catsApi.updateCatAutomation(catId, memoryAutomation.automation_id, {
        schedule_type: frequency === 'daily' ? 'daily' : 'cron',
        schedule_expr: scheduleExpr,
      })
      if (res?.automation) upsertAutomationState(res.automation)
      else await loadAutomationRecords()
      announce(t('Memory maintenance schedule saved'))
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleCopyAutomationJob = (automation: CatAutomationRecord) => {
    setAutomationMenuJobId(null)
    void copyText(
      automation.automation_id,
      t('Copied automation task ID: {id}', { id: automation.automation_id })
    )
  }

  const upsertAutomationState = (updated: CatAutomationRecord) => {
    setAutomations(prev => {
      const exists = prev.some(item => item.automation_id === updated.automation_id)
      return exists
        ? prev.map(item => (item.automation_id === updated.automation_id ? updated : item))
        : [...prev, updated]
    })
  }

  const handleRunAutomation = async (automation: CatAutomationRecord) => {
    setAutomationMenuJobId(null)
    setBusy(`automation-run-${automation.automation_id}`)
    setError(null)
    try {
      const res = await catsApi.runCatAutomation(catId, automation.automation_id)
      const updated = res?.automation ?? null
      if (updated) upsertAutomationState(updated)
      else await loadAutomationRecords()
      const detail = res?.detail || updated?.last_summary || ''
      announce(
        detail
          ? t('Ran “{name}” once: {detail}', { name: automation.name, detail })
          : t('Ran “{name}” once', { name: automation.name })
      )
      if (automation.builtin || automation.key === MEMORY_AUTOMATION_KEY) {
        await loadMemoryHistory()
      }
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleToggleAutomation = async (automation: CatAutomationRecord, enabled: boolean) => {
    setAutomationMenuJobId(null)
    setBusy(`automation-toggle-${automation.automation_id}`)
    setError(null)
    try {
      const res = await catsApi.updateCatAutomation(catId, automation.automation_id, { enabled })
      if (res?.automation) upsertAutomationState(res.automation)
      else await loadAutomationRecords()
      if (automation.builtin || automation.key === MEMORY_AUTOMATION_KEY) {
        setPrefs(prev => ({ ...prev, memory_maintenance_enabled: enabled }))
      }
      announce(enabled ? t('“{name}” enabled', { name: automation.name }) : t('“{name}” paused', { name: automation.name }))
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleDeleteAutomation = async (automation: CatAutomationRecord) => {
    setAutomationMenuJobId(null)
    setConfirmDeleteAutomationId(null)
    if (automation.builtin) {
      announce(t('Built-in automations cannot be deleted; pause them or edit the schedule'), 'error')
      return
    }
    setBusy(`automation-delete-${automation.automation_id}`)
    setError(null)
    try {
      await catsApi.deleteCatAutomation(catId, automation.automation_id)
      setAutomations(prev => prev.filter(item => item.automation_id !== automation.automation_id))
      announce(t('Automation “{name}” deleted', { name: automation.name }))
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const selectConnector = (connector: CatConnectorRecord) => {
    setSelectedConnectorId(connector.connector_id)
    setConnectorView('detail')
    setConnectorDetailMenuOpen(false)
    setConfirmDeleteConnectorId(null)
    setConnectorFormOpen(false)
    setMemberFormOpen(false)
    setMemberKind('person')
    setMemberId('')
    setMemberName('')
    setError(null)
  }

  const openConnectorOnboarding = (type: CatConnectorType = 'feishu') => {
    setError(null)
    setMemberFormOpen(false)
    if (type === 'feishu') {
      setConnectorFormOpen(false)
      setFeishuModalOpen(true)
      return
    }
    setConnectorForm(emptyConnectorForm(type))
    setConnectorFormOpen(true)
  }

  const openConnectorRow = (type: CatConnectorType) => {
    const existing = connectors.find(item => item.connector_type === type)
    if (existing) {
      selectConnector(existing)
      return
    }
    openConnectorOnboarding(type)
  }

  const handleFeishuConnectorSaved = useCallback((saved: CatConnectorRecord) => {
    setConnectors(prev => {
      const exists = prev.some(item => item.connector_id === saved.connector_id)
      return exists
        ? prev.map(item => (item.connector_id === saved.connector_id ? saved : item))
        : [...prev, saved]
    })
    setConnectorTestResults(prev => {
      const next = { ...prev }
      delete next[saved.connector_id]
      return next
    })
  }, [])

  const handleFeishuModalFinished = useCallback((saved: CatConnectorRecord | null) => {
    const targetId = saved?.connector_id
    if (targetId) {
      setSelectedConnectorId(targetId)
      setConnectorView('detail')
      setConfirmDeleteConnectorId(null)
      setMemberFormOpen(false)
    }
  }, [])

  const openEditConnector = (connector: CatConnectorRecord) => {
    setConnectorForm(connectorFormFromRecord(connector))
    setConnectorFormOpen(true)
    setError(null)
  }

  const handleSaveConnector = async () => {
    const isFeishu = connectorForm.connector_type === 'feishu'
    const label =
      connectorForm.label.trim() ||
      (isFeishu
        ? connectorForm.webhook_url.trim()
          ? t('Feishu bot')
          : ''
        : connectorForm.email.trim())
    const config: Record<string, unknown> = isFeishu
      ? {
          webhook_url: connectorForm.webhook_url.trim(),
          app_id: connectorForm.app_id.trim(),
          app_secret: connectorForm.app_secret.trim(),
        }
      : {
          email: connectorForm.email.trim(),
          auth_code: connectorForm.auth_code.trim(),
        }
    const input: UpsertCatConnectorInput = {
      ...(connectorForm.connector_id ? { connector_id: connectorForm.connector_id } : {}),
      connector_type: connectorForm.connector_type,
      label,
      enabled: connectorForm.enabled,
      config,
    }
    setBusy('connector-save')
    setError(null)
    try {
      const res = await catsApi.upsertCatConnector(catId, input)
      const saved = res?.connector
      if (saved) {
        setConnectors(prev => {
          const exists = prev.some(item => item.connector_id === saved.connector_id)
          return exists
            ? prev.map(item => (item.connector_id === saved.connector_id ? saved : item))
            : [...prev, saved]
        })
        setConnectorTestResults(prev => {
          const next = { ...prev }
          delete next[saved.connector_id]
          return next
        })
        setSelectedConnectorId(saved.connector_id)
        setConnectorView('detail')
      } else {
        await load(true)
      }
      setConnectorFormOpen(false)
      setConnectorForm(emptyConnectorForm())
      announce(
        connectorForm.connector_id
          ? t('{type} connector updated', { type: connectorTypeLabel(connectorForm.connector_type, t) })
          : t('{type} connector added', { type: connectorTypeLabel(connectorForm.connector_type, t) })
      )
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleTestConnector = async (connector: CatConnectorRecord) => {
    setBusy(`connector-test-${connector.connector_id}`)
    setError(null)
    try {
      const res = await catsApi.testCatConnector(catId, connector.connector_id)
      const result = {
        ok: Boolean(res?.ok),
        detail: String(res?.detail || ''),
        probe_status: res?.probe_status,
        app_enabled: res?.app_enabled,
        group_msg_status: res?.group_msg_status,
      }
      setConnectorTestResults(prev => ({ ...prev, [connector.connector_id]: result }))
      const typeName = connectorTypeLabel(connector.connector_type, t)
      announce(
        result.ok
          ? result.detail
            ? t('{type} connectivity OK: {detail}', { type: typeName, detail: result.detail })
            : t('{type} connectivity OK', { type: typeName })
          : result.detail
            ? t('{type} connectivity failed: {detail}', { type: typeName, detail: result.detail })
            : t('{type} connectivity failed', { type: typeName }),
        result.ok ? 'success' : 'error'
      )
    } catch (err) {
      setConnectorTestResults(prev => ({
        ...prev,
        [connector.connector_id]: { ok: false, detail: describeError(err) },
      }))
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleDeleteConnector = async (connector: CatConnectorRecord) => {
    setBusy(`connector-delete-${connector.connector_id}`)
    setError(null)
    try {
      await catsApi.deleteCatConnector(catId, connector.connector_id)
      setConnectors(prev => prev.filter(item => item.connector_id !== connector.connector_id))
      setConfirmDeleteConnectorId(prev => (prev === connector.connector_id ? null : prev))
      setConnectorTestResults(prev => {
        const next = { ...prev }
        delete next[connector.connector_id]
        return next
      })
      if (connectorForm.connector_id === connector.connector_id) {
        setConnectorFormOpen(false)
        setConnectorForm(emptyConnectorForm())
      }
      if (selectedConnectorId === connector.connector_id) {
        setSelectedConnectorId(null)
        setConnectorView('list')
        setMemberFormOpen(false)
      }
      announce(t('{type} connector deleted', { type: connectorTypeLabel(connector.connector_type, t) }))
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleAddConnectorMember = async () => {
    const connector = connectors.find(item => item.connector_id === selectedConnectorId)
    if (!connector) return
    const id = memberId.trim()
    if (!id) {
      setMemberError(t('Enter a member or group ID'))
      return
    }
    setMemberError(null)
    const member: CatConnectorMember = {
      kind: memberKind,
      id,
      ...(memberName.trim() ? { name: memberName.trim() } : {}),
    }
    setBusy(`connector-member-${connector.connector_id}`)
    setError(null)
    try {
      const res = await catsApi.patchCatConnector(catId, connector.connector_id, {
        add_members: [member],
      })
      const updated = res?.connector
      if (updated) {
        setConnectors(prev =>
          prev.map(item => (item.connector_id === updated.connector_id ? updated : item))
        )
      }
      setMemberFormOpen(false)
      setMemberId('')
      setMemberName('')
      setMemberKind('person')
      setMemberError(null)
      announce(t('Added to who-can-ask members'))
    } catch (err) {
      const msg = describeError(err)
      setMemberError(msg)
      announce(msg, 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleRemoveConnectorMember = async (
    connector: CatConnectorRecord,
    kind: 'person' | 'group',
    id: string
  ) => {
    if (!connector) return
    setBusy(`connector-member-${connector.connector_id}`)
    setError(null)
    try {
      const res = await catsApi.patchCatConnector(catId, connector.connector_id, {
        remove_members: [{ kind, id }],
      })
      const updated = res?.connector
      if (updated) {
        setConnectors(prev =>
          prev.map(item => (item.connector_id === updated.connector_id ? updated : item))
        )
      }
      announce(t('Removed from who-can-ask list'))
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const sessions = useMemo(() => {
    // Batch D2: prefer the persisted server-side generation list.
    if (generations !== null) {
      return generations
        .map(entry => {
          const rawPreview = entry.first_user_preview || entry.last_assistant_preview || ''
          return {
            generation: entry.generation,
            count: entry.message_count,
            preview: rawPreview ? shortText(rawPreview, 80) : t('No messages yet'),
            currentGeneration: Boolean(entry.current) || entry.generation === generation,
            updatedAt: entry.updated_at || entry.created_at || null,
          }
        })
        .sort((a, b) => b.generation - a.generation)
    }
    // Legacy fallback: derive from the live message snapshot when the
    // generations API is unavailable or failed.
    const map = new Map<
      number,
      { generation: number; count: number; last: ChatMessageRecord | null; preview: string }
    >()
    for (const message of messages) {
      const gen = Number(message.generation) || generation
      const existing = map.get(gen)
      if (!existing) {
        map.set(gen, {
          generation: gen,
          count: 1,
          last: message,
          preview: message.content ? shortText(message.content, 80) : t('(Empty message)'),
        })
      } else {
        existing.count += 1
        if (!existing.last || String(message.created_at) >= String(existing.last.created_at)) {
          existing.last = message
          existing.preview = message.content ? shortText(message.content, 80) : t('(Empty message)')
        }
      }
    }
    if (!map.has(generation)) {
      map.set(generation, { generation, count: 0, last: null, preview: t('No messages yet') })
    }
    return [...map.values()]
      .sort((a, b) => b.generation - a.generation)
      .map(item => ({
        generation: item.generation,
        count: item.count,
        preview: item.preview,
        currentGeneration: item.generation === generation,
        updatedAt: item.last?.created_at ?? null,
      }))
  }, [generations, messages, generation, t])

  const normalizedChatSearch = chatSearch.trim().toLowerCase()
  const homeChatLatest = useMemo(
    () => [...messages].reverse().find(message => message.content.trim()) ?? null,
    [messages]
  )
  const homeChatSummary = recentMessage?.text ?? summary
  const homeChatMatches = useMemo(() => {
    if (!normalizedChatSearch) return true
    return [t('Main chat'), 'home chat', homeChatSummary, homeChatLatest?.created_at ?? '']
      .join(' ')
      .toLowerCase()
      .includes(normalizedChatSearch)
  }, [normalizedChatSearch, homeChatSummary, homeChatLatest, t])
  const filteredCatGroups = useMemo(() => {
    if (!normalizedChatSearch) return catGroups
    return catGroups.filter(group =>
      `${group.title} ${group.latestReply?.content ?? ''}`.toLowerCase().includes(normalizedChatSearch)
    )
  }, [catGroups, normalizedChatSearch])
  const filteredSessions = useMemo(() => {
    if (!normalizedChatSearch) return sessions
    return sessions.filter(session =>
      [
        t('Session · generation {gen}', { gen: session.generation }),
        session.generation,
        session.preview,
        session.currentGeneration ? t('Current') : `${t('History')} ${t('Read-only')}`,
      ]
        .join(' ')
        .toLowerCase()
        .includes(normalizedChatSearch)
    )
  }, [sessions, normalizedChatSearch, t])
  const chatMatchCount =
    (homeChatMatches ? 1 : 0) + filteredCatGroups.length + filteredSessions.length
  const homeChatRunning = useMemo(() => {
    if (liveActionText) return true
    return Boolean(
      activity?.runs?.some(run => {
        const status = String(run.status || '').toLowerCase()
        return status === 'running' || status === 'in_progress' || status === 'started'
      })
    )
  }, [liveActionText, activity])
  const sortedAutomations = useMemo(() => sortAutomationsForDisplay(automations), [automations])

  const handleOpenHomeChat = () => {
    handleSelectSession(generation)
    try {
      window.dispatchEvent(
        new CustomEvent('cats:open-cat-chat', {
          detail: { catId, title: cat?.display_name || 'Cat' },
        })
      )
    } catch {
      // ignore environments without window
    }
  }

  const normalizedFileSearch = fileSearch.trim().toLowerCase()
  const fileSearchMatches = useMemo(() => {
    if (!normalizedFileSearch) return []
    const seen = new Set<string>()
    const matches: CatFileEntry[] = []
    for (const entries of Object.values(fileEntriesByDir)) {
      for (const entry of entries) {
        if (seen.has(entry.path)) continue
        if (
          entry.name.toLowerCase().includes(normalizedFileSearch) ||
          entry.path.toLowerCase().includes(normalizedFileSearch)
        ) {
          seen.add(entry.path)
          matches.push(entry)
        }
      }
    }
    return matches.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.path.localeCompare(b.path)
    })
  }, [fileEntriesByDir, normalizedFileSearch])

  const handleRefreshFiles = () => {
    setFileSearch('')
    setFileEntriesByDir({})
    setExpandedDirs({})
    setFileDirErrors({})
    setFileTreeLoaded(false)
    setFileMenuOpen(false)
    setPreviewTarget(null)
    setPreviewFile(null)
    setPreviewError(null)
    setPreviewLoading(false)
    filePreviewRequestRef.current += 1
    void loadFilesDir('')
  }

  const handleToggleDir = (entry: CatFileEntry) => {
    const isExpanded = Boolean(expandedDirs[entry.path])
    if (isExpanded) {
      setExpandedDirs(prev => ({ ...prev, [entry.path]: false }))
      return
    }
    setExpandedDirs(prev => ({ ...prev, [entry.path]: true }))
    if (!fileEntriesByDir[entry.path]) void loadFilesDir(entry.path)
  }

  const handleOpenFile = async (entry: CatFileEntry) => {
    const requestId = ++filePreviewRequestRef.current
    setPreviewTarget(entry)
    setPreviewFile(null)
    setPreviewError(null)
    setPreviewLoading(true)
    try {
      const res = await catsApi.readCatFile(catId, entry.path)
      if (requestId !== filePreviewRequestRef.current) return
      setPreviewFile(res)
    } catch (err) {
      if (requestId !== filePreviewRequestRef.current) return
      setPreviewError(describeError(err))
    } finally {
      if (requestId === filePreviewRequestRef.current) setPreviewLoading(false)
    }
  }

  const handleClosePreview = () => {
    filePreviewRequestRef.current += 1
    setPreviewTarget(null)
    setPreviewFile(null)
    setPreviewError(null)
    setPreviewLoading(false)
  }

  const handleExpandAllLoaded = () => {
    const next: Record<string, boolean> = {}
    for (const entries of Object.values(fileEntriesByDir)) {
      for (const entry of entries) {
        if (entry.kind === 'dir') next[entry.path] = true
      }
    }
    setExpandedDirs(next)
    setFileMenuOpen(false)
  }

  const handleCollapseAllDirs = () => {
    setExpandedDirs({})
    setFileMenuOpen(false)
  }

  const handleCopyFileRoot = () => {
    setFileMenuOpen(false)
    if (!fileRoot) {
      announce(t('Files root is not loaded yet'), 'error')
      return
    }
    void copyText(fileRoot, t('Copied root directory path: {path}', { path: fileRoot }))
  }

  const providerNames = useMemo(() => {
    const set = new Set<string>()
    for (const p of modelsCatalog?.providers ?? []) if (p.provider) set.add(p.provider)
    for (const m of modelsCatalog?.models ?? []) if (m.provider) set.add(m.provider)
    if (modelDraft.provider) set.add(modelDraft.provider)
    return [...set]
  }, [modelsCatalog, modelDraft.provider])

  const providerModels = useMemo(() => {
    const models = (modelsCatalog?.models ?? []).filter(
      m => m.available !== false && m.provider === modelDraft.provider
    )
    if (modelDraft.model && !models.some(m => m.model === modelDraft.model)) {
      return [
        ...models,
        {
          model: modelDraft.model,
          display_name: modelDraft.model,
          provider: modelDraft.provider,
          provider_account_id: modelDraft.provider_account_id,
          supported_efforts: [],
          supports_streaming: false,
          supports_tools: false,
          context_window: 0,
          available: true,
        } satisfies CatsModelInfo,
      ]
    }
    return models
  }, [modelsCatalog, modelDraft])

  const effortOptions = useMemo(() => {
    const current = providerModels.find(m => m.model === modelDraft.model)
    const set = new Set<CatsEffort>(current?.supported_efforts?.length ? current.supported_efforts : [])
    for (const effort of modelsCatalog?.efforts ?? []) set.add(effort)
    if (modelDraft.effort) set.add(modelDraft.effort)
    if (set.size === 0) {
      for (const effort of ['low', 'medium', 'high', 'max'] as CatsEffort[]) set.add(effort)
    }
    return [...set]
  }, [providerModels, modelsCatalog, modelDraft.model, modelDraft.effort])

  const presetId = parsePresetAvatarId(meta?.avatar_hash)
  const presetSpec = PRESET_AVATARS.find(p => p.id === presetId)

  function renderFileTreeEntries(dirPath: string, depth: number): React.ReactNode {
    const entries = fileEntriesByDir[dirPath] ?? []
    return entries.map(entry => {
      const isDir = entry.kind === 'dir'
      const expanded = Boolean(expandedDirs[entry.path])
      const dirLoading = Boolean(fileDirLoading[entry.path])
      const dirError = fileDirErrors[entry.path]
      return (
        <div key={entry.path}>
          <button
            type="button"
            data-testid={`cat-file-node-${entry.kind}-${entry.path}`}
            className="w-full flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 transition-colors"
            style={{ paddingLeft: 6 + depth * 14 }}
            title={entry.path}
            onClick={() => {
              if (isDir) handleToggleDir(entry)
              else void handleOpenFile(entry)
            }}
          >
            {isDir ? (
              expanded ? (
                <FolderOpen className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              ) : (
                <Folder className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              )
            ) : (
              <FileText className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
            )}
            <span className="truncate flex-1 text-left">{entry.name}</span>
            {isDir && (
              <ChevronRight
                className={`w-3 h-3 shrink-0 text-neutral-400 transition-transform ${
                  expanded ? 'rotate-90' : ''
                }`}
              />
            )}
          </button>
          {isDir && expanded && (
            <div>
              {dirLoading && (
                <div
                  data-testid={`cat-file-loading-${entry.path}`}
                  className="text-[10px] text-neutral-400 py-1"
                  style={{ paddingLeft: 24 + depth * 14 }}
                >
                  {t('Loading…')}
                </div>
              )}
              {dirError && !dirLoading && (
                <div
                  data-testid={`cat-file-error-${entry.path}`}
                  className="flex items-center gap-1.5 text-[10px] text-red-600 py-1 pr-1"
                  style={{ paddingLeft: 24 + depth * 14 }}
                >
                  <span className="truncate flex-1">{dirError}</span>
                  <button
                    type="button"
                    className="underline shrink-0"
                    onClick={() => void loadFilesDir(entry.path)}
                  >
                    {t('Retry')}
                  </button>
                </div>
              )}
              {!dirLoading && !dirError && renderFileTreeEntries(entry.path, depth + 1)}
              {!dirLoading && !dirError && (fileEntriesByDir[entry.path]?.length ?? 0) === 0 && (
                <div
                  data-testid={`cat-file-empty-${entry.path}`}
                  className="text-[10px] text-neutral-400 py-1"
                  style={{ paddingLeft: 24 + depth * 14 }}
                >
                  {t('Empty directory')}
                </div>
              )}
            </div>
          )}
        </div>
      )
    })
  }

  const selectedConnector = useMemo(
    () => connectors.find(item => item.connector_id === selectedConnectorId) ?? null,
    [connectors, selectedConnectorId]
  )

  const selectedConnectorConfig = selectedConnector?.config || {}
  const selectedConnectorTestResult = selectedConnector
    ? connectorTestResults[selectedConnector.connector_id]
    : undefined
  const selectedFeishuProbeWarning =
    selectedConnector?.connector_type === 'feishu'
      ? describeFeishuProbeWarning(
          selectedConnectorTestResult?.probe_status ??
            (typeof selectedConnectorConfig.probe_status === 'string'
              ? selectedConnectorConfig.probe_status
              : undefined),
          typeof selectedConnectorTestResult?.app_enabled === 'boolean'
            ? selectedConnectorTestResult.app_enabled
            : typeof selectedConnectorConfig.app_enabled === 'boolean'
              ? selectedConnectorConfig.app_enabled
              : undefined,
          selectedConnectorTestResult?.group_msg_status ??
            (typeof selectedConnectorConfig.group_msg_status === 'string'
              ? selectedConnectorConfig.group_msg_status
              : undefined),
          t
        )
      : null
  const selectedOwnerOpenId = String(selectedConnectorConfig.owner_open_id || '')
  const selectedOwnerName = String(selectedConnectorConfig.owner_name || '')
  const selectedMembers: CatConnectorMember[] = Array.isArray(selectedConnectorConfig.allow_members)
    ? (selectedConnectorConfig.allow_members as CatConnectorMember[]).filter(
        member =>
          member &&
          (member.kind === 'person' || member.kind === 'group') &&
          typeof member.id === 'string' &&
          member.id.length > 0
      )
    : []

  const handleToggleConnectorEnabled = async (connector: CatConnectorRecord, enabled: boolean) => {
    setBusy(`connector-toggle-${connector.connector_id}`)
    setError(null)
    try {
      const res = await catsApi.upsertCatConnector(catId, {
        connector_id: connector.connector_id,
        connector_type: connector.connector_type,
        label: connector.label || undefined,
        enabled,
        config: {},
      })
      const updated = res?.connector
      if (updated) {
        setConnectors(prev =>
          prev.map(item => (item.connector_id === updated.connector_id ? updated : item))
        )
      }
      announce(enabled ? t('Connector enabled') : t('Connector paused'))
    } catch (err) {
      announce(describeError(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const renderConnectorForm = () => {
    if (!connectorFormOpen) return null
    return (
      <div
        data-testid="cat-connector-form"
        className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50/60 dark:bg-[#141310] p-2.5"
      >
        <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200 mb-2">
          {connectorForm.connector_id ? t('Edit connector') : t('Add connector')}
        </div>
        <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-form-type">
          {t('Type')}
        </label>
        <select
          id="cat-connector-form-type"
          data-testid="cat-connector-form-type"
          className={`${inputClass} mb-2`}
          value={connectorForm.connector_type}
          disabled={Boolean(connectorForm.connector_id)}
          onChange={e => {
            const nextType = e.target.value as CatConnectorType
            setConnectorForm(prev => ({
              ...emptyConnectorForm(nextType),
              connector_id: prev.connector_id,
              label: prev.label,
              enabled: prev.enabled,
            }))
          }}
        >
          <option value="feishu">{t('Feishu (QR app / Webhook)')}</option>
          <option value="qq_mail">{t('QQ Mail (SMTP)')}</option>
        </select>
        <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-label">
          {t('Name')}
        </label>
        <input
          id="cat-connector-label"
          data-testid="cat-connector-label"
          className={`${inputClass} mb-2`}
          value={connectorForm.label}
          onChange={e => setConnectorForm(prev => ({ ...prev, label: e.target.value }))}
          placeholder={t('e.g. R&D group alerts / personal reminder mailbox')}
        />
        {connectorForm.connector_type === 'feishu' ? (
          <>
            <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-webhook-url">
              Webhook URL
            </label>
            <input
              id="cat-connector-webhook-url"
              data-testid="cat-connector-webhook-url"
              className={`${inputClass} mb-2`}
              value={connectorForm.webhook_url}
              onChange={e => setConnectorForm(prev => ({ ...prev, webhook_url: e.target.value }))}
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
            />
            <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-app-id">
              {t('App ID (16 hex chars starting with cli_)')}
            </label>
            <input
              id="cat-connector-app-id"
              data-testid="cat-connector-app-id"
              className={`${inputClass} mb-2`}
              value={connectorForm.app_id}
              onChange={e => setConnectorForm(prev => ({ ...prev, app_id: e.target.value }))}
              placeholder="cli_xxxxxxxxxxxxxxxx"
            />
            <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-app-secret">
              {t('App Secret (optional; shown masked after saving)')}
            </label>
            <input
              id="cat-connector-app-secret"
              data-testid="cat-connector-app-secret"
              type="password"
              className={`${inputClass} mb-2`}
              value={connectorForm.app_secret}
              onChange={e => setConnectorForm(prev => ({ ...prev, app_secret: e.target.value }))}
              placeholder={t('Leave blank to keep the saved secret')}
            />
          </>
        ) : (
          <>
            <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-email">
              {t('Email address')}
            </label>
            <input
              id="cat-connector-email"
              data-testid="cat-connector-email"
              className={`${inputClass} mb-2`}
              value={connectorForm.email}
              onChange={e => setConnectorForm(prev => ({ ...prev, email: e.target.value }))}
              placeholder="name@qq.com"
            />
            <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-auth-code">
              {t('SMTP auth code (shown masked after saving)')}
            </label>
            <input
              id="cat-connector-auth-code"
              data-testid="cat-connector-auth-code"
              type="password"
              className={`${inputClass} mb-2`}
              value={connectorForm.auth_code}
              onChange={e => setConnectorForm(prev => ({ ...prev, auth_code: e.target.value }))}
              placeholder={t('Leave blank to keep the saved auth code')}
            />
          </>
        )}
        <div className="flex items-center justify-between gap-2 py-1 mb-1 text-[11px] text-neutral-600 dark:text-neutral-300">
          <span>{t('Enable this connector')}</span>
          <ToggleSwitch
            size="sm"
            data-testid="cat-connector-enabled"
            aria-label={t('Enable this connector')}
            checked={connectorForm.enabled}
            onChange={e => setConnectorForm(prev => ({ ...prev, enabled: e.target.checked }))}
          />
        </div>
        <div className="mt-1 flex justify-end gap-2">
          <button
            type="button"
            data-testid="cat-connector-cancel"
            className={buttonClass}
            disabled={busy === 'connector-save'}
            onClick={() => {
              setConnectorFormOpen(false)
              setConnectorForm(emptyConnectorForm())
            }}
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            data-testid="cat-connector-save"
            className={primaryButtonClass}
            disabled={busy === 'connector-save'}
            onClick={() => void handleSaveConnector()}
          >
            <Check className="w-3 h-3" />
            {t('Save connector')}
          </button>
        </div>
      </div>
    )
  }

  const rootFileEntries = fileEntriesByDir[''] ?? []
  const rootFileLoading = Boolean(fileDirLoading['']) && !fileTreeLoaded
  const rootFileError = fileDirErrors['']

  if (loading) {
    return (
      <aside
        data-testid="cat-right-sidebar"
        className="w-[360px] min-w-[300px] max-w-[420px] shrink-0 h-full border-l border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#141310] flex flex-col"
      >
        <div className="flex-1 flex items-center justify-center text-xs text-neutral-500">{t('Loading right sidebar…')}</div>
      </aside>
    )
  }

  return (
    <aside
      data-testid="cat-right-sidebar"
      className="w-[360px] min-w-[300px] max-w-[420px] shrink-0 h-full border-l border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#141310] flex flex-col min-h-0"
    >
      <div className="h-11 shrink-0 px-2.5 flex items-center justify-between border-b border-neutral-200/80 dark:border-neutral-800 bg-white/80 dark:bg-[#161511]">
        {settingsOpen ? (
          <div className="flex items-center gap-1 min-w-0" data-testid="cat-settings-breadcrumb">
            <button
              type="button"
              className="p-1 rounded hover:bg-neutral-100 dark:hover:bg-neutral-800 text-neutral-500"
              onClick={() => {
                if (memorySettingsOpen) {
                  setMemorySettingsOpen(false)
                } else {
                  setTab('home')
                  setSettingsOpen(false)
                }
              }}
              aria-label={t('Back')}
              title={memorySettingsOpen ? t('Back to settings') : t('Back to home')}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="cat-settings-breadcrumb-home"
              className="text-xs text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 truncate max-w-[110px]"
              onClick={() => {
                setTab('home')
                setSettingsOpen(false)
                setMemorySettingsOpen(false)
              }}
              title={cat?.display_name || 'Cat'}
            >
              {cat?.display_name || 'Cat'}
            </button>
            <span className="text-neutral-400 text-xs">/</span>
            {memorySettingsOpen ? (
              <>
                <button
                  type="button"
                  data-testid="cat-settings-breadcrumb-settings"
                  className="text-xs text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
                  onClick={() => setMemorySettingsOpen(false)}
                >
                  {t('Settings')}
                </button>
                <span className="text-neutral-400 text-xs">/</span>
                <span
                  data-testid="cat-settings-breadcrumb-current"
                  className="text-xs font-medium text-neutral-900 dark:text-neutral-100 truncate"
                >
                  {t('Memory maintenance')}
                </span>
              </>
            ) : (
              <span
                data-testid="cat-settings-breadcrumb-current"
                className="text-xs font-medium text-neutral-900 dark:text-neutral-100"
              >
                {t('Settings')}
              </span>
            )}
            <span className="ml-auto text-[10px] text-neutral-400 pl-1">{t('Orca settings')}</span>
          </div>
        ) : (
          <div className="flex items-center gap-0.5" role="tablist" data-testid="cat-sidebar-tabs">
            {(
              [
                ['home', t('Home'), Home],
                ['tools', t('Connectors'), Plug],
                ['chat', t('Chat'), MessageSquare],
                ['files', t('Files'), FileText],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                data-testid={`cat-sidebar-tab-${key}`}
                className={`px-2.5 py-1.5 rounded-md text-xs inline-flex items-center gap-1 ${
                  tab === key
                    ? 'bg-neutral-200/70 text-neutral-900 font-medium dark:bg-white/10 dark:text-white'
                    : 'text-neutral-500 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-white/5'
                }`}
                onClick={() => {
                  setTab(key)
                  setSettingsOpen(false)
                  setMemorySettingsOpen(false)
                }}
              >
                <Icon className="w-3.5 h-3.5" />
                {label}
              </button>
            ))}
          </div>
        )}
        {!settingsOpen && (
          <div className="flex items-center">
            <button
              type="button"
              data-testid="cat-sidebar-close"
              title={t('Close right sidebar (Ctrl+L)')}
              aria-label={t('Close right sidebar')}
              className="p-1.5 rounded-md text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 hover:text-neutral-700 dark:hover:text-neutral-200"
              onClick={onClose}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {error && (
        <div
          data-testid="cat-sidebar-error"
          role="alert"
          className="mx-2.5 mt-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] leading-4 text-red-700 break-words"
        >
          {error}
        </div>
      )}
      
      <div className="flex-1 min-h-0 overflow-y-auto px-2.5 py-2.5">
        {settingsOpen ? (
          <div data-testid="cat-right-sidebar-settings" className="space-y-1">
            {memorySettingsOpen ? (
              <div data-testid="cat-memory-maintenance-view" className="space-y-1">
                <section className={cardClass}>
                  <div className="text-[13px] font-semibold text-neutral-900 dark:text-neutral-100">{t('Memory maintenance')}</div>
                  <div className="mt-0.5 text-[11px] text-neutral-500">{t('Consolidates memory when new chats arrive.')}</div>
                  <div className="mt-3 flex items-center justify-between gap-2 py-1 text-xs text-neutral-700 dark:text-neutral-300">
                    <span>{t('Memory maintenance')}</span>
                    <ToggleSwitch
                      data-testid="cat-memory-maintenance-toggle"
                      aria-label={t('Memory maintenance')}
                      checked={memoryAutomation?.enabled ?? false}
                      disabled={
                        !memoryAutomation ||
                        busy === `automation-toggle-${memoryAutomation.automation_id}`
                      }
                      onChange={e => {
                        if (memoryAutomation) {
                          void handleToggleAutomation(memoryAutomation, e.target.checked)
                        }
                      }}
                    />
                  </div>
                </section>

                <section className={cardClass} data-testid="cat-memory-schedule-section">
                  <div className="text-[13px] font-semibold text-neutral-900 dark:text-neutral-100">{t('Schedule')}</div>
                  <div className="mt-0.5 text-[11px] text-neutral-500">{t('Uses the computer clock.')}</div>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <div>
                      <label
                        className="block text-[11px] font-medium text-neutral-500 mb-1"
                        htmlFor="cat-memory-frequency"
                      >
                        {t('Frequency')}
                      </label>
                      <select
                        id="cat-memory-frequency"
                        data-testid="cat-memory-frequency"
                        className={`${inputClass} min-w-0`}
                        value={memoryFrequency}
                        disabled={
                          !memoryAutomation ||
                          busy === `automation-schedule-${memoryAutomation.automation_id}`
                        }
                        onChange={e =>
                          void handlePersistMemorySchedule(
                            e.target.value as MemoryScheduleFrequency,
                            memoryTime
                          )
                        }
                      >
                        <option value="daily">{t('Daily')}</option>
                        <option value="weekly">{t('Weekly')}</option>
                        <option value="hourly">{t('Hourly')}</option>
                      </select>
                    </div>
                    <div>
                      <label
                        className="block text-[11px] font-medium text-neutral-500 mb-1"
                        htmlFor="cat-memory-time"
                      >
                        {t('Time')}
                      </label>
                      <select
                        id="cat-memory-time"
                        data-testid="cat-memory-time"
                        className={`${inputClass} min-w-0`}
                        value={memoryTime}
                        disabled={
                          memoryFrequency === 'hourly' ||
                          !memoryAutomation ||
                          busy === `automation-schedule-${memoryAutomation.automation_id}`
                        }
                        onChange={e =>
                          void handlePersistMemorySchedule(memoryFrequency, e.target.value)
                        }
                      >
                        {MEMORY_TIME_OPTIONS.map(option => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  {memoryAutomation?.schedule_expr && (
                    <div
                      data-testid="cat-memory-schedule-expr"
                      className="mt-1.5 text-[10px] text-neutral-400"
                    >
                      {t('Current schedule: {expr}', { expr: memoryAutomation.schedule_expr })}
                    </div>
                  )}
                </section>

                <section className={cardClass} data-testid="cat-memory-last-run-section">
                  <div className="text-[13px] font-semibold text-neutral-900 dark:text-neutral-100">{t('Last consolidation')}</div>
                  <div data-testid="cat-memory-last-run" className="mt-1 text-[11px] leading-4 text-neutral-500">
                    {memoryAutomation?.last_run_at ? (
                      <>
                        {t('Last run {time}', { time: formatTime(memoryAutomation.last_run_at) })}
                        {memoryAutomation.last_status ? ` · ${memoryAutomation.last_status}` : ''}
                        {memoryAutomation.last_summary ? (
                          <span className="block mt-0.5 text-neutral-600 dark:text-neutral-300">
                            {shortText(memoryAutomation.last_summary, 160)}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      t('Not run yet. The first run will happen after a new chat.')
                    )}
                  </div>
                  <button
                    type="button"
                    data-testid="cat-memory-run-now"
                    className={`${buttonClass} mt-2`}
                    disabled={
                      !memoryAutomation ||
                      busy === `automation-run-${memoryAutomation.automation_id}`
                    }
                    onClick={() => {
                      if (memoryAutomation) void handleRunAutomation(memoryAutomation)
                    }}
                  >
                    <Play className="w-3 h-3" />
                    {t('Consolidate now')}
                  </button>
                </section>
                <section className={cardClass} data-testid="cat-memory-history-section">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[13px] font-semibold text-neutral-900 dark:text-neutral-100">
                      {t('Recent consolidation history')}
                    </div>
                    <span className="text-[10px] text-neutral-400">{t('Only the latest change can be undone')}</span>
                  </div>
                  {memoryHistoryLoading ? (
                    <div
                      data-testid="cat-memory-history-loading"
                      className="mt-2 text-[11px] text-neutral-500"
                    >
                      {t('Loading memory history…')}
                    </div>
                  ) : null}
                  {memoryHistoryError ? (
                    <div
                      data-testid="cat-memory-history-error"
                      role="alert"
                      className="mt-2 rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-2.5 py-2 text-[11px] leading-4 text-red-600 dark:text-red-300 break-words"
                    >
                      {memoryHistoryError}
                    </div>
                  ) : null}
                  {!memoryHistoryLoading && memoryHistory.length === 0 && !memoryHistoryError ? (
                    <div
                      data-testid="cat-memory-history-empty"
                      className="mt-2 text-[11px] text-neutral-500"
                    >
                      {t('No memory change history yet.')}
                    </div>
                  ) : null}
                  <div data-testid="cat-memory-history-list" className="mt-2 space-y-1.5">
                    {memoryHistory.map((row, index) => {
                      const rowId = String(row.row_id || row.id || '').trim()
                      const canUndo = row.can_undo === true && Boolean(rowId)
                      const undoBusy =
                        typeof busy === 'string' && busy.startsWith('memory-undo-')
                      const op = String(row.op || row.kind || row.action || 'memory')
                      const summary = String(row.summary || op)
                      return (
                        <div
                          key={`${rowId || 'row'}-${row.version ?? index}-${row.at ?? index}`}
                          data-testid="cat-memory-history-row"
                          data-row-id={rowId}
                          className="flex items-start gap-2 rounded-lg border border-neutral-100 dark:border-neutral-800 px-2 py-1.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 text-[10px] text-neutral-400">
                              <span data-testid="cat-memory-history-time">
                                {formatTime(row.at)}
                              </span>
                              <span>·</span>
                              <span data-testid="cat-memory-history-op">{op}</span>
                              {canUndo ? (
                                <span className="text-amber-600 dark:text-amber-400">{t('Undoable')}</span>
                              ) : null}
                            </div>
                            <div
                              data-testid="cat-memory-history-summary"
                              className="mt-0.5 text-[11px] leading-4 text-neutral-700 dark:text-neutral-300 break-words"
                            >
                              {shortText(summary, 100)}
                            </div>
                            <div
                              data-testid="cat-memory-history-row-id"
                              className="mt-0.5 truncate font-mono text-[10px] text-neutral-400"
                              title={rowId}
                            >
                              {rowId}
                            </div>
                          </div>
                          <button
                            type="button"
                            data-testid="cat-memory-history-undo"
                            data-row-id={rowId}
                            className={`${buttonClass} px-2 py-1 text-[11px]`}
                            disabled={!canUndo || undoBusy}
                            title={canUndo ? t('Undo {id}', { id: rowId }) : t('This record cannot be undone right now')}
                            onClick={() => void handleUndoMemoryHistory(row)}
                          >
                            {busy === `memory-undo-${rowId}` ? t('Undoing…') : t('Undo')}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </section>
              </div>
            ) : (
              <>
            <section className={cardClass} data-testid="cat-settings-header">
              <div className="flex items-center gap-3">
                <div
                  className="w-11 h-11 rounded-xl overflow-hidden shrink-0 flex items-center justify-center text-lg border border-neutral-200 dark:border-neutral-700"
                  style={
                    presetSpec
                      ? { backgroundColor: presetSpec.bgColor, color: presetSpec.accentColor }
                      : { backgroundColor: '#f1f5f9' }
                  }
                >
                  {avatarUrl ? (
                    <img src={avatarUrl} alt={t('Cat avatar')} className="w-full h-full object-cover" />
                  ) : presetSpec ? (
                    <span>{presetSpec.symbol}</span>
                  ) : (
                    <span className="text-sm font-semibold text-neutral-600">
                      {(displayNameDraft || cat?.display_name || 'C').slice(0, 1)}
                    </span>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 truncate">
                    {displayNameDraft || cat?.display_name || t('Unnamed Cat')}
                  </div>
                  <div className="text-[11px] text-neutral-500 truncate">{catId}</div>
                </div>
                <button
                  type="button"
                  data-testid="cat-settings-share"
                  className={buttonClass}
                  onClick={handleShareCat}
                >
                  <Share2 className="w-3 h-3" />
                  {t('Share')}
                </button>
              </div>
            </section>
            {/* 基础设置 */}
            <section className={cardClass} data-testid="cat-settings-general">
              {sectionTitle(t('General'), t('Edit the Cat display name and avatar'))}
              <div className="flex items-center gap-3 mb-3">
                <div
                  data-testid="cat-settings-avatar"
                  className="w-11 h-11 rounded-xl overflow-hidden shrink-0 flex items-center justify-center text-lg border border-neutral-200 dark:border-neutral-700"
                  style={
                    presetSpec
                      ? { backgroundColor: presetSpec.bgColor, color: presetSpec.accentColor }
                      : { backgroundColor: '#f1f5f9' }
                  }
                >
                  {avatarUrl ? (
                    <img src={avatarUrl} alt={t('Cat avatar')} className="w-full h-full object-cover" />
                  ) : presetSpec ? (
                    <span>{presetSpec.symbol}</span>
                  ) : (
                    <span className="text-sm font-semibold text-neutral-600">
                      {(displayNameDraft || cat?.display_name || 'C').slice(0, 1)}
                    </span>
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200 truncate">
                    {displayNameDraft || cat?.display_name || t('Unnamed Cat')}
                  </div>
                  <div className="text-[11px] text-neutral-500 truncate">{catId}</div>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  data-testid="cat-settings-avatar-file"
                  onChange={e => void handleAvatarUpload(e)}
                />
                <button
                  type="button"
                  data-testid="cat-settings-avatar-upload"
                  className={buttonClass}
                  disabled={busy === 'avatar'}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="w-3 h-3" />
                  {t('Upload')}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5 mb-3" data-testid="cat-settings-preset-avatars">
                {PRESET_AVATARS.map(preset => (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`cat-settings-preset-${preset.id}`}
                    title={preset.label.zh}
                    className={`w-7 h-7 rounded-lg border text-sm flex items-center justify-center ${
                      presetId === preset.id
                        ? 'ring-2 ring-neutral-900 dark:ring-neutral-100 border-transparent'
                        : 'border-neutral-200 dark:border-neutral-700'
                    }`}
                    style={{ backgroundColor: preset.bgColor, color: preset.accentColor }}
                    disabled={busy === 'avatar'}
                    onClick={() => void handleSelectPresetAvatar(preset.id)}
                  >
                    {preset.symbol}
                  </button>
                ))}
              </div>
              <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-settings-display-name">
                {t('Display name')}
              </label>
              <input
                id="cat-settings-display-name"
                data-testid="cat-settings-display-name"
                className={inputClass}
                value={displayNameDraft}
                onChange={e => setDisplayNameDraft(e.target.value)}
                placeholder={t('Cat display name')}
              />
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  data-testid="cat-settings-save-general"
                  className={generalDirty ? primaryButtonClass : buttonClass}
                  disabled={!generalDirty || busy === 'general'}
                  onClick={() => void handleSaveGeneral()}
                >
                  <Check className="w-3 h-3" />
                  {t('Save')}
                </button>
              </div>
            </section>

            {/* 模型选择 */}
            <section className={cardClass} data-testid="cat-settings-model">
              {sectionTitle(t('Agent'), t('Default model, permission, computer, and enabled state'))}
              <div className="space-y-1 mb-2">
                <div className="flex items-center justify-between gap-2 py-1 text-xs text-neutral-700 dark:text-neutral-300">
                  <span>{t('Computer')}</span>
                  <span data-testid="cat-settings-computer" className="text-neutral-500">{t('Local Windows')}</span>
                </div>
                <div className="flex items-center justify-between gap-2 py-1 text-xs text-neutral-700 dark:text-neutral-300">
                  <span>{t('Enabled (active)')}</span>
                  <ToggleSwitch
                    data-testid="cat-settings-enabled-toggle"
                    aria-label={t('Enabled')}
                    checked={cat?.state === 'active'}
                    disabled={busy === 'pause' || !cat || cat.state === 'retired'}
                    onChange={() => void handleTogglePause()}
                  />
                </div>
              </div>
              <div className="space-y-2">
                <div>
                  <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-settings-provider">
                    Provider
                  </label>
                  <select
                    id="cat-settings-provider"
                    data-testid="cat-settings-provider"
                    className={inputClass}
                    value={modelDraft.provider}
                    onChange={e => {
                      const provider = e.target.value
                      const candidates = (modelsCatalog?.models ?? []).filter(
                        m => m.available !== false && m.provider === provider
                      )
                      const first = candidates[0]
                      setModelDraft({
                        provider,
                        provider_account_id: first?.provider_account_id ?? null,
                        model: first?.model ?? '',
                        effort:
                          (first?.supported_efforts?.[0] as CatsEffort | undefined) ??
                          (modelsCatalog?.efforts?.[0] as CatsEffort | undefined) ??
                          'medium',
                      })
                    }}
                  >
                    {providerNames.length === 0 && <option value="">{t('(Not set)')}</option>}
                    {providerNames.map(name => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-settings-model-select">
                    {t('Model')}
                  </label>
                  <select
                    id="cat-settings-model-select"
                    data-testid="cat-settings-model-select"
                    className={inputClass}
                    value={modelDraft.model}
                    onChange={e => {
                      const model = e.target.value
                      const info = providerModels.find(m => m.model === model)
                      setModelDraft(prev => ({
                        ...prev,
                        model,
                        provider_account_id: info?.provider_account_id ?? prev.provider_account_id,
                        effort:
                          info?.supported_efforts && info.supported_efforts.length > 0
                            ? (info.supported_efforts.includes(prev.effort)
                                ? prev.effort
                                : info.supported_efforts[0])
                            : prev.effort,
                      }))
                    }}
                  >
                    {providerModels.length === 0 && <option value={modelDraft.model}>{modelDraft.model || t('(Not set)')}</option>}
                    {providerModels.map(info => (
                      <option key={`${info.provider}:${info.provider_account_id ?? ''}:${info.model}`} value={info.model}>
                        {info.display_name || info.model}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-settings-effort">
                    {t('Reasoning effort')}
                  </label>
                  <select
                    id="cat-settings-effort"
                    data-testid="cat-settings-effort"
                    className={inputClass}
                    value={modelDraft.effort}
                    onChange={e =>
                      setModelDraft(prev => ({ ...prev, effort: e.target.value as CatsEffort }))
                    }
                  >
                    {effortOptions.map(effort => (
                      <option key={effort} value={effort}>
                        {effortLabel(effort, t)} · {effort}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="mt-2">
                <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-settings-permission-mode">
                  {t('Permission')}
                </label>
                <div className="flex gap-2">
                  <select
                    id="cat-settings-permission-mode"
                    data-testid="cat-settings-permission-mode"
                    className={`${inputClass} min-w-0`}
                    value={permissionDraft}
                    onChange={e => setPermissionDraft(e.target.value as CatsPermissionMode)}
                  >
                    {(['read_only', 'controlled', 'workspace_write'] as CatsPermissionMode[]).map(mode => (
                      <option key={mode} value={mode}>
                        {permissionModeLabel(mode, t)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="cat-settings-save-permission"
                    className={`${permissionDirty ? primaryButtonClass : buttonClass} shrink-0 whitespace-nowrap`}
                    disabled={!permissionDirty || busy === 'permission'}
                    onClick={() => void handlePermissionSave()}
                  >
                    {t('Save permission')}
                  </button>
                </div>
              </div>
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  data-testid="cat-settings-save-model"
                  className={modelDirty ? primaryButtonClass : buttonClass}
                  disabled={!modelDirty || busy === 'model'}
                  onClick={() => void handleSaveModel()}
                >
                  <Check className="w-3 h-3" />
                  {t('Save model')}
                </button>
              </div>
            </section>

            {/* 行为偏好：计划 / 事项 / 通知 */}
            <section className={cardClass} data-testid="cat-settings-behavior">
              {sectionTitle(t('Schedule & items'), t('Memory maintenance schedule, inactivity threshold, and notification preferences'))}
              <div className="text-[11px] font-medium text-neutral-400 mb-1">{t('Schedule')}</div>
              <div className="flex items-center justify-between gap-2 py-1 text-xs text-neutral-700 dark:text-neutral-300">
                <span>
                  {t('Memory maintenance (daily)')}
                  {memoryAutomation?.last_run_at && (
                    <span className="block text-[10px] text-neutral-400">
                      {t('Last run {time}', { time: formatTime(memoryAutomation.last_run_at) })}
                    </span>
                  )}
                </span>
                <ToggleSwitch
                  data-testid="cat-settings-memory-maintenance"
                  aria-label={t('Memory maintenance (daily)')}
                  checked={memoryAutomation?.enabled ?? false}
                  disabled={
                    !memoryAutomation ||
                    busy === `automation-toggle-${memoryAutomation.automation_id}`
                  }
                  onChange={e => {
                    if (memoryAutomation) void handleToggleAutomation(memoryAutomation, e.target.checked)
                  }}
                />
              </div>
              <div className="text-[11px] font-medium text-neutral-400 mt-2 mb-1">{t('Items')}</div>
              <div className="flex items-center justify-between gap-2 py-1">
                <span className="text-xs text-neutral-700 dark:text-neutral-300">{t('Inactivity threshold')}</span>
                <select
                  data-testid="cat-settings-stale-days"
                  className="rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#11100d] px-2 py-1 text-xs"
                  value={prefs.stale_after_days}
                  onChange={e =>
                    void savePreferences({ stale_after_days: Number(e.target.value) as CatStaleAfterDays })
                  }
                >
                  {[3, 5, 7, 14].map(days => (
                    <option key={days} value={days}>
                      {t('{days} days', { days })}
                    </option>
                  ))}
                </select>
              </div>
              <div className="mt-2 text-[11px] font-medium text-neutral-400 mb-1">{t('Notifications')}</div>
              <div className="border-t border-neutral-100 dark:border-neutral-800 pt-1">
                {(
                  [
                    ['muted', t('Mute all notifications')],
                    ['needs_permission', t('Notify when confirmation is needed')],
                    ['task_completed', t('Notify when a task completes')],
                    ['task_failed', t('Notify when a task fails')],
                  ] as const
                ).map(([key, label]) => (
                  <div
                    key={key}
                    className="flex items-center justify-between gap-2 py-1 text-xs text-neutral-700 dark:text-neutral-300"
                  >
                    <span>{label}</span>
                    <ToggleSwitch
                      data-testid={`cat-settings-notify-${key}`}
                      aria-label={label}
                      checked={prefs.notifications[key]}
                      onChange={e =>
                        void savePreferences({
                          notifications: { [key]: e.target.checked } as Partial<CatNotificationPrefs>,
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </section>

            {/* 访问权限 */}
            <section className={cardClass} data-testid="cat-settings-access">
              {sectionTitle(t('Access'), t('Tools, who can ask, skills, and connectors'))}
              <div className="flex items-center justify-between gap-2 py-1 border-b border-neutral-100 dark:border-neutral-800">
                <div>
                  <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{t('Tools')}</div>
                  <div className="text-[11px] text-neutral-500">{t('MCP tool switches and tool policy')}</div>
                </div>
                <button
                  type="button"
                  data-testid="cat-settings-open-tools"
                  className={buttonClass}
                  onClick={() => {
                    setTab('tools')
                    setSettingsOpen(false)
                  }}
                >
                  {t('Tools')}
                  <ChevronRight className="w-3 h-3" />
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 py-1 border-b border-neutral-100 dark:border-neutral-800">
                <div>
                  <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{t('Who can ask')}</div>
                  <div className="text-[11px] text-neutral-500">{t('Control who may send requests to this Cat')}</div>
                </div>
                <select
                  data-testid="cat-settings-who-can-ask"
                  className="rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#11100d] px-2 py-1 text-xs"
                  value={prefs.who_can_ask}
                  onChange={e => void savePreferences({ who_can_ask: e.target.value as CatWhoCanAsk })}
                >
                  <option value="owner_only">{t('Owner only')}</option>
                  <option value="group_members">{t('All group members')}</option>
                </select>
              </div>
              <div className="flex items-center justify-between gap-2 py-1 border-b border-neutral-100 dark:border-neutral-800">
                <div>
                  <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{t('Skills')}</div>
                  <div className="text-[11px] text-neutral-500">{t('Manage allowed skills on the Tools tab')}</div>
                </div>
                <button
                  type="button"
                  data-testid="cat-settings-open-skills"
                  className={buttonClass}
                  onClick={() => {
                    setTab('tools')
                    setSettingsOpen(false)
                  }}
                >
                  {t('Manage')}
                  <ChevronRight className="w-3 h-3" />
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 py-1">
                <div>
                  <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{t('Connectors')}</div>
                  <div className="text-[11px] text-neutral-500">
                    {t('Feishu / QQ Mail · {count} configured', { count: connectors.length })}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="cat-settings-open-connectors"
                  className={buttonClass}
                  onClick={() => {
                    setTab('tools')
                    setSettingsOpen(false)
                  }}
                >
                  {t('Manage connectors')}
                  <ChevronRight className="w-3 h-3" />
                </button>
              </div>
            </section>

            {/* 分享 */}
            <section className={cardClass} data-testid="cat-settings-share-section">
              <button
                type="button"
                data-testid="cat-settings-share-row"
                className="w-full flex items-center justify-between gap-2 text-left"
                onClick={handleShareCat}
              >
                <div>
                  <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{t('Share Cat…')}</div>
                  <div className="text-[11px] text-neutral-500">{t('Copy exported JSON / summary to clipboard')}</div>
                </div>
                <ChevronRight className="w-3.5 h-3.5 text-neutral-400" />
              </button>
            </section>

            {/* 项目 */}
            <section className={cardClass} data-testid="cat-settings-workspace">
              {sectionTitle(t('Project'), t('Bind a project workspace (None (standalone) or bound workspace)'))}
              <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-settings-project-select">
                {t('Project')}
              </label>
              <select
                id="cat-settings-project-select"
                data-testid="cat-settings-project-select"
                className={`${inputClass} mb-3`}
                value={selectedBindingId}
                onChange={e => {
                  const value = e.target.value
                  setSelectedBindingId(value)
                  const found = bindings.find(item => item.binding_id === value)
                  announce(
                    found
                      ? t('Project selected: {path}', { path: found.repo_path })
                      : t('Selected: None (standalone)')
                  )
                }}
              >
                <option value="">{t('None (standalone)')}</option>
                {bindings.map(binding => (
                  <option key={binding.binding_id} value={binding.binding_id}>
                    {binding.repo_path}
                  </option>
                ))}
              </select>
              <div className="text-[11px] text-neutral-500 mb-2">{t('Bound workspaces')}</div>
              {bindings.length === 0 ? (
                <div data-testid="cat-settings-workspaces-empty" className="text-xs text-neutral-500 mb-2">
                  {t('No bound workspaces yet')}
                </div>
              ) : (
                <ul className="space-y-1.5 mb-2">
                  {bindings.map(binding => (
                    <li
                      key={binding.binding_id}
                      data-testid={`cat-settings-workspace-${binding.binding_id}`}
                      className="flex items-center gap-2 rounded-lg border border-neutral-200/80 dark:border-neutral-800 px-2 py-1.5"
                    >
                      <FolderGit2 className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs text-neutral-800 dark:text-neutral-200 truncate" title={binding.repo_path}>
                          {binding.repo_path}
                        </div>
                        {binding.base_ref && (
                          <div className="text-[10px] text-neutral-500">base: {binding.base_ref}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        data-testid={`cat-settings-workspace-delete-${binding.binding_id}`}
                        className="p-1 rounded text-neutral-400 hover:text-red-600"
                        title={t('Remove workspace binding')}
                        disabled={busy === `workspace-delete-${binding.binding_id}`}
                        onClick={() => void handleDeleteWorkspace(binding.binding_id)}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <input
                data-testid="cat-settings-workspace-path"
                className={`${inputClass} mb-1.5`}
                value={newRepoPath}
                onChange={e => setNewRepoPath(e.target.value)}
                placeholder={t('Workspace path, e.g. D:\\repo')}
              />
              <div className="flex gap-2">
                <input
                  data-testid="cat-settings-workspace-ref"
                  className={inputClass}
                  value={newBaseRef}
                  onChange={e => setNewBaseRef(e.target.value)}
                  placeholder={t('Base ref (optional)')}
                />
                <button
                  type="button"
                  data-testid="cat-settings-add-workspace"
                  className={buttonClass}
                  disabled={busy === 'workspace-add'}
                  onClick={() => void handleAddWorkspace()}
                >
                  <Plus className="w-3 h-3" />
                  {t('Add')}
                </button>
              </div>
            </section>

            {/* 高级选项 */}
            <section className={cardClass} data-testid="cat-settings-advanced">
              {sectionTitle(t('Advanced'), t('Diagnostics and preference reset'))}
              <div className="flex items-center justify-between gap-2 py-1 text-xs text-neutral-700 dark:text-neutral-300">
                <span>{t('Show debug info in panel')}</span>
                <ToggleSwitch
                  data-testid="cat-settings-debug-toggle"
                  aria-label={t('Show debug info in panel')}
                  checked={debugInfo}
                  onChange={e => {
                    const checked = e.target.checked
                    setDebugInfo(checked)
                    try {
                      localStorage.setItem('cats_sidebar_debug', checked ? '1' : '0')
                    } catch {
                      // ignore
                    }
                  }}
                />
              </div>
              {debugInfo && (
                <div
                  data-testid="cat-settings-debug-info"
                  className="mt-1 rounded-lg bg-neutral-100 dark:bg-neutral-800 p-2 font-mono text-[10px] text-neutral-600 dark:text-neutral-400 break-all"
                >
                  cat_id={catId} · config_version={cat?.config_version ?? '—'} · generation={generation}
                </div>
              )}
              <div className="mt-2 flex justify-between gap-2">
                <button
                  type="button"
                  data-testid="cat-settings-reset-prefs"
                  className={buttonClass}
                  onClick={() => void handleResetPreferences()}
                >
                  {t('Reset behavior preferences to defaults')}
                </button>
                <button
                  type="button"
                  data-testid="cat-settings-refresh"
                  className={buttonClass}
                  disabled={refreshing}
                  onClick={() => void load(true)}
                >
                  <RefreshCw className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
                  {t('Refresh')}
                </button>
              </div>
            </section>

            {/* 版本与更新 */}
            <section className={cardClass} data-testid="cat-settings-updates">
              {sectionTitle(t('Version & updates'), t('Current app and Cat config version'))}
              <div className="flex items-center justify-between text-xs py-1">
                <span className="text-neutral-500">{t('Current version')}</span>
                <span className="font-mono text-neutral-800 dark:text-neutral-200">v{APP_VERSION}</span>
              </div>
              <div className="flex items-center justify-between text-xs py-1">
                <span className="text-neutral-500">{t('Cat config version')}</span>
                <span className="font-mono text-neutral-800 dark:text-neutral-200">
                  {cat?.config_version ?? '—'}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs py-1">
                <span className="text-neutral-500">{t('Last updated')}</span>
                <span className="text-neutral-700 dark:text-neutral-300">{formatTime(cat?.updated_at)}</span>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  data-testid="cat-settings-check-updates"
                  className={buttonClass}
                  onClick={() => setUpdateStatus(t('Already up to date'))}
                >
                  {t('Check for updates')}
                </button>
                {updateStatus && (
                  <span data-testid="cat-settings-update-status" className="text-[11px] text-neutral-500">
                    {updateStatus}
                  </span>
                )}
              </div>
            </section>

            {/* 灵魂与记忆 */}
            <section className={cardClass} data-testid="cat-settings-soul-memory">
              {sectionTitle(t('Soul & memory'), t('SOUL.md, MEMORY.md, and memory files'))}
              <div className="flex items-center justify-between gap-2 py-1.5 border-b border-neutral-100 dark:border-neutral-800">
                <div>
                  <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{t('Soul')}</div>
                  <div className="text-[11px] text-neutral-500">
                    {t('View and edit SOUL.md online')}{meta?.soul_pending ? t(' (Pending initialization)') : ''}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="cat-settings-open-soul"
                  className={buttonClass}
                  onClick={() => {
                    setTab('files')
                    setSettingsOpen(false)
                  }}
                >
                  {t('Open files')}
                  <ChevronRight className="w-3 h-3" />
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 py-1.5">
                <div>
                  <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{t('Memory')}</div>
                  <div className="text-[11px] text-neutral-500" data-testid="cat-settings-memory-count">
                    {t('{count} memory files', { count: memoryFileCount ?? 0 })}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="cat-settings-open-memory"
                  className={buttonClass}
                  onClick={() => {
                    setTab('files')
                    setSettingsOpen(false)
                  }}
                >
                  {t('Open files')}
                  <ChevronRight className="w-3 h-3" />
                </button>
              </div>
            </section>

            {/* 删除 Cat */}
            <section className={cardClass} data-testid="cat-settings-danger">
              <button
                type="button"
                data-testid="cat-settings-delete-cat"
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                disabled={!cat || busy === 'delete'}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className="w-3 h-3" />
                {t('Delete Cat…')}
              </button>
              {confirmDelete && (
                <div
                  data-testid="cat-settings-delete-confirm"
                  className="mt-2 rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-700"
                >
                  <div className="font-medium mb-1">{t('Delete {name}?', { name: cat?.display_name || 'Cat' })}</div>
                  <div className="text-[11px] text-red-600 mb-2">{t('This cannot be undone. It removes this Cat and its bound configuration.')}</div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      data-testid="cat-settings-delete-cancel"
                      className={buttonClass}
                      disabled={busy === 'delete'}
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t('Cancel')}
                    </button>
                    <button
                      type="button"
                      data-testid="cat-settings-confirm-delete"
                      className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs text-white hover:bg-red-700 disabled:opacity-50"
                      disabled={busy === 'delete'}
                      onClick={() => void handleConfirmDelete()}
                    >
                      {t('Confirm delete')}
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* O3-K: 原连接器 Tab 的工作区权限 + 工具/MCP 调试卡收纳到设置底部可折叠区（零功能丢失） */}
            <section className={cardClass} data-testid="cat-settings-advanced-tools">
              <button
                type="button"
                data-testid="cat-settings-advanced-tools-toggle"
                className="w-full flex items-center justify-between gap-2 text-left"
                aria-expanded={showAdvancedTools}
                onClick={() => setShowAdvancedTools(open => !open)}
              >
                <div>
                  <div className="text-[13px] font-semibold text-neutral-900 dark:text-neutral-100">
                    {t('Advanced tools & MCP')}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-4 text-neutral-500 dark:text-neutral-400">
                    {t('Workspace permissions, host tool catalog, effective intersection, and MCP servers (collapsed by default)')}
                  </div>
                </div>
                <ChevronDown
                  className={`w-3.5 h-3.5 text-neutral-400 transition-transform ${
                    showAdvancedTools ? 'rotate-180' : ''
                  }`}
                />
              </button>
              {showAdvancedTools && (
                <div data-testid="cat-settings-advanced-tools-body" className="mt-3 space-y-3">
                  <div
                    data-testid="cat-sidebar-workspace-permissions"
                    className="rounded-lg border border-neutral-200/80 dark:border-neutral-800 p-2.5"
                  >
                    {sectionTitle(t('Workspace permission'), t('Workspace bindings and default permission boundary'))}
                    <div className="flex gap-2 mb-2">
                      <select
                        data-testid="cat-sidebar-tools-permission"
                        className={`${inputClass} min-w-0`}
                        value={permissionDraft}
                        onChange={e => setPermissionDraft(e.target.value as CatsPermissionMode)}
                      >
                        {(['read_only', 'controlled', 'workspace_write'] as CatsPermissionMode[]).map(mode => (
                          <option key={mode} value={mode}>
                            {permissionModeLabel(mode, t)} · {mode}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        data-testid="cat-sidebar-tools-save-permission"
                        className={`${permissionDirty ? primaryButtonClass : buttonClass} shrink-0 whitespace-nowrap`}
                        disabled={!permissionDirty || busy === 'permission'}
                        onClick={() => void handlePermissionSave()}
                      >
                        {t('Save')}
                      </button>
                    </div>
                    {bindings.length === 0 ? (
                      <div className="text-xs text-neutral-500">{t('No workspace bound yet')}</div>
                    ) : (
                      <div className="space-y-1">
                        {bindings.map(binding => (
                          <div
                            key={binding.binding_id}
                            className="text-xs text-neutral-700 dark:text-neutral-300 truncate"
                            title={binding.repo_path}
                          >
                            {binding.repo_path}
                            {binding.base_ref ? ` @ ${binding.base_ref}` : ''}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div data-testid="cat-sidebar-tools-mcp" className="rounded-lg border border-neutral-200/80 dark:border-neutral-800 p-2.5">
                    <CatToolPolicyPanel catId={catId} />
                  </div>
                </div>
              )}
            </section>
              </>
            )}
          </div>
        ) : tab === 'home' ? (
          <div data-testid="cat-sidebar-home" className="space-y-5 pb-4">
            <section data-testid="cat-sidebar-identity" className="relative px-1 pt-2">
              <div ref={menuRef} className="absolute top-2 right-0 flex items-center gap-0.5">
                <button
                  type="button"
                  data-testid="cat-sidebar-home-settings"
                  className="p-1.5 rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-white/5 dark:hover:text-neutral-200"
                  title={t('Settings')}
                  aria-label={t('Settings')}
                  onClick={() => {
                    setMenuOpen(false)
                    setSettingsOpen(true)
                    setMemorySettingsOpen(false)
                  }}
                >
                  <Settings className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="cat-sidebar-more"
                  className="p-1.5 rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-white/5 dark:hover:text-neutral-200"
                  title={t('More actions')}
                  aria-label={t('More actions')}
                  onClick={() => setMenuOpen(open => !open)}
                >
                  <MoreHorizontal className="w-4 h-4" />
                </button>
                {menuOpen && (
                  <div
                    data-testid="cat-sidebar-more-menu"
                    className="absolute right-0 top-8 z-20 w-44 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#171613] shadow-lg p-1"
                  >
                    <button
                      type="button"
                      data-testid={cat?.state === 'paused' ? 'cat-sidebar-resume' : 'cat-sidebar-pause'}
                      className="w-full text-left px-2 py-1.5 text-xs rounded hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      disabled={busy === 'pause' || !cat || cat.state === 'retired'}
                      onClick={() => void handleTogglePause()}
                    >
                      {cat?.state === 'paused' ? t('Resume Cat') : t('Pause Cat')}
                    </button>
                    <button
                      type="button"
                      data-testid="cat-sidebar-share"
                      className="w-full text-left px-2 py-1.5 text-xs rounded hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      onClick={() => {
                        setMenuOpen(false)
                        handleShareCat()
                      }}
                    >
                      {t('Share Cat...')}
                    </button>
                    <button
                      type="button"
                      data-testid="cat-sidebar-copy-path"
                      className="w-full text-left px-2 py-1.5 text-xs rounded hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      onClick={() => {
                        setMenuOpen(false)
                        handleCopyPath()
                      }}
                    >
                      {t('Copy path')}
                    </button>
                    <button
                      type="button"
                      data-testid="cat-sidebar-delete"
                      className="w-full text-left px-2 py-1.5 text-xs rounded text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                      disabled={!cat}
                      onClick={() => {
                        setMenuOpen(false)
                        setConfirmDelete(true)
                      }}
                    >
                      {t('Delete Cat')}
                    </button>
                  </div>
                )}
              </div>
              <div className="flex items-start gap-3">
                <div
                  className="relative w-11 h-11 rounded-xl overflow-hidden shrink-0 flex items-center justify-center text-lg bg-neutral-100 dark:bg-neutral-800"
                  style={
                    presetSpec
                      ? { backgroundColor: presetSpec.bgColor, color: presetSpec.accentColor }
                      : { backgroundColor: '#f1f5f9' }
                  }
                >
                  {avatarUrl ? (
                    <img src={avatarUrl} alt={t('Cat avatar')} className="w-full h-full object-cover" />
                  ) : presetSpec ? (
                    <span>{presetSpec.symbol}</span>
                  ) : (
                    <span className="text-sm font-semibold text-neutral-600">
                      {(cat?.display_name || 'C').slice(0, 1)}
                    </span>
                  )}
                  <span
                    data-testid="cat-sidebar-state"
                    data-state={cat?.state ?? 'unknown'}
                    role="status"
                    aria-label={stateLabel}
                    title={stateLabel}
                    className={`absolute bottom-0.5 right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-neutral-50 dark:ring-[#141310] ${
                      cat?.state === 'active'
                        ? 'bg-emerald-500'
                        : cat?.state === 'paused'
                          ? 'bg-amber-400'
                          : 'bg-neutral-400'
                    }`}
                  >
                    <span className="sr-only">{stateLabel}</span>
                  </span>
                </div>
                <div className="min-w-0 flex-1 pr-14 pt-0.5">
                  <div
                    data-testid="cat-sidebar-name"
                    className="text-[14px] font-semibold text-neutral-900 dark:text-neutral-100 truncate"
                  >
                    {cat?.display_name || 'Cat'}
                  </div>
                  <div
                    data-testid="cat-sidebar-recent-line"
                    data-live-action={liveActionText ? 'true' : 'false'}
                    title={headerPreviewLine}
                    className={`mt-1 text-[11.5px] truncate ${
                      liveActionText
                        ? 'text-neutral-600 dark:text-neutral-300'
                        : 'text-neutral-500 dark:text-neutral-400'
                    }`}
                  >
                    {headerPreviewLine}
                  </div>
                </div>
              </div>

              {confirmDelete && (
                <div
                  data-testid="cat-sidebar-delete-confirm"
                  className="mt-3 rounded-lg bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:bg-red-950/30 dark:text-red-300"
                >
                  <div className="font-medium mb-1">{t('Delete {name}?', { name: cat?.display_name || 'Cat' })}</div>
                  <div className="text-[11px] text-red-600 dark:text-red-300 mb-2">
                    {t('It will be disabled and removed from the sidebar (audit records remain in the backend).')}
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      data-testid="cat-sidebar-delete-cancel"
                      className={buttonClass}
                      disabled={busy === 'delete'}
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t('Cancel')}
                    </button>
                    <button
                      type="button"
                      data-testid="cat-sidebar-confirm-delete"
                      className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs text-white hover:bg-red-700 disabled:opacity-50"
                      disabled={busy === 'delete'}
                      onClick={() => void handleConfirmDelete()}
                    >
                      <Trash2 className="w-3 h-3" />
                      {t('Confirm delete')}
                    </button>
                  </div>
                </div>
              )}
            </section>

            <section data-testid="cat-home-items-section" className="px-1">
              <CatItemsPanel
                catId={catId}
                variant="orca"
                catName={cat?.display_name || 'Cat'}
                emptyText={t('When {name} takes on tasks for you, you will see what it is doing and what it needs from you here', { name: cat?.display_name || 'Cat' })}
              />
            </section>

            <section data-testid="cat-sidebar-automations" className="px-1">
              <div className="text-[11px] font-medium text-neutral-400 dark:text-neutral-500 mb-1.5">{t('Automations')}</div>
              {sortedAutomations.length === 0 ? (
                <div data-testid="cat-home-automations-empty" className="text-[11.5px] text-neutral-400 py-1">
                  {t('No automations available')}
                </div>
              ) : (
                sortedAutomations.map(automation => {
                  const isMemory =
                    automation.builtin || automation.key === MEMORY_AUTOMATION_KEY
                  const runBusy = busy === `automation-run-${automation.automation_id}`
                  const toggleBusy = busy === `automation-toggle-${automation.automation_id}`
                  const deleteBusy = busy === `automation-delete-${automation.automation_id}`
                  const menuOpenForJob = automationMenuJobId === automation.automation_id
                  return (
                    <div
                      key={automation.automation_id}
                      data-testid={
                        isMemory
                          ? 'cat-home-automation-memory'
                          : `cat-home-automation-${automation.automation_id}`
                      }
                      data-enabled={automation.enabled ? 'true' : 'false'}
                      data-last-status={automationStatus(automation)}
                      data-sort-rank={automationSortRank(automation)}
                      className="relative py-1.5"
                    >
                      <div className="flex items-center gap-2">
                        {isMemory ? (
                          <Moon className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                        ) : (
                          <Clock className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                        )}
                        <span className="min-w-0 flex-1 text-[12.5px] text-neutral-800 dark:text-neutral-200 truncate">
                          {isMemory ? t('Consolidate memory') : automation.name}
                        </span>
                        <button
                          type="button"
                          data-testid={
                            isMemory
                              ? 'cat-home-automation-memory-menu'
                              : `cat-home-automation-menu-${automation.automation_id}`
                          }
                          className="p-1 rounded-md text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:text-neutral-400 dark:hover:bg-white/5 dark:hover:text-neutral-200"
                          title={t('More actions')}
                          aria-label={t('Automation more actions')}
                          onClick={() => {
                            setConfirmDeleteAutomationId(null)
                            setAutomationMenuJobId(prev =>
                              prev === automation.automation_id ? null : automation.automation_id
                            )
                          }}
                        >
                          <MoreHorizontal className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {isMemory && (
                        <button
                          type="button"
                          data-testid="cat-automation-guide"
                          onClick={handleAutomationGuide}
                          className="block w-full text-left text-[11px] leading-4 text-neutral-400 hover:text-neutral-600 dark:text-neutral-500 dark:hover:text-neutral-300 mt-0.5 pl-[22px] pr-1"
                          title={t('Set up automation in chat')}
                        >
                          {t('Ask {name} in chat to run tasks on a schedule or when an event happens', { name: cat?.display_name || 'Cat' })}
                        </button>
                      )}
                      {!isMemory && automation.trigger_supported === false && (
                        <div
                          data-testid={`cat-home-automation-unsupported-${automation.automation_id}`}
                          className="mt-0.5 pl-[22px] pr-1 text-[11px] leading-4 text-amber-600 dark:text-amber-400"
                        >
                          {t('Event triggers are not supported yet; this automation will not run automatically')}
                        </div>
                      )}
                      {menuOpenForJob && (
                        <div
                          data-testid={`cat-home-automation-menu-panel-${automation.automation_id}`}
                          className="absolute right-0 top-7 z-20 min-w-[136px] rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#171613] shadow-lg p-1 flex flex-col"
                        >
                          {isMemory ? (
                            <>
                              <button
                                type="button"
                                data-testid="cat-home-automation-memory-pause-resume"
                                className="w-full text-left whitespace-nowrap px-2 py-1.5 text-[11px] rounded text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
                                disabled={toggleBusy}
                                onClick={() => {
                                  setAutomationMenuJobId(null)
                                  void handleToggleAutomation(automation, !automation.enabled)
                                }}
                              >
                                {automation.enabled ? t('Pause') : t('Resume')}
                              </button>
                              <button
                                type="button"
                                data-testid="cat-home-automation-memory-settings"
                                className="w-full text-left whitespace-nowrap px-2 py-1.5 text-[11px] rounded text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                                onClick={() => {
                                  setAutomationMenuJobId(null)
                                  setTab('home')
                                  setSettingsOpen(true)
                                  setMemorySettingsOpen(true)
                                }}
                              >
                                {t('Memory consolidation settings')}
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                data-testid={`cat-home-automation-run-${automation.automation_id}`}
                                className="w-full text-left whitespace-nowrap px-2 py-1.5 text-[11px] rounded text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
                                disabled={runBusy}
                                onClick={() => void handleRunAutomation(automation)}
                              >
                                {t('Run once')}
                              </button>
                              <button
                                type="button"
                                data-testid={`cat-home-automation-toggle-${automation.automation_id}`}
                                className="w-full text-left whitespace-nowrap px-2 py-1.5 text-[11px] rounded text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
                                disabled={toggleBusy}
                                onClick={() =>
                                  void handleToggleAutomation(automation, !automation.enabled)
                                }
                              >
                                {automation.enabled ? t('Pause') : t('Resume')}
                              </button>
                              <button
                                type="button"
                                className="w-full text-left whitespace-nowrap px-2 py-1.5 text-[11px] rounded text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                                onClick={() => handleCopyAutomationJob(automation)}
                              >
                                {t('Copy task ID')}
                              </button>
                              {!automation.builtin &&
                                (confirmDeleteAutomationId === automation.automation_id ? (
                                  <span className="px-2 py-1.5 text-[11px] whitespace-nowrap">
                                    <span className="block text-red-600 dark:text-red-300 mb-1">{t('Delete?')}</span>
                                    <span className="flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        data-testid={`cat-home-automation-delete-cancel-${automation.automation_id}`}
                                        className="px-1.5 py-0.5 rounded border border-neutral-200 dark:border-neutral-700 text-neutral-600 hover:bg-neutral-50 dark:text-neutral-300 dark:hover:bg-neutral-800"
                                        onClick={() => setConfirmDeleteAutomationId(null)}
                                      >
                                        {t('Cancel')}
                                      </button>
                                      <button
                                        type="button"
                                        data-testid={`cat-home-automation-delete-confirm-${automation.automation_id}`}
                                        className="px-1.5 py-0.5 rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                                        disabled={deleteBusy}
                                        onClick={() => void handleDeleteAutomation(automation)}
                                      >
                                        {t('Confirm delete')}
                                      </button>
                                    </span>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    data-testid={`cat-home-automation-delete-${automation.automation_id}`}
                                    className="w-full text-left whitespace-nowrap px-2 py-1.5 text-[11px] rounded text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30 disabled:opacity-50"
                                    disabled={deleteBusy}
                                    onClick={() => setConfirmDeleteAutomationId(automation.automation_id)}
                                  >
                                    {t('Delete automation')}
                                  </button>
                                ))}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </section>
          </div>
) : tab === 'tools' ? (
          <div data-testid="cat-sidebar-tools" className="space-y-3">
            <div data-testid="cat-sidebar-connectors" className="space-y-2">
              {connectorView === 'detail' && selectedConnector ? (
                <div
                  data-testid={`cat-connector-conn-${selectedConnector.connector_id}`}
                  className="space-y-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      data-testid="cat-connector-detail-back"
                      onClick={() => {
                        setConnectorView('list')
                        setSelectedConnectorId(null)
                        setConnectorDetailMenuOpen(false)
                        setConfirmDeleteConnectorId(null)
                        setConnectorFormOpen(false)
                        setMemberFormOpen(false)
                        setMemberId('')
                        setMemberName('')
                        setMemberError(null)
                      }}
                      className="inline-flex items-center gap-1 text-xs text-neutral-500 hover:text-neutral-800"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      {t('Connectors')}
                    </button>
                    <span className="text-[11px] text-neutral-400">{t('Connectors')}</span>
                  </div>

                  <div className="relative flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-7 h-7 rounded-md bg-neutral-100 inline-flex items-center justify-center text-neutral-500 shrink-0">
                        {selectedConnector.connector_type === 'feishu' ? (
                          <MessageSquare className="w-3.5 h-3.5" />
                        ) : (
                          <Mail className="w-3.5 h-3.5" />
                        )}
                      </span>
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-neutral-900 truncate">
                          {selectedConnector.label || connectorTypeLabel(selectedConnector.connector_type, t)}
                        </div>
                        <div className="text-[11px] text-neutral-400">
                          {selectedConnector.enabled === false ? t('Paused') : t('Connected')}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid="cat-connector-detail-menu"
                      aria-label={t('More actions')}
                      onClick={() => setConnectorDetailMenuOpen(open => !open)}
                      className="h-7 w-7 rounded-md inline-flex items-center justify-center text-neutral-500 hover:bg-neutral-100"
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>
                    {connectorDetailMenuOpen ? (
                      <div
                        data-testid="cat-connector-detail-menu-panel"
                        className="absolute right-0 top-8 z-20 w-36 rounded-lg border border-neutral-200 bg-white shadow-lg py-1 text-xs"
                      >
                        <button
                          type="button"
                          data-testid={`cat-connector-edit-${selectedConnector.connector_id}`}
                          onClick={() => {
                            setConnectorDetailMenuOpen(false)
                            openEditConnector(selectedConnector)
                          }}
                          className="w-full text-left px-3 py-1.5 text-neutral-700 hover:bg-neutral-50"
                        >
                          {t('Edit')}
                        </button>
                        <button
                          type="button"
                          data-testid={`cat-connector-test-${selectedConnector.connector_id}`}
                          disabled={busy === `connector-test-${selectedConnector.connector_id}`}
                          onClick={() => {
                            setConnectorDetailMenuOpen(false)
                            void handleTestConnector(selectedConnector)
                          }}
                          className="w-full text-left px-3 py-1.5 text-neutral-700 hover:bg-neutral-50 disabled:opacity-50"
                        >
                          {busy === `connector-test-${selectedConnector.connector_id}`
                            ? t('Testing...')
                            : t('Test connectivity')}
                        </button>
                        <button
                          type="button"
                          data-testid={`cat-connector-delete-${selectedConnector.connector_id}`}
                          onClick={() => {
                            setConnectorDetailMenuOpen(false)
                            setConfirmDeleteConnectorId(selectedConnector.connector_id)
                          }}
                          className="w-full text-left px-3 py-1.5 text-red-600 hover:bg-red-50"
                        >
                          {t('Disconnect')}
                        </button>
                      </div>
                    ) : null}
                  </div>

                  <div className="text-xs text-neutral-500 space-y-2">
                    {selectedConnector.connector_type === 'feishu' ? (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-neutral-400">{t('Region')}</span>
                          <span className="text-neutral-700">
                            {String(selectedConnectorConfig.region || '') === 'lark'
                              ? 'Lark'
                              : t('Feishu (Mainland China)')}
                          </span>
                        </div>
                        {selectedConnectorConfig.app_id ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-neutral-400">{t('App ID')}</span>
                            <span className="font-mono text-[11px] text-neutral-600 truncate">
                              {String(selectedConnectorConfig.app_id)}
                            </span>
                          </div>
                        ) : null}
                        {selectedConnectorConfig.app_secret ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-neutral-400">{t('App Secret')}</span>
                            <span className="font-mono text-[11px] text-neutral-600">
                              {String(selectedConnectorConfig.app_secret)}
                            </span>
                          </div>
                        ) : null}
                        {selectedConnectorConfig.webhook_url ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-neutral-400">{t('Webhook')}</span>
                            <span className="font-mono text-[11px] text-neutral-600 truncate">
                              {String(selectedConnectorConfig.webhook_url)}
                            </span>
                          </div>
                        ) : null}
                        {selectedConnectorConfig.bot_name || selectedConnectorConfig.bot_open_id ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-neutral-400">{t('Bot')}</span>
                            <span className="text-neutral-700 truncate">
                              {String(selectedConnectorConfig.bot_name || selectedConnectorConfig.bot_open_id)}
                            </span>
                          </div>
                        ) : null}
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-neutral-400">{t('Status')}</span>
                          <ToggleSwitch
                            checked={selectedConnector.enabled !== false}
                            onChange={e => void handleToggleConnectorEnabled(selectedConnector, e.target.checked)}
                            disabled={busy === `connector-toggle-${selectedConnector.connector_id}`}
                            data-testid="cat-connector-enabled-toggle"
                          />
                        </div>
                        {selectedFeishuProbeWarning ? (
                          <div
                            data-testid="cat-connector-probe-warning"
                            className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] leading-relaxed text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
                          >
                            {selectedFeishuProbeWarning}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <>
                        {selectedConnectorConfig.email ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-neutral-400">{t('Email')}</span>
                            <span className="text-neutral-700 truncate">
                              {String(selectedConnectorConfig.email)}
                            </span>
                          </div>
                        ) : null}
                        {selectedConnectorConfig.auth_code ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-neutral-400">{t('Auth code')}</span>
                            <span className="font-mono text-[11px] text-neutral-600">
                              {String(selectedConnectorConfig.auth_code)}
                            </span>
                          </div>
                        ) : null}
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-neutral-400">{t('Status')}</span>
                          <ToggleSwitch
                            checked={selectedConnector.enabled !== false}
                            onChange={e => void handleToggleConnectorEnabled(selectedConnector, e.target.checked)}
                            disabled={busy === `connector-toggle-${selectedConnector.connector_id}`}
                            data-testid="cat-connector-enabled-toggle"
                          />
                        </div>
                      </>
                    )}
                  </div>

                  {connectorTestResults[selectedConnector.connector_id] ? (
                    <div
                      data-testid={`cat-connector-test-result-${selectedConnector.connector_id}`}
                      className={`rounded-md px-2.5 py-2 text-[11px] ${
                        connectorTestResults[selectedConnector.connector_id].ok
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-red-50 text-red-700'
                      }`}
                    >
                      {(() => {
                        const result = connectorTestResults[selectedConnector.connector_id]
                        const label = result.ok ? t('Connectivity OK') : t('Connectivity failed')
                        return result.detail ? t('{label}: {detail}', { label, detail: result.detail }) : label
                      })()}
                    </div>
                  ) : null}

                  {selectedConnector.connector_type === 'feishu' ? (
                    <>
                      <section className="space-y-1.5 pt-1">
                        <div className="text-xs font-medium text-neutral-700">{t('How to ask')}</div>
                        <p className="text-[11px] leading-relaxed text-neutral-500">
                          {t('In Feishu, DM the bot or @ mention it in a group chat to ask questions.')}
                        </p>
                      </section>

                      <section
                        data-testid="cat-connector-whitelist"
                        className="space-y-1.5 pt-1 border-t border-neutral-100"
                      >
                        <div className="text-xs font-medium text-neutral-700">{t('Who can ask')}</div>
                        <div
                          data-testid="cat-connector-owner"
                          className="flex items-center justify-between gap-2 rounded-md bg-neutral-50 px-2.5 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="text-neutral-800">
                              {selectedOwnerName || t('You')}
                              <span className="ml-1 text-[10px] text-neutral-400">{t('Owner')}</span>
                            </div>
                            {selectedOwnerOpenId ? (
                              <div className="font-mono text-[10px] text-neutral-400 truncate">
                                {selectedOwnerOpenId}
                              </div>
                            ) : null}
                          </div>
                        </div>

                        {selectedMembers.length === 0 ? (
                          <div
                            data-testid="cat-connector-members-empty"
                            className="text-[11px] text-neutral-400 px-1"
                          >
                            {t('No other people or groups added yet')}
                          </div>
                        ) : (
                          <div className="space-y-1">
                            {selectedMembers.map(member => (
                              <div
                                key={`${member.kind}-${member.id}`}
                                data-testid={`cat-connector-member-${member.kind}-${member.id}`}
                                className="flex items-center justify-between gap-2 rounded-md border border-neutral-100 px-2.5 py-1.5 text-xs"
                              >
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-neutral-100 text-neutral-500 shrink-0">
                                    {member.kind === 'group' ? t('Group') : t('Person')}
                                  </span>
                                  <div className="min-w-0">
                                    {member.name ? (
                                      <div className="text-neutral-800 truncate">{member.name}</div>
                                    ) : null}
                                    <div className="font-mono text-[10px] text-neutral-400 truncate">
                                      {member.id}
                                    </div>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  data-testid={`cat-connector-remove-member-${member.kind}-${member.id}`}
                                  onClick={() =>
                                    void handleRemoveConnectorMember(selectedConnector, member.kind, member.id)
                                  }
                                  className="text-neutral-400 hover:text-red-600 shrink-0"
                                  aria-label={t('Remove')}
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}

                        {memberFormOpen ? (
                          <div
                            data-testid="cat-connector-member-form"
                            className="space-y-2 rounded-lg border border-neutral-200 p-2.5"
                          >
                            <select
                              data-testid="cat-connector-member-kind"
                              value={memberKind}
                              onChange={e => setMemberKind(e.target.value === 'group' ? 'group' : 'person')}
                              className="w-full rounded-md border border-neutral-200 px-2 py-1.5 text-xs"
                            >
                              <option value="person">{t('Person')}</option>
                              <option value="group">{t('Group')}</option>
                            </select>
                            <input
                              data-testid="cat-connector-member-id"
                              value={memberId}
                              onChange={e => setMemberId(e.target.value)}
                              placeholder={memberKind === 'group' ? t('Group chat_id') : 'open_id'}
                              className="w-full rounded-md border border-neutral-200 px-2 py-1.5 text-xs"
                            />
                            <input
                              data-testid="cat-connector-member-name"
                              value={memberName}
                              onChange={e => setMemberName(e.target.value)}
                              placeholder={t('Display note (optional)')}
                              className="w-full rounded-md border border-neutral-200 px-2 py-1.5 text-xs"
                            />
                            {memberError ? (
                              <div data-testid="cat-connector-member-error" className="text-[11px] text-red-600">
                                {memberError}
                              </div>
                            ) : null}
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                data-testid="cat-connector-member-cancel"
                                onClick={() => {
                                  setMemberFormOpen(false)
                                  setMemberId('')
                                  setMemberName('')
                                  setMemberError(null)
                                }}
                                className="px-2 py-1 rounded-md text-xs text-neutral-500 hover:bg-neutral-100"
                              >
                                {t('Cancel')}
                              </button>
                              <button
                                type="button"
                                data-testid="cat-connector-member-submit"
                                disabled={busy === `connector-member-${selectedConnector.connector_id}`}
                                onClick={() => void handleAddConnectorMember()}
                                className="px-2.5 py-1 rounded-md text-xs bg-neutral-900 text-white disabled:opacity-50"
                              >
                                {t('Add')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            data-testid="cat-connector-add-member"
                            onClick={() => {
                              setMemberFormOpen(true)
                              setMemberError(null)
                              setMemberKind('person')
                              setMemberId('')
                              setMemberName('')
                            }}
                            className="inline-flex items-center gap-1 text-xs text-neutral-600 hover:text-neutral-900"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            {t('Add person or group')}
                          </button>
                        )}
                      </section>
                    </>
                  ) : null}

                  {confirmDeleteConnectorId === selectedConnector.connector_id ? (
                    <div
                      data-testid={`cat-connector-delete-confirm-${selectedConnector.connector_id}`}
                      className="rounded-lg border border-red-200 bg-red-50 p-2.5 space-y-2"
                    >
                      <div className="text-xs text-red-700">
                        {t('After disconnecting, {type} will no longer be able to talk to this Cat.', {
                          type: connectorTypeLabel(selectedConnector.connector_type, t),
                        })}
                      </div>
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          data-testid={`cat-connector-delete-cancel-${selectedConnector.connector_id}`}
                          onClick={() => setConfirmDeleteConnectorId(null)}
                          className="px-2 py-1 text-xs text-neutral-600 hover:bg-white rounded-md"
                        >
                          {t('Cancel')}
                        </button>
                        <button
                          type="button"
                          data-testid={`cat-connector-delete-confirm-btn-${selectedConnector.connector_id}`}
                          disabled={busy === `connector-delete-${selectedConnector.connector_id}`}
                          onClick={() => void handleDeleteConnector(selectedConnector)}
                          className="px-2.5 py-1 text-xs bg-red-600 text-white rounded-md disabled:opacity-50"
                        >
                          {t('Confirm disconnect')}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {connectorFormOpen &&
                  connectorForm.connector_id === selectedConnector.connector_id
                    ? renderConnectorForm()
                    : null}
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between">
                    <div className="text-xs font-medium text-neutral-700">{t('Connectors')}</div>
                  </div>
                  {(['feishu', 'qq_mail'] as CatConnectorType[]).map(type => {
                    const existing = connectors.find(item => item.connector_type === type)
                    const connected = Boolean(existing)
                    const enabled = existing?.enabled !== false
                    return (
                      <button
                        key={type}
                        type="button"
                        data-testid={`cat-connector-row-${type}`}
                        data-connected={connected ? 'true' : 'false'}
                        data-connector-type={type}
                        onClick={() => openConnectorRow(type)}
                        className="w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-neutral-50"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <span className="w-7 h-7 rounded-md bg-neutral-100 inline-flex items-center justify-center text-neutral-500 shrink-0">
                            {type === 'feishu' ? (
                              <MessageSquare className="w-3.5 h-3.5" />
                            ) : (
                              <Mail className="w-3.5 h-3.5" />
                            )}
                          </span>
                          <span className="min-w-0">
                            <span className="block text-sm text-neutral-800 truncate">
                              {connectorTypeLabel(type, t)}
                            </span>
                            <span
                              data-testid={`cat-connector-status-${type}`}
                              className={`block text-[11px] ${
                                connected
                                  ? enabled
                                    ? 'text-emerald-600'
                                    : 'text-amber-600'
                                  : 'text-neutral-400'
                              }`}
                            >
                              {connected ? (enabled ? t('Connected') : t('Paused')) : t('Not connected')}
                            </span>
                          </span>
                        </span>
                        <ChevronRight className="w-4 h-4 text-neutral-300 shrink-0" />
                      </button>
                    )
                  })}
                  {connectorFormOpen && !selectedConnector ? renderConnectorForm() : null}
                  {feishuModalOpen ? (
                    <FeishuOnboardingModal
                      catId={catId}
                      catName={cat?.display_name || 'Cat'}
                      onClose={() => setFeishuModalOpen(false)}
                      onSaved={handleFeishuConnectorSaved}
                      onFinished={saved => {
                        handleFeishuModalFinished(saved)
                      }}
                    />
                  ) : null}
                </>
              )}
            </div>
          </div>
) : tab === 'chat' ? (
          <div data-testid="cat-sidebar-chat" className="space-y-1.5">
            <div className="relative px-0.5">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400 pointer-events-none" />
              <input
                data-testid="cat-sidebar-chat-search"
                type="search"
                value={chatSearch}
                onChange={e => setChatSearch(e.target.value)}
                placeholder={t('Search chats and workers')}
                aria-label={t('Search chats and workers')}
                className="w-full rounded-full border border-transparent bg-neutral-100/80 dark:bg-white/5 py-1.5 pl-7 pr-3 text-xs text-neutral-900 dark:text-neutral-100 outline-none focus:bg-neutral-100 dark:focus:bg-white/10 placeholder:text-neutral-400"
              />
            </div>
            {homeChatMatches && (
              <button
                type="button"
                data-testid="cat-sidebar-chat-home-row"
                data-selected={(selectedGeneration ?? generation) === generation ? 'true' : 'false'}
                data-running={homeChatRunning ? 'true' : 'false'}
                className={`w-full text-left rounded-lg px-2 py-2 transition-colors ${
                  (selectedGeneration ?? generation) === generation
                    ? 'bg-neutral-100/80 dark:bg-white/5'
                    : 'hover:bg-neutral-100/60 dark:hover:bg-white/5'
                }`}
                onClick={handleOpenHomeChat}
              >
                <div className="flex items-start gap-2.5">
                  <div className="relative w-7 h-7 rounded-full bg-neutral-100 dark:bg-white/5 text-neutral-600 dark:text-neutral-300 flex items-center justify-center shrink-0 mt-0.5">
                    <Home className="w-3.5 h-3.5" />
                    {homeChatRunning && (
                      <span
                        data-testid="cat-sidebar-chat-home-running-dot"
                        className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-orange-500 ring-2 ring-neutral-50 dark:ring-[#141310]"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-neutral-900 dark:text-neutral-100">{t('Home Chat')}</span>
                      <span className="text-[10px] text-neutral-400">{t('Main chat')}</span>
                      <span
                        data-testid="cat-sidebar-chat-home-time"
                        className="ml-auto text-[10px] text-neutral-400 shrink-0"
                      >
                        {homeChatRunning ? t('Now') : formatCompactTime(homeChatLatest?.created_at)}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-2">
                      <div
                        data-testid="cat-sidebar-chat-home-summary"
                        className="min-w-0 flex-1 text-[11px] text-neutral-500 truncate"
                      >
                        {homeChatSummary}
                      </div>
                      {homeChatRunning && (
                        <span
                          data-testid="cat-sidebar-chat-home-running"
                          className="text-[10px] text-orange-600 dark:text-orange-400 shrink-0"
                        >
                          {t('Replying...')}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </button>
            )}
            {normalizedChatSearch && chatMatchCount === 0 && (
              <div
                data-testid="cat-sidebar-chat-no-match"
                className="px-2 py-6 text-center text-[11px] text-neutral-400"
              >
                {t('No matching chats')}
              </div>
            )}
            {filteredCatGroups.length > 0 && (
              <section data-testid="cat-sidebar-chat-groups" className="pt-1">
                <div className="px-2 pb-0.5 text-[10px] font-medium tracking-wide text-neutral-400 dark:text-neutral-500">
                  {t('Group chats')}
                </div>
                <div className="space-y-0.5">
                  {filteredCatGroups.map(group => (
                    <button
                      key={group.groupId}
                      type="button"
                      data-testid={`cat-sidebar-chat-group-${group.groupId}`}
                      className="w-full text-left rounded-lg px-2 py-1.5 hover:bg-neutral-100/60 dark:hover:bg-white/5 transition-colors"
                      onClick={() => {
                        try {
                          window.dispatchEvent(
                            new CustomEvent('cats:open-group-chat', {
                              detail: { groupId: group.groupId, title: group.title },
                            })
                          )
                        } catch {
                          // ignore environments without window
                        }
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-xs font-medium text-neutral-800 dark:text-neutral-200 truncate">
                          {group.title}
                        </div>
                        <span className="text-[10px] text-neutral-400 shrink-0">
                          {formatCompactTime(group.latestReply?.created_at || group.updatedAt)}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-neutral-500 truncate">
                        {group.latestReply
                          ? shortText(group.latestReply.content, 90)
                          : t('No replies yet')}
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}
            <section className="pt-1">
              <div className="flex items-center justify-between gap-2 px-2">
                <button
                  type="button"
                  data-testid="cat-sidebar-sessions-toggle"
                  aria-expanded={sessionsExpanded}
                  onClick={() => setSessionsExpanded(open => !open)}
                  className="inline-flex items-center gap-1 text-[10px] font-medium tracking-wide text-neutral-400 dark:text-neutral-500 hover:text-neutral-700 dark:hover:text-neutral-300"
                >
                  <ChevronDown
                    className={`w-3 h-3 transition-transform ${sessionsExpanded ? '' : '-rotate-90'}`}
                  />
                  {t('Session · generation {gen}', { gen: generation })}
                </button>
                <button
                  type="button"
                  data-testid="cat-sidebar-new-session"
                  className="inline-flex items-center gap-1 text-[10px] text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 disabled:opacity-50"
                  disabled={busy === 'new-session'}
                  onClick={() => void handleNewSession()}
                >
                  <Plus className="w-3 h-3" />
                  {t('New session')}
                </button>
              </div>
              {sessionsExpanded && (
                <div data-testid="cat-sidebar-session-list" className="mt-0.5 space-y-0.5">
                  {sessions.length === 0 ? (
                    <div
                      data-testid="cat-sidebar-sessions-empty"
                      className="px-2 py-3 text-[11px] text-neutral-400 dark:text-neutral-500"
                    >
                      {t('No historical sessions')}
                    </div>
                  ) : (
                    filteredSessions.map(session => {
                      const active = session.generation === (selectedGeneration ?? generation)
                      const isCurrent = session.currentGeneration
                      const viewing = historyView?.generation === session.generation
                      return (
                        <button
                          key={session.generation}
                          type="button"
                          data-testid={`cat-sidebar-session-${session.generation}`}
                          data-generation={session.generation}
                          data-selected={active ? 'true' : 'false'}
                          data-current={isCurrent ? 'true' : 'false'}
                          data-readonly={isCurrent ? 'false' : 'true'}
                          data-viewing={viewing ? 'true' : 'false'}
                          className={`w-full text-left rounded-lg px-2 py-1.5 transition-colors ${
                            active
                              ? 'bg-neutral-100/80 dark:bg-white/5'
                              : 'hover:bg-neutral-100/60 dark:hover:bg-white/5'
                          }`}
                          onClick={() => handleSelectSession(session.generation)}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium text-neutral-800 dark:text-neutral-200 truncate">
                              {t('Session · generation {gen}', { gen: session.generation })}
                            </span>
                            <span className="text-[10px] text-neutral-400 shrink-0">
                              {isCurrent ? `${t('Current')} · ` : ''}
                              {t('{count} messages', { count: session.count })}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5">
                            <span
                              data-testid={`cat-sidebar-session-${session.generation}-badge`}
                              className={`shrink-0 rounded-full px-1.5 py-px text-[9px] leading-3 ${
                                isCurrent
                                  ? 'bg-neutral-200/70 dark:bg-white/10 text-neutral-600 dark:text-neutral-300'
                                  : 'bg-amber-100/70 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400'
                              }`}
                            >
                              {isCurrent ? t('Current') : t('History · read-only')}
                            </span>
                            <span
                              data-testid={`cat-sidebar-session-${session.generation}-preview`}
                              className="min-w-0 flex-1 text-[11px] text-neutral-500 truncate"
                            >
                              {session.preview}
                            </span>
                            <span
                              data-testid={`cat-sidebar-session-${session.generation}-time`}
                              className="text-[10px] text-neutral-400 shrink-0"
                            >
                              {formatCompactTime(session.updatedAt)}
                            </span>
                          </div>
                        </button>
                      )
                    })
                  )}
                </div>
              )}
            </section>
            {historyNotice && (
              <div
                data-testid="cat-sidebar-history-notice"
                className="px-2 pt-1 text-[10px] leading-4 text-amber-600 dark:text-amber-400"
              >
                {historyNotice}
              </div>
            )}
            {historyView && (
              <div
                data-testid="cat-sidebar-history-viewer"
                data-generation={historyView.generation}
                data-readonly="true"
                className="mx-0.5 rounded-lg border border-neutral-200/80 dark:border-neutral-800 bg-neutral-50/60 dark:bg-white/[0.02] p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300 truncate">
                    {t('Generation {gen} · history · read-only', { gen: historyView.generation })}
                  </span>
                  <button
                    type="button"
                    data-testid="cat-sidebar-history-back"
                    className="text-[10px] text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 shrink-0"
                    onClick={() => handleSelectSession(generation)}
                  >
                    {t('Back to current')}
                  </button>
                </div>
                {historyView.loading ? (
                  <div
                    data-testid="cat-sidebar-history-loading"
                    className="mt-1.5 text-[11px] text-neutral-400"
                  >
                    {t('Loading history messages…')}
                  </div>
                ) : historyView.error ? (
                  <div
                    data-testid="cat-sidebar-history-error"
                    className="mt-1.5 text-[11px] text-amber-600 dark:text-amber-400"
                  >
                    {historyView.error}
                  </div>
                ) : historyView.messages.length === 0 ? (
                  <div
                    data-testid="cat-sidebar-history-empty"
                    className="mt-1.5 text-[11px] text-neutral-400"
                  >
                    {t('No messages in this session')}
                  </div>
                ) : (
                  <div data-testid="cat-sidebar-history-messages" className="mt-1.5 space-y-1">
                    {historyView.messages.map(message => (
                      <div
                        key={message.message_id}
                        data-testid={`cat-sidebar-history-message-${message.message_id}`}
                        data-role={message.role}
                        className="text-[11px] leading-4 text-neutral-600 dark:text-neutral-400"
                      >
                        <span className="mr-1 text-[10px] text-neutral-400">
                          {message.role === 'user'
                            ? t('You')
                            : message.role === 'assistant'
                              ? t('Assistant')
                              : t('System')}
                        </span>
                        <span className="whitespace-pre-wrap break-words">
                          {shortText(message.content, 240)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <div
                  data-testid="cat-sidebar-history-readonly-note"
                  className="mt-1.5 text-[10px] text-neutral-400/80 dark:text-neutral-500"
                >
                  {t('Read-only history view; messages will not be sent')}
                </div>
              </div>
            )}
            {generationsUnavailable && generations === null && (
              <div
                data-testid="cat-sidebar-generations-unavailable"
                className="px-2 pt-1 text-[10px] leading-4 text-neutral-400/80 dark:text-neutral-500"
              >
                {t('Historical session list is unavailable; showing current session messages only')}
              </div>
            )}
            <div
              data-testid="cat-sidebar-chat-hint"
              className="px-2 pt-2 pb-1 text-[10px] leading-4 text-neutral-400/80 dark:text-neutral-500"
            >
              {t('Only this Cat’s Home Chat sessions are shown here; group chats and Feishu connector messages are not listed, while QQ and automation task messages may still appear in Home Chat sessions and count toward previews and totals.')}
            </div>
          </div>
        ) : (
          <div data-testid="cat-sidebar-files" className="space-y-2">
            <div className="rounded-xl border border-neutral-200/80 dark:border-neutral-800 bg-white dark:bg-[#171613] overflow-hidden">
              <div className="p-2 border-b border-neutral-200/80 dark:border-neutral-800 space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <div className="relative flex-1 min-w-0">
                    <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-neutral-400 pointer-events-none" />
                    <input
                      data-testid="cat-sidebar-files-search"
                      type="search"
                      value={fileSearch}
                      onChange={e => setFileSearch(e.target.value)}
                      placeholder={t('Search files')}
                      aria-label={t('Search files')}
                      className={`${inputClass} pl-7`}
                    />
                  </div>
                  <button
                    type="button"
                    data-testid="cat-sidebar-files-refresh"
                    title={t('Refresh file tree')}
                    aria-label={t('Refresh file tree')}
                    className={`${buttonClass} px-2`}
                    onClick={handleRefreshFiles}
                    disabled={Boolean(fileDirLoading[''])}
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${fileDirLoading[''] ? 'animate-spin' : ''}`} />
                  </button>
                  <div className="relative">
                    <button
                      type="button"
                      data-testid="cat-sidebar-files-more"
                      title={t('More file actions')}
                      aria-label={t('More file actions')}
                      className={`${buttonClass} px-2`}
                      aria-expanded={fileMenuOpen}
                      onClick={() => setFileMenuOpen(open => !open)}
                    >
                      <MoreHorizontal className="w-3.5 h-3.5" />
                    </button>
                    {fileMenuOpen && (
                      <div
                        data-testid="cat-sidebar-files-menu"
                        className="absolute right-0 top-8 z-20 w-48 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#171613] shadow-lg p-1"
                      >
                        <button
                          type="button"
                          data-testid="cat-sidebar-files-copy-root"
                          className="w-full text-left rounded-md px-2 py-1.5 text-[11px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 flex items-center gap-1.5"
                          onClick={handleCopyFileRoot}
                        >
                          <Copy className="w-3 h-3" />
                          {t('Copy root directory path')}
                        </button>
                        <button
                          type="button"
                          data-testid="cat-sidebar-files-expand-all"
                          className="w-full text-left rounded-md px-2 py-1.5 text-[11px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 flex items-center gap-1.5"
                          onClick={handleExpandAllLoaded}
                        >
                          <FolderOpen className="w-3 h-3" />
                          {t('Expand loaded directories')}
                        </button>
                        <button
                          type="button"
                          data-testid="cat-sidebar-files-collapse-all"
                          className="w-full text-left rounded-md px-2 py-1.5 text-[11px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 flex items-center gap-1.5"
                          onClick={handleCollapseAllDirs}
                        >
                          <Folder className="w-3 h-3" />
                          {t('Collapse all')}
                        </button>
                        <button
                          type="button"
                          data-testid="cat-sidebar-files-toggle-activity"
                          className="w-full text-left rounded-md px-2 py-1.5 text-[11px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 flex items-center gap-1.5"
                          onClick={() => {
                            setShowActivity(prev => !prev)
                            setFileMenuOpen(false)
                          }}
                        >
                          <ChevronDown className="w-3 h-3" />
                          {t('Toggle “Ledger & Audit” section')}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 text-[10px] text-neutral-400">
                  <span className="truncate" title={fileRoot || t('Cat Home')}>
                    {fileRoot ? t('Cat Home · {path}', { path: fileRoot }) : t('Cat Home')}
                  </span>
                  {normalizedFileSearch && (
                    <span className="shrink-0">{t('{count} matches', { count: fileSearchMatches.length })}</span>
                  )}
                </div>
              </div>
              {previewTarget ? (
                <div data-testid="cat-file-preview-panel" className="flex flex-col min-h-[220px]">
                  <div className="p-2 border-b border-neutral-200/80 dark:border-neutral-800 space-y-2">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="cat-file-preview-close"
                        title={t('Close preview')}
                        aria-label={t('Close preview')}
                        className="p-1 rounded-md text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                        onClick={handleClosePreview}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                      <div className="min-w-0 flex-1">
                        <div
                          data-testid="cat-file-preview-name"
                          className="text-xs font-medium text-neutral-900 dark:text-neutral-100 truncate"
                        >
                          {previewTarget.name}
                        </div>
                        <div
                          className="text-[10px] text-neutral-400 truncate"
                          title={previewTarget.path}
                        >
                          {previewTarget.path} · {formatFileSize(previewTarget.size)} · {t('Read-only preview')}
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid="cat-file-preview-copy-path"
                        title={t('Copy path')}
                        className={`${buttonClass} px-2`}
                        onClick={() =>
                          void copyText(previewTarget.path, t('Copied path: {path}', { path: previewTarget.path }))
                        }
                      >
                        <Copy className="w-3 h-3" />
                        {t('Copy path')}
                      </button>
                    </div>
                    {previewTarget.path === 'SOUL.md' && (
                      <button
                        type="button"
                        data-testid="cat-file-open-soul-edit"
                        className={`${primaryButtonClass} w-full`}
                        onClick={() => {
                          setShowActivity(true)
                          handleClosePreview()
                        }}
                      >
                        {t('Open in edit mode')}
                      </button>
                    )}
                  </div>
                  {previewLoading ? (
                    <div
                      data-testid="cat-file-preview-loading"
                      className="px-3 py-6 text-center text-[11px] text-neutral-500"
                    >
                      {t('Loading file…')}
                    </div>
                  ) : previewError ? (
                    <div
                      data-testid="cat-file-preview-error"
                      role="alert"
                      className="px-3 py-4 text-center text-[11px] text-red-600"
                    >
                      <div className="break-words">{previewError}</div>
                      <button
                        type="button"
                        className="mt-2 underline"
                        onClick={() => void handleOpenFile(previewTarget)}
                      >
                        {t('Retry')}
                      </button>
                    </div>
                  ) : previewFile ? (
                    <div>
                      {previewFile.truncated && (
                        <div
                          data-testid="cat-file-preview-truncated"
                          className="mx-2.5 mt-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] text-amber-700"
                        >
                          {t('File exceeds 256 KB; showing only the first 256 KB')}
                        </div>
                      )}
                      <pre
                        data-testid="cat-file-preview-content"
                        className="m-0 p-2.5 max-h-[360px] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-5 text-neutral-800 dark:text-neutral-200 bg-neutral-50/60 dark:bg-[#11100d]"
                      >
                        {previewFile.content}
                      </pre>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div data-testid="cat-sidebar-files-tree" className="p-1.5 min-h-[120px]">
                  {normalizedFileSearch ? (
                    fileSearchMatches.length === 0 ? (
                      <div
                        data-testid="cat-sidebar-files-no-match"
                        className="px-2 py-6 text-center text-[11px] text-neutral-500"
                      >
                        {t('No matching files')}
                      </div>
                    ) : (
                      <div className="space-y-0.5">
                        {fileSearchMatches.map(entry => (
                          <button
                            key={entry.path}
                            type="button"
                            data-testid={`cat-file-search-node-${entry.kind}-${entry.path}`}
                            className="w-full flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800/70 transition-colors"
                            title={entry.path}
                            onClick={() => {
                              if (entry.kind === 'dir') handleToggleDir(entry)
                              else void handleOpenFile(entry)
                            }}
                          >
                            {entry.kind === 'dir' ? (
                              <Folder className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                            ) : (
                              <FileText className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                            )}
                            <span className="truncate">{entry.name}</span>
                            <span className="ml-auto text-[10px] text-neutral-400 truncate max-w-[140px]">
                              {entry.path}
                            </span>
                          </button>
                        ))}
                      </div>
                    )
                  ) : rootFileLoading ? (
                    <div
                      data-testid="cat-sidebar-files-loading"
                      className="px-2 py-6 text-center text-[11px] text-neutral-500"
                    >
                      {t('Loading file tree…')}
                    </div>
                  ) : rootFileError && rootFileEntries.length === 0 ? (
                    <div
                      data-testid="cat-sidebar-files-error"
                      role="alert"
                      className="px-2 py-4 text-center text-[11px] text-red-600"
                    >
                      <div className="break-words">{rootFileError}</div>
                      <button
                        type="button"
                        className="mt-2 underline"
                        onClick={() => void loadFilesDir('')}
                      >
                        {t('Retry')}
                      </button>
                    </div>
                  ) : rootFileEntries.length === 0 ? (
                    <div
                      data-testid="cat-sidebar-files-empty"
                      className="px-2 py-6 text-center text-[11px] text-neutral-500"
                    >
                      {t('This directory is empty')}
                    </div>
                  ) : (
                    <div className="space-y-0.5">{renderFileTreeEntries('', 0)}</div>
                  )}
                </div>
              )}
            </div>
            <section
              data-testid="cat-sidebar-files-activity-section"
              className="rounded-xl border border-neutral-200/80 dark:border-neutral-800 bg-white dark:bg-[#171613] overflow-hidden"
            >
              <button
                type="button"
                data-testid="cat-sidebar-files-activity-toggle"
                aria-expanded={showActivity}
                className="w-full flex items-center gap-1.5 px-2.5 py-2 text-left hover:bg-neutral-50 dark:hover:bg-neutral-800/40 transition-colors"
                onClick={() => setShowActivity(prev => !prev)}
              >
                <ChevronRight
                  className={`w-3.5 h-3.5 text-neutral-400 transition-transform ${
                    showActivity ? 'rotate-90' : ''
                  }`}
                />
                <span className="text-[11px] font-medium text-neutral-700 dark:text-neutral-300">
                  {t('Activity, ledger & Memory/SOUL editing')}
                </span>
                <span className="ml-auto text-[10px] text-neutral-400">
                  {showActivity ? t('Collapse') : t('Expand')}
                </span>
              </button>
              {showActivity && (
                <div
                  data-testid="cat-sidebar-files-activity-body"
                  className="p-2.5 border-t border-neutral-200/80 dark:border-neutral-800"
                >
                  <CatHomeActivityPanel catId={catId} />
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </aside>
  )
}
