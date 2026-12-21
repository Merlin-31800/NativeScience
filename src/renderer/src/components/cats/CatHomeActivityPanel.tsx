// Slice G · Batch G.2-ui：Bot Home 活动/审计历史、安全附件预览、脱敏 Memory & SOUL.md CAS 编辑
//
// 安全约束：
// - 所有服务端文本均以 React 文本节点渲染（严禁 dangerouslySetInnerHTML / innerHTML）。
// - 所有服务端错误、审计 summary、prompt_preview、error_message 在进入 UI 前/渲染前统一经
//   redactFailureMessage 脱敏，绝不在界面回显 Bearer / token / key 等凭证片段。
// - 附件预览白名单：仅 image/png|jpeg|webp|gif 且 preview_url 仅允许同源 /api/cats/... 或
//   data:image/(png|jpeg|webp|gif);base64,...；image/svg+xml、javascript:、http(s):// 一律拒绝渲染为 <img>。
// - 写/刷新动作全链路走 catsApi（Bearer + X-Cats-CSRF，凭证只存活于 catsApi 模块闭包内存），
//   并由同步 useRef 锁拦截同 tick 连点。

import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, History, Image as ImageIcon, RefreshCw, X } from 'lucide-react'
import { CatItemsPanel } from './CatItemsPanel'
import {
  catsApi,
  CatsApiError,
  fetchAuthorizedAttachmentBlobUrl,
  type CatActivityResponse,
  type CatActivityRun,
  type CatAttachment,
  type CatAuditEvent,
  type CatsMemoryFile,
  type CatsMemoryResponse,
  type WriteSoulInput,
} from '../../services/catsApi'
import { redactFailureMessage } from './redact'
import { formatCatsError } from './errors'
import { useCatsText } from '../../i18n/cats'
import { formatBytes as formatBytesShared, normalizeBytes } from '../../utils/format'

export interface CatHomeActivityPanelProps {
  catId: string
}

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace'

const ALLOWED_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const DATA_IMAGE_URL_PATTERN = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i
const SAME_ORIGIN_CATS_PATH_PATTERN = /^\/api\/cats\/[A-Za-z0-9._~%\-/]+$/
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/

const cardStyle: React.CSSProperties = {
  padding: 16,
  borderRadius: 10,
  border: '1px solid #e5e5e5',
  backgroundColor: '#ffffff',
}

const sectionHeaderStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  marginBottom: 12,
  flexWrap: 'wrap',
}

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 13,
  fontWeight: 600,
  color: '#1a1a1a',
}

const miniHeaderStyle: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: '#404040',
  marginBottom: 6,
}

const labelStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 12,
  fontWeight: 500,
  color: '#525252',
  marginBottom: 4,
}

const fieldStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '7px 10px',
  border: '1px solid #e5e5e5',
  borderRadius: 6,
  backgroundColor: '#fff',
  fontSize: 13,
  color: '#1a1a1a',
  outline: 'none',
}

const primaryButtonStyle: React.CSSProperties = {
  padding: '8px 14px',
  border: 'none',
  borderRadius: 6,
  backgroundColor: '#1a1a1a',
  color: '#ffffff',
  fontSize: 13,
  fontWeight: 500,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
}

const quietButtonStyle: React.CSSProperties = {
  padding: '7px 12px',
  border: '1px solid #e5e5e5',
  borderRadius: 6,
  backgroundColor: '#ffffff',
  color: '#404040',
  fontSize: 12,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
}

const errorBannerStyle: React.CSSProperties = {
  marginTop: 10,
  padding: '9px 12px',
  border: '1px solid #fecaca',
  borderRadius: 8,
  backgroundColor: '#fef2f2',
  fontSize: 12,
  color: '#b91c1c',
  lineHeight: 1.5,
  wordBreak: 'break-word',
}

const noticeBannerStyle: React.CSSProperties = {
  marginTop: 10,
  padding: '9px 12px',
  borderRadius: 8,
  border: '1px solid #bbf7d0',
  backgroundColor: '#f0fdf4',
  fontSize: 12,
  color: '#047857',
  lineHeight: 1.5,
  wordBreak: 'break-word',
}

const conflictBannerStyle: React.CSSProperties = {
  marginTop: 10,
  padding: '10px 12px',
  borderRadius: 8,
  border: '1px solid #fcd34d',
  backgroundColor: '#fffbeb',
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  flexWrap: 'wrap',
  fontSize: 12,
  color: '#92400e',
  lineHeight: 1.5,
}

const rowCardStyle: React.CSSProperties = {
  padding: '9px 10px',
  border: '1px solid #ececec',
  borderRadius: 8,
  backgroundColor: '#fafafa',
  marginBottom: 8,
}

const badgeStyle: React.CSSProperties = {
  display: 'inline-block',
  fontSize: 11,
  padding: '1px 6px',
  borderRadius: 999,
  border: '1px solid #e5e5e5',
  backgroundColor: '#fafafa',
  color: '#525252',
}

const readonlyBoxStyle: React.CSSProperties = {
  margin: 0,
  padding: '10px 12px',
  border: '1px solid #ececec',
  borderRadius: 8,
  backgroundColor: '#fafafa',
  fontFamily: MONO_FONT,
  fontSize: 12,
  color: '#1a1a1a',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  maxHeight: 220,
  overflow: 'auto',
}

const attachmentButtonStyle: React.CSSProperties = {
  padding: '5px 8px',
  border: '1px solid #d4d4d4',
  borderRadius: 6,
  backgroundColor: '#ffffff',
  color: '#404040',
  fontSize: 12,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  marginRight: 6,
  marginTop: 4,
  wordBreak: 'break-all',
}

const blockedAttachmentStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
  padding: '5px 8px',
  border: '1px solid #fecaca',
  borderRadius: 6,
  backgroundColor: '#fef2f2',
  color: '#991b1b',
  fontSize: 12,
  marginRight: 6,
  marginTop: 4,
  wordBreak: 'break-all',
}

const overlayStyle: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  backgroundColor: 'rgba(0, 0, 0, 0.55)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  zIndex: 1000,
  padding: 24,
}

const modalStyle: React.CSSProperties = {
  width: 'min(640px, 100%)',
  maxHeight: '90vh',
  overflow: 'auto',
  backgroundColor: '#ffffff',
  borderRadius: 10,
  border: '1px solid #e5e5e5',
  padding: 16,
  boxSizing: 'border-box',
}


function normalizeImageMime(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return (raw.split(';')[0] ?? '').trim().toLowerCase()
}

/**
 * 附件预览 URL 白名单：
 * - 仅同源 `/api/cats/...` 路径（拒绝 `..`/反斜杠/空白/编码穿越/双斜杠）；
 * - 或 `data:image/(png|jpeg|webp|gif);base64,...`；
 * - `http(s)://`、`javascript:`、`data:image/svg+xml` 等一律返回 null。
 */
export function safePreviewUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (CONTROL_CHAR_PATTERN.test(raw)) return null
  const url = raw.trim()
  if (url.length === 0) return null
  if (CONTROL_CHAR_PATTERN.test(url)) return null
  // 拒绝双编码路径（%252e%252e 等）：解码一次后仍含 %25 即视为逃避单层穿越校验。
  if (/%25/i.test(url)) return null
  if (DATA_IMAGE_URL_PATTERN.test(url)) return url
  if (!url.startsWith('/api/cats/')) return null
  if (url.includes('//') || url.includes('\\') || /\s/.test(url)) return null
  if (!SAME_ORIGIN_CATS_PATH_PATTERN.test(url)) return null
  let decoded = url
  try {
    decoded = decodeURIComponent(url)
  } catch {
    return null
  }
  if (CONTROL_CHAR_PATTERN.test(decoded)) return null
  if (decoded.includes('\\') || /\s/.test(decoded) || decoded.includes('//')) return null
  if (/%25/i.test(decoded)) return null
  if (decoded.split('/').some(segment => segment === '..' || segment === '.')) return null
  return url
}

/** 只有安全图片 MIME + 安全 preview_url 才允许进入 <img> 预览。 */
export function safeAttachmentPreview(attachment: CatAttachment): string | null {
  if (!attachment || typeof attachment !== 'object') return null
  const mime = normalizeImageMime(attachment.mime_type)
  if (!ALLOWED_IMAGE_MIMES.has(mime)) return null
  return safePreviewUrl(attachment.preview_url)
}

/** Adapter: keeps R-1 redacted raw-value fallback for malformed size_bytes, delegates valid numbers to shared formatBytes. */
function formatAttachmentBytes(raw: unknown): string {
  if (typeof raw !== 'number' || normalizeBytes(raw) === null) {
    return `${redactFailureMessage(String(raw ?? '?'))} B`
  }
  return formatBytesShared(raw)
}

function factText(fact: unknown): string {
  if (typeof fact === 'string') return fact
  if (fact && typeof fact === 'object') {
    const rec = fact as Record<string, unknown>
    const candidate = rec.text ?? rec.content ?? rec.summary
    if (typeof candidate === 'string') return candidate
    const sourceRef = rec.source_ref
    if (typeof sourceRef === 'string' && sourceRef.length > 0) return sourceRef
    const id = rec.fact_id ?? rec.id
    if (typeof id === 'string') return id
  }
  if (fact === null || fact === undefined) return ''
  return String(fact)
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function soulFileFromResponse(res: CatsMemoryResponse): { text?: unknown; version?: unknown } | undefined {
  const files = res && typeof res === 'object' ? (res as { files?: unknown }).files : undefined
  if (!files || typeof files !== 'object') return undefined
  const soulFile = (files as Record<string, unknown>)['SOUL.md']
  if (!soulFile || typeof soulFile !== 'object') return undefined
  return soulFile as { text?: unknown; version?: unknown }
}

function soulVersionFromResponse(res: CatsMemoryResponse): number {
  const soulFile = soulFileFromResponse(res)
  // R-3：仅接受非负整数版本（Number.isInteger），float / 负数 / 字符串等畸形值一律降级为 0。
  if (soulFile && isNonNegativeInteger(soulFile.version)) {
    return soulFile.version
  }
  return 0
}

function soulTextFromResponse(res: CatsMemoryResponse): string {
  if (res && typeof res.soul === 'string') return res.soul
  const files = res && typeof res === 'object' ? res.files : undefined
  if (files && typeof files === 'object') {
    const soulFile = (files as Record<string, { text?: unknown } | undefined>)['SOUL.md']
    if (soulFile && typeof soulFile.text === 'string') return soulFile.text
  }
  return ''
}

function memoryTextFromResponse(res: CatsMemoryResponse): string {
  if (res && typeof res.memory === 'string') return res.memory
  const files = res && typeof res === 'object' ? res.files : undefined
  if (files && typeof files === 'object') {
    const memoryFile = (files as Record<string, { text?: unknown } | undefined>)['MEMORY.md']
    if (memoryFile && typeof memoryFile.text === 'string') return memoryFile.text
  }
  return ''
}

/** P2-2：Memory 响应 files 只保留脱敏后的 text 与 version，绝不把未脱敏原文保留进 React state。 */
export function sanitizeMemoryFiles(files: unknown): Record<string, CatsMemoryFile> {
  const out: Record<string, CatsMemoryFile> = {}
  if (!files || typeof files !== 'object') return out
  for (const [name, file] of Object.entries(files as Record<string, unknown>)) {
    const rec = file && typeof file === 'object' ? (file as { text?: unknown; version?: unknown }) : null
    if (!rec) continue
    out[name] = {
      text: redactFailureMessage(typeof rec.text === 'string' ? rec.text : ''),
      version:
        typeof rec.version === 'number' && Number.isFinite(rec.version) && rec.version >= 0 ? rec.version : 0,
    }
  }
  return out
}

function isMemoryConflict(err: unknown): boolean {
  if (!(err instanceof CatsApiError)) return false
  return (
    err.status === 409 ||
    err.code === 'memory_version_conflict' ||
    err.code === 'memory_changed'
  )
}

interface PreviewState {
  attachment: CatAttachment
  url: string | null
  loading: boolean
  error: string | null
}

export function CatHomeActivityPanel({ catId }: CatHomeActivityPanelProps) {
  const t = useCatsText()
  const [activity, setActivity] = useState<CatActivityResponse | null>(null)
  const [activityLoading, setActivityLoading] = useState(true)
  const [activityError, setActivityError] = useState<string | null>(null)

  const [memory, setMemory] = useState<CatsMemoryResponse | null>(null)
  const [memoryLoaded, setMemoryLoaded] = useState(false)
  const [memoryLoading, setMemoryLoading] = useState(true)
  const [memoryError, setMemoryError] = useState<string | null>(null)
  const [soulText, setSoulText] = useState('')
  const [soulVersion, setSoulVersion] = useState(0)
  const [reason, setReason] = useState('')
  const [soulSaving, setSoulSaving] = useState(false)
  const [soulError, setSoulError] = useState<string | null>(null)
  const [soulConflict, setSoulConflict] = useState<string | null>(null)
  const [soulNotice, setSoulNotice] = useState<string | null>(null)

  const [preview, setPreview] = useState<PreviewState | null>(null)

  // 同步 useRef 锁：同一 tick 连点只允许一次在途请求。
  const activityLockRef = useRef(false)
  const memoryLockRef = useRef(false)
  const soulSaveLockRef = useRef(false)
  // 受管 blob: object URL 与预览请求序号：关闭/卸载/切附件时必须 revoke，过期响应必须丢弃并释放。
  const objectUrlRef = useRef<string | null>(null)
  const previewRequestRef = useRef(0)

  const revokeObjectUrl = useCallback(() => {
    if (objectUrlRef.current) {
      try {
        URL.revokeObjectURL(objectUrlRef.current)
      } catch {
        // revoke 失败不影响 UI 状态收敛
      }
      objectUrlRef.current = null
    }
  }, [])

  const closePreview = useCallback(() => {
    previewRequestRef.current += 1
    revokeObjectUrl()
    setPreview(null)
  }, [revokeObjectUrl])

  // 组件卸载：作废在途预览请求并释放 object URL，杜绝内存泄漏。
  useEffect(() => {
    return () => {
      previewRequestRef.current += 1
      if (objectUrlRef.current) {
        try {
          URL.revokeObjectURL(objectUrlRef.current)
        } catch {
          // ignore
        }
        objectUrlRef.current = null
      }
    }
  }, [])

  const loadActivity = useCallback(async () => {
    if (activityLockRef.current) return
    activityLockRef.current = true
    setActivityLoading(true)
    setActivityError(null)
    closePreview()
    try {
      const res = await catsApi.getCatActivity(catId)
      const runs = Array.isArray(res?.runs) ? res.runs : []
      const auditEvents = Array.isArray(res?.audit_events) ? res.audit_events : []
      setActivity({
        cat_id: typeof res?.cat_id === 'string' && res.cat_id.length > 0 ? res.cat_id : catId,
        runs,
        audit_events: auditEvents,
      })
    } catch (err) {
      setActivityError(formatCatsError(err, t))
    } finally {
      activityLockRef.current = false
      setActivityLoading(false)
    }
  }, [catId, closePreview, t])

  const applyMemory = useCallback((res: CatsMemoryResponse): boolean => {
    // R-3 畸形 200 兜底：仅当 files['SOUL.md'] 存在且 version 为非负整数时才解除门控并置 memoryLoaded = true。
    const soulFile = soulFileFromResponse(res)
    if (!soulFile || !isNonNegativeInteger(soulFile.version)) {
      setMemoryLoaded(false)
      setMemory(null)
      setSoulText('')
      setSoulVersion(0)
      setMemoryError(
        redactFailureMessage(
          t('Malformed memory response: SOUL.md metadata is missing or its version is not a non-negative integer.')
        )
      )
      return false
    }
    const rawSoul = soulTextFromResponse(res)
    const rawMemory = memoryTextFromResponse(res)
    const version = soulVersionFromResponse(res)
    // P2-2：React state 绝不保留 res.files 未脱敏原文（text 二次脱敏，仅保留 version 元数据）。
    const sanitizedFiles = sanitizeMemoryFiles(res && typeof res === 'object' ? res.files : undefined)
    // 展示/编辑前再次客户端脱敏（服务端已脱敏，双重兜底绝不在界面回显凭证）。
    setSoulText(redactFailureMessage(rawSoul))
    setSoulVersion(version)
    setMemory({
      soul: redactFailureMessage(rawSoul),
      memory: redactFailureMessage(rawMemory),
      files: sanitizedFiles,
      facts: Array.isArray(res?.facts) ? res.facts : [],
    })
    setMemoryLoaded(true)
    return true
  }, [t])

  const loadMemory = useCallback(async () => {
    // P2-1：在途保存期间禁止 ReLoad 重入；同步锁拦截同 tick 连点。
    if (memoryLockRef.current || soulSaveLockRef.current) return
    memoryLockRef.current = true
    // P1-1 fail-closed：刷新期间/失败后一律视为未加载，禁止无 CAS 覆盖 SOUL.md。
    setMemoryLoaded(false)
    setMemoryLoading(true)
    setMemoryError(null)
    try {
      const res = await catsApi.getCatsMemory()
      // 畸形 200：applyMemory 已保持门控关闭并设置脱敏错误，跳过后续状态清理。
      if (!applyMemory(res)) return
      // 成功拉取最新版本后清除冲突态（Reload 恢复路径）。
      setSoulConflict(null)
      setSoulError(null)
    } catch (err) {
      setMemoryError(formatCatsError(err, t))
    } finally {
      memoryLockRef.current = false
      setMemoryLoading(false)
    }
  }, [applyMemory, t])

  useEffect(() => {
    void loadActivity()
    void loadMemory()
  }, [loadActivity, loadMemory])

  const handleSaveSoul = async () => {
    // P1-1：未成功加载 Memory 前禁止提交（避免 expected_version 缺省被后端解释为覆盖当前版本）；
    // P2-7：409 冲突未 Reload 前禁止继续提交；同步锁拦截同 tick 连点。
    // R-2：与 loadMemory 对称，memory 在途刷新期间禁止提交；同步锁拦截同 tick 连点。
    if (soulSaveLockRef.current || memoryLockRef.current || memoryLoading || !memoryLoaded || Boolean(soulConflict)) return
    soulSaveLockRef.current = true
    setSoulSaving(true)
    setSoulError(null)
    setSoulNotice(null)
    setSoulConflict(null)
    try {
      const payload: WriteSoulInput = { text: soulText }
      // 既有文件才携带 CAS 期望版本；仅 memoryLoaded 且 version 0 的新建文件省略。
      if (soulVersion >= 1) payload.expected_version = soulVersion
      const trimmedReason = reason.trim()
      if (trimmedReason.length > 0) payload.reason = trimmedReason
      const res = await catsApi.writeSoul(payload)
      const nextVersion =
        typeof res?.version === 'number' && Number.isFinite(res.version)
          ? res.version
          : typeof res?.soul?.version === 'number' && Number.isFinite(res.soul.version)
            ? res.soul.version
            : soulVersion + 1
      setSoulVersion(nextVersion)
      setSoulNotice(t('Saved SOUL.md · version {version}', { version: nextVersion }))
    } catch (err) {
      if (isMemoryConflict(err)) {
        // 409 冲突：绝不用旧版本覆盖，明确提示并引导 Reload 最新版本。
        setSoulConflict(
          redactFailureMessage(err instanceof CatsApiError ? `${err.code}: ${err.message} (HTTP ${err.status})` : formatCatsError(err, t))
        )
      } else {
        setSoulError(formatCatsError(err, t))
      }
    } finally {
      soulSaveLockRef.current = false
      setSoulSaving(false)
    }
  }

  const openAttachmentPreview = useCallback(
    async (attachment: CatAttachment, safeUrl: string) => {
      // 作废旧请求并释放上一份 object URL
      const requestId = previewRequestRef.current + 1
      previewRequestRef.current = requestId
      revokeObjectUrl()
      if (safeUrl.startsWith('data:')) {
        setPreview({ attachment, url: safeUrl, loading: false, error: null })
        return
      }
      // P1-2：/api/cats/... 走认证 fetch → 校验 blob.type → blob: object URL，绝不裸 <img src="/api/cats/...">。
      setPreview({ attachment, url: null, loading: true, error: null })
      try {
        const blobUrl = await fetchAuthorizedAttachmentBlobUrl(safeUrl)
        if (previewRequestRef.current !== requestId) {
          try {
            URL.revokeObjectURL(blobUrl)
          } catch {
            // ignore
          }
          return
        }
        objectUrlRef.current = blobUrl
        setPreview({ attachment, url: blobUrl, loading: false, error: null })
      } catch (err) {
        if (previewRequestRef.current !== requestId) return
        setPreview({ attachment, url: null, loading: false, error: formatCatsError(err, t) })
      }
    },
    [revokeObjectUrl, t]
  )

  const runs: CatActivityRun[] = activity?.runs ?? []
  const auditEvents: CatAuditEvent[] = activity?.audit_events ?? []
  const facts: unknown[] = memory?.facts ?? []
  const memoryText = memory?.memory ?? ''

  return (
    <div
      data-testid="cat-home-activity-panel"
      style={{ maxWidth: 780, display: 'flex', flexDirection: 'column', gap: 14 }}
    >
      {/* ================= Batch N3: Explicit Handoff Work Ledger ================= */}
      <CatItemsPanel catId={catId} />

      {/* ================= Activity & Audit History ================= */}
      <section style={cardStyle} aria-label={t('Activity and audit history')}>
        <div style={sectionHeaderStyle}>
          <History size={14} style={{ color: '#404040' }} />
          <span style={sectionTitleStyle}>{t('Activity & Audit History')}</span>
          <button
            type="button"
            data-testid="activity-refresh"
            onClick={() => void loadActivity()}
            disabled={activityLoading}
            style={{ ...quietButtonStyle, marginLeft: 'auto' }}
          >
            <RefreshCw size={12} />
            {t('Refresh')}
          </button>
        </div>

        {activityError && (
          <div data-testid="activity-error" role="alert" style={{ ...errorBannerStyle, marginTop: 0, marginBottom: 10 }}>
            {activityError}
          </div>
        )}

        {activityLoading && !activity && (
          <div data-testid="activity-loading" style={{ fontSize: 12, color: '#737373' }}>
            {t('Loading activity…')}
          </div>
        )}

        <div style={miniHeaderStyle}>{t('Runs')}</div>
        <div data-testid="activity-runs">
          {runs.length === 0 && !activityLoading && !activityError && (
            <div data-testid="runs-empty" style={{ fontSize: 12, color: '#737373' }}>
              {t('No runs recorded yet.')}
            </div>
          )}
          {runs.map((run, runIndex) => {
            const runIdText = redactFailureMessage(typeof run.run_id === 'string' ? run.run_id : '')
            const runKey = runIdText.length > 0 ? runIdText : `run-${runIndex}`
            const attachments = Array.isArray(run.attachments) ? run.attachments : []
            // R-1：status / mode / created_at / finished_at 统一脱敏后渲染。
            const statusText = redactFailureMessage(String(run.status ?? ''))
            const modeText = redactFailureMessage(String(run.mode ?? ''))
            const runCreatedAtText = redactFailureMessage(String(run.created_at ?? ''))
            const runFinishedAtText = redactFailureMessage(String(run.finished_at ?? ''))
            return (
              <div key={runKey} data-testid={`activity-run-${runKey}`} style={rowCardStyle}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontFamily: MONO_FONT, fontSize: 12, color: '#1a1a1a', wordBreak: 'break-all' }}>
                    {runIdText.length > 0 ? runIdText : t('(unknown run)')}
                  </span>
                  <span style={badgeStyle}>{statusText}</span>
                  {run.mode && <span style={badgeStyle}>{modeText}</span>}
                  <span style={{ fontSize: 11, color: '#a3a3a3', marginLeft: 'auto' }}>{runCreatedAtText}</span>
                </div>
                {typeof run.prompt_preview === 'string' && run.prompt_preview.length > 0 && (
                  <div data-testid={`run-prompt-${runKey}`} style={{ fontSize: 12, color: '#404040', marginTop: 5, wordBreak: 'break-word' }}>
                    <span style={{ color: '#a3a3a3' }}>{t('prompt: ')}</span>
                    {redactFailureMessage(run.prompt_preview)}
                  </div>
                )}
                {typeof run.error_message === 'string' && run.error_message.length > 0 && (
                  <div data-testid={`run-error-${runKey}`} style={{ fontSize: 12, color: '#b91c1c', marginTop: 5, wordBreak: 'break-word' }}>
                    <span style={{ color: '#a3a3a3' }}>{t('error: ')}</span>
                    {redactFailureMessage(run.error_message)}
                  </div>
                )}
                {run.finished_at && (
                  <div style={{ fontSize: 11, color: '#a3a3a3', marginTop: 4 }}>{t('finished {time}', { time: runFinishedAtText })}</div>
                )}
                {attachments.length > 0 && (
                  <div data-testid={`run-attachments-${runKey}`} style={{ marginTop: 6 }}>
                    {attachments.map((attachment, attachmentIndex) => {
                      const rawAttachmentKey =
                        attachment && typeof attachment.attachment_id === 'string' && attachment.attachment_id.length > 0
                          ? attachment.attachment_id
                          : `att-${attachmentIndex}`
                      const attachmentKey = redactFailureMessage(rawAttachmentKey)
                      const rawFilename =
                        attachment && typeof attachment.filename === 'string' && attachment.filename.length > 0
                          ? attachment.filename
                          : t('(unnamed attachment)')
                      const filename = redactFailureMessage(rawFilename)
                      const mime =
                        attachment && typeof attachment.mime_type === 'string'
                          ? redactFailureMessage(attachment.mime_type)
                          : t('unknown')
                      const size = attachment && typeof attachment.size_bytes === 'number' ? attachment.size_bytes : 0
                      const safeUrl = safeAttachmentPreview(attachment)
                      if (safeUrl) {
                        return (
                          <button
                            key={attachmentKey}
                            type="button"
                            data-testid={`attachment-open-${attachmentKey}`}
                            onClick={() => void openAttachmentPreview(attachment, safeUrl)}
                            style={attachmentButtonStyle}
                          >
                            <ImageIcon size={12} />
                            {filename} · {mime} · {formatAttachmentBytes(size)}
                          </button>
                        )
                      }
                      return (
                        <span key={attachmentKey} data-testid={`attachment-blocked-${attachmentKey}`} style={blockedAttachmentStyle}>
                          <AlertTriangle size={12} />
                          <span>{filename}</span>
                          <span>{mime}</span>
                          <span>{t('Preview blocked (unsafe type/url)')}</span>
                        </span>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        <div style={{ ...miniHeaderStyle, marginTop: 12 }}>{t('Audit events')}</div>
        <div data-testid="audit-events">
          {auditEvents.length === 0 && !activityLoading && !activityError && (
            <div data-testid="audit-events-empty" style={{ fontSize: 12, color: '#737373' }}>
              {t('No audit events yet.')}
            </div>
          )}
          {auditEvents.map((ev, evIndex) => {
            const rawEvKey = typeof ev.event_id === 'string' && ev.event_id.length > 0 ? ev.event_id : `evt-${evIndex}`
            const evKey = redactFailureMessage(rawEvKey)
            const eventTypeText = redactFailureMessage(typeof ev.event_type === 'string' ? ev.event_type : '')
            const actorText = redactFailureMessage(typeof ev.actor === 'string' && ev.actor.length > 0 ? ev.actor : t('system'))
            // R-1：ev.created_at 统一脱敏后渲染。
            const evCreatedAtText = redactFailureMessage(String(ev.created_at ?? ''))
            return (
              <div key={evKey} data-testid={`audit-event-${evKey}`} style={rowCardStyle}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontFamily: MONO_FONT, fontSize: 12, color: '#1a1a1a' }}>{eventTypeText}</span>
                  <span style={badgeStyle}>{actorText.length > 0 ? actorText : t('system')}</span>
                  <span style={{ fontSize: 11, color: '#a3a3a3', marginLeft: 'auto' }}>{evCreatedAtText}</span>
                </div>
                <div style={{ fontSize: 12, color: '#404040', marginTop: 5, wordBreak: 'break-word' }}>
                  {redactFailureMessage(typeof ev.summary === 'string' ? ev.summary : '')}
                </div>
              </div>
            )
          })}
        </div>
      </section>

      {/* ================= Memory & SOUL.md ================= */}
      <section style={cardStyle} aria-label={t('Memory and SOUL.md editor')}>
        <div style={sectionHeaderStyle}>
          <span style={sectionTitleStyle}>{t('Memory & SOUL.md')}</span>
          <span data-testid="soul-version-badge" style={badgeStyle}>
            {t('version {version}', { version: soulVersion })}
          </span>
          <button
            type="button"
            data-testid="memory-refresh"
            onClick={() => void loadMemory()}
            disabled={memoryLoading || soulSaving}
            style={{ ...quietButtonStyle, marginLeft: 'auto' }}
          >
            <RefreshCw size={12} />
            {t('Reload')}
          </button>
        </div>

        {memoryError && (
          <div data-testid="memory-error" role="alert" style={{ ...errorBannerStyle, marginTop: 0, marginBottom: 10 }}>
            {memoryError}
          </div>
        )}

        {memoryLoading && !memory && (
          <div data-testid="memory-loading" style={{ fontSize: 12, color: '#737373', marginBottom: 8 }}>
            {t('Loading memory…')}
          </div>
        )}

        {!memoryLoaded && (
          <div
            data-testid="memory-not-loaded"
            role="status"
            style={{
              marginBottom: 10,
              padding: '8px 12px',
              borderRadius: 8,
              border: '1px solid #fde68a',
              backgroundColor: '#fffbeb',
              fontSize: 12,
              color: '#92400e',
            }}
          >
            {t('Memory not loaded — reload before editing')}
          </div>
        )}

        <div style={miniHeaderStyle}>{t('MEMORY.md (redacted, read-only)')}</div>
        <pre data-testid="memory-view" style={readonlyBoxStyle}>
          {memory !== null
            ? memoryText.length > 0
              ? memoryText
              : t('(empty)')
            : memoryError
              ? t('(unavailable)')
              : t('(loading…)')}
        </pre>

        <div style={{ ...miniHeaderStyle, marginTop: 12 }}>{t('Facts')}</div>
        {facts.length === 0 ? (
          memoryLoaded && !memoryError ? (
            <div data-testid="facts-empty" style={{ fontSize: 12, color: '#737373' }}>
              {t('No facts recorded.')}
            </div>
          ) : null
        ) : (
          <ul data-testid="facts-list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {facts.map((fact, index) => (
              <li
                key={index}
                data-testid={`fact-${index}`}
                style={{ fontFamily: MONO_FONT, fontSize: 12, color: '#1a1a1a', padding: '2px 0', wordBreak: 'break-word' }}
              >
                {redactFailureMessage(factText(fact))}
              </li>
            ))}
          </ul>
        )}

        <div style={{ ...miniHeaderStyle, marginTop: 14 }}>{t('SOUL.md (Owner-confirmed CAS edit)')}</div>
        <label htmlFor="soul-editor-textarea" style={labelStyle}>
          {t('SOUL.md content')}
        </label>
        <textarea
          id="soul-editor-textarea"
          data-testid="soul-editor-textarea"
          value={soulText}
          onChange={e => setSoulText(e.target.value)}
          disabled={!memoryLoaded}
          readOnly={!memoryLoaded}
          rows={10}
          spellCheck={false}
          style={{
            ...fieldStyle,
            fontFamily: MONO_FONT,
            fontSize: 12,
            resize: 'vertical',
            lineHeight: 1.5,
            backgroundColor: memoryLoaded ? '#fff' : '#f5f5f5',
            color: memoryLoaded ? '#1a1a1a' : '#737373',
          }}
        />

        <div style={{ marginTop: 10 }}>
          <label htmlFor="soul-reason-input" style={labelStyle}>
            {t('Change reason (optional)')}
          </label>
          <input
            id="soul-reason-input"
            data-testid="soul-reason-input"
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder={t('e.g. Owner clarified tone guidelines')}
            style={fieldStyle}
          />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
          <button
            type="button"
            data-testid="soul-save-submit"
            onClick={() => void handleSaveSoul()}
            disabled={soulSaving || memoryLoading || !memoryLoaded || Boolean(soulConflict)}
            style={primaryButtonStyle}
          >
            {soulSaving ? t('Saving…') : t('Save SOUL.md')}
          </button>
          <span style={{ fontSize: 11, color: '#a3a3a3' }}>
            {t('CAS expected_version: ')}
            {!memoryLoaded
              ? t('unavailable (memory not loaded)')
              : soulVersion >= 1
                ? soulVersion
                : t('omitted (no existing version)')}
          </span>
        </div>

        {soulError && (
          <div data-testid="soul-error" role="alert" style={errorBannerStyle}>
            {soulError}
          </div>
        )}

        {soulConflict && (
          <div data-testid="soul-conflict-banner" role="alert" style={conflictBannerStyle}>
            <div style={{ flex: 1, minWidth: 220 }}>
              {t('409 SOUL.md version conflict: {detail}. Reload the latest SOUL.md before saving again.', {
                detail: soulConflict,
              })}
            </div>
            <button
              type="button"
              data-testid="soul-conflict-reload"
              onClick={() => void loadMemory()}
              disabled={memoryLoading || soulSaving}
              style={quietButtonStyle}
            >
              {t('Reload latest')}
            </button>
          </div>
        )}

        {soulNotice && (
          <div data-testid="soul-notice" role="status" style={noticeBannerStyle}>
            {soulNotice}
          </div>
        )}
      </section>

      {/* ================= Read-only attachment preview modal ================= */}
      {preview && (() => {
        const previewFilename = redactFailureMessage(
          typeof preview.attachment.filename === 'string' && preview.attachment.filename.length > 0
            ? preview.attachment.filename
            : t('(unnamed attachment)')
        )
        const previewAttachmentId = redactFailureMessage(
          typeof preview.attachment.attachment_id === 'string' ? preview.attachment.attachment_id : ''
        )
        const previewMime = redactFailureMessage(
          typeof preview.attachment.mime_type === 'string' ? preview.attachment.mime_type : t('unknown')
        )
        // R-1：弹窗里的原始 size_bytes 文本同样必须脱敏。
        const previewSizeBytesText = redactFailureMessage(String(preview.attachment.size_bytes))
        return (
          <div style={overlayStyle} onClick={() => closePreview()}>
            <div
              data-testid="attachment-preview-modal"
              role="dialog"
              aria-modal="true"
              aria-label={t('Attachment preview: {filename}', { filename: previewFilename })}
              style={modalStyle}
              onClick={e => e.stopPropagation()}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <ImageIcon size={14} style={{ color: '#404040' }} />
                <span style={{ fontSize: 13, fontWeight: 600, color: '#1a1a1a', wordBreak: 'break-all' }}>
                  {previewFilename}
                </span>
                <span style={badgeStyle}>{t('read-only preview')}</span>
                <button
                  type="button"
                  data-testid="attachment-preview-close"
                  onClick={() => closePreview()}
                  aria-label={t('Close preview')}
                  style={{ ...quietButtonStyle, marginLeft: 'auto' }}
                >
                  <X size={12} />
                  {t('Close')}
                </button>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: '#111111',
                  borderRadius: 8,
                  padding: 12,
                  minHeight: 120,
                }}
              >
                {preview.loading ? (
                  <div data-testid="attachment-preview-loading" style={{ fontSize: 12, color: '#e5e5e5' }}>
                    {t('Loading secure preview…')}
                  </div>
                ) : preview.error ? (
                  <div
                    data-testid="attachment-preview-error"
                    role="alert"
                    style={{ fontSize: 12, color: '#fecaca', textAlign: 'center', wordBreak: 'break-word', padding: 8 }}
                  >
                    {preview.error}
                  </div>
                ) : preview.url ? (
                  <img
                    data-testid="attachment-preview-image"
                    src={preview.url}
                    alt={previewFilename}
                    style={{ maxWidth: '100%', maxHeight: 360, objectFit: 'contain', display: 'block' }}
                  />
                ) : (
                  <div data-testid="attachment-preview-error" role="alert" style={{ fontSize: 12, color: '#fecaca' }}>
                    {t('Preview unavailable')}
                  </div>
                )}
              </div>
              <div style={{ marginTop: 10, fontSize: 12, color: '#525252', lineHeight: 1.7, wordBreak: 'break-all' }}>
                <div>
                  attachment_id: <span style={{ fontFamily: MONO_FONT }}>{previewAttachmentId}</span>
                </div>
                <div>
                  mime_type: <span style={{ fontFamily: MONO_FONT }}>{previewMime}</span>
                </div>
                <div>
                  size: <span style={{ fontFamily: MONO_FONT }}>{formatAttachmentBytes(preview.attachment.size_bytes)}</span> (
                  {t('{bytes} bytes', { bytes: previewSizeBytesText })})
                </div>
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
