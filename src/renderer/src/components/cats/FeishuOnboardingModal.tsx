import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, Copy, ExternalLink, Loader2, MessageSquare, X } from 'lucide-react'
import {
  catsApi,
  type CatConnectorRecord,
  type FeishuQrStartResponse,
  type FeishuRegion,
} from '../../services/catsApi'
import { formatCatsError } from './errors'
import { useCatsText } from '../../i18n/cats'
import { encodeQr, qrSvgPath } from '../../utils/qrSvg'

export interface FeishuOnboardingModalProps {
  catId: string
  catName: string
  onClose: () => void
  /** Called whenever the connector is created/updated (QR completed or manual save). */
  onSaved: (connector: CatConnectorRecord) => void
  /** Called when the user clicks 完成 on the success step; parent may open the detail view. */
  onFinished?: (connector: CatConnectorRecord | null) => void
}

type Step = 1 | 2 | 3 | 4
type QrStatus =
  | 'idle'
  | 'starting'
  | 'pending'
  | 'denied'
  | 'expired'
  | 'domain_switched'
  | 'completed'
  | 'error'

const FEISHU_APP_ID_RE = /^cli_[0-9a-fA-F]{16}$/


function getClipboard(): Clipboard | null {
  try {
    return typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : null
  } catch {
    return null
  }
}

export function FeishuOnboardingModal({
  catId,
  catName,
  onClose,
  onSaved,
  onFinished,
}: FeishuOnboardingModalProps) {
  const t = useCatsText()
  const [step, setStep] = useState<Step>(1)
  const [region, setRegion] = useState<FeishuRegion>('feishu')
  const [qrRun, setQrRun] = useState(0)
  const [session, setSession] = useState<FeishuQrStartResponse | null>(null)
  const [qrStatus, setQrStatus] = useState<QrStatus>('idle')
  const [qrMessage, setQrMessage] = useState<string | null>(null)
  const [suggestedRegion, setSuggestedRegion] = useState<FeishuRegion | null>(null)
  const [pollNonce, setPollNonce] = useState(0)
  const [savedConnector, setSavedConnector] = useState<CatConnectorRecord | null>(null)
  const [manualLabel, setManualLabel] = useState('')
  const [manualAppId, setManualAppId] = useState('')
  const [manualAppSecret, setManualAppSecret] = useState('')
  const [manualWebhookUrl, setManualWebhookUrl] = useState('')
  const [manualError, setManualError] = useState<string | null>(null)
  const [manualSaving, setManualSaving] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const sessionIdRef = useRef<string | null>(null)

  const serviceLabel = region === 'lark' ? t('Lark') : t('Feishu')
  const serviceOpenUrl =
    region === 'lark' ? 'https://open.larksuite.com/app' : 'https://open.feishu.cn/app'

  const cancelActiveSession = (notifyServer = true) => {
    const sid = sessionIdRef.current
    sessionIdRef.current = null
    if (sid && notifyServer) {
      void catsApi.cancelCatFeishuQr(catId, sid).catch(() => {})
    }
  }

  // Leaving step 2 or unmounting always cancels the server-side QR session.
  useEffect(() => {
    if (step !== 2) return
    let cancelled = false
    setSession(null)
    setQrStatus('starting')
    setQrMessage(null)
    setSuggestedRegion(null)
    setPollNonce(0)
    void catsApi
      .startCatFeishuQr(catId, region)
      .then(res => {
        if (cancelled) {
          if (res?.session_id) void catsApi.cancelCatFeishuQr(catId, res.session_id).catch(() => {})
          return
        }
        if (!res?.session_id || !res.verification_uri_complete) {
          setQrStatus('error')
          setQrMessage(t('QR session returned incomplete data. Retry or use manual setup.'))
          return
        }
        sessionIdRef.current = res.session_id
        setSession(res)
        setQrStatus('pending')
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setQrStatus('error')
          setQrMessage(formatCatsError(err, t))
        }
      })
    return () => {
      cancelled = true
      const sid = sessionIdRef.current
      sessionIdRef.current = null
      if (sid) void catsApi.cancelCatFeishuQr(catId, sid).catch(() => {})
    }
  }, [catId, step, region, qrRun, t])

  useEffect(() => {
    if (step !== 2 || !session || qrStatus !== 'pending') return
    let cancelled = false
    const delayMs = Math.max(50, Math.max(1, Number(session.interval_sec) || 5) * 1000)
    const timer = window.setTimeout(() => {
      void catsApi
        .pollCatFeishuQr(catId, session.session_id)
        .then(res => {
          if (cancelled) return
          if (res.status === 'pending') {
            const nextInterval = res.next_interval_sec ?? res.interval_sec
            if (nextInterval && nextInterval !== session.interval_sec) {
              setSession(prev => (prev ? { ...prev, interval_sec: nextInterval } : prev))
            }
            setPollNonce(n => n + 1)
            return
          }
          if (res.status === 'denied') {
            setQrStatus('denied')
            setQrMessage(res.error_description || t('Authorization was denied. Please scan again.'))
            return
          }
          if (res.status === 'expired') {
            setQrStatus('expired')
            setQrMessage(t('The QR code has expired. Please show a new one.'))
            return
          }
          if (res.status === 'domain_switched') {
            const nextRegion = res.suggested_region || res.region || 'lark'
            setSuggestedRegion(nextRegion)
            setQrStatus('domain_switched')
            setQrMessage(
              res.message ||
                t('This app belongs to {region}. Switch region and scan again.', {
                  region:
                    nextRegion === 'lark'
                      ? t('Lark (International)')
                      : t('Feishu (Mainland China)'),
                })
            )
            return
          }
          if (res.status === 'completed') {
            let saved = res.connector || null
            // R7: preserve probe result returned by QR poll alongside the saved connector so
            // the detail page can surface abnormal states (auth_error / pending_enable / pending_admin).
            if (
              saved &&
              (res.probe_status || typeof res.app_enabled === 'boolean' || res.group_msg_status)
            ) {
              const nextConfig: Record<string, unknown> = { ...(saved.config || {}) }
              if (res.probe_status) nextConfig.probe_status = res.probe_status
              if (typeof res.app_enabled === 'boolean') nextConfig.app_enabled = res.app_enabled
              if (res.group_msg_status) nextConfig.group_msg_status = res.group_msg_status
              saved = { ...saved, config: nextConfig }
            }
            sessionIdRef.current = null
            setQrStatus('completed')
            if (saved) {
              setSavedConnector(saved)
              setRegion(
                saved.config?.region === 'lark' ? 'lark' : saved.config?.region === 'feishu' ? 'feishu' : region
              )
              onSaved(saved)
            }
            setStep(3)
            return
          }
          setQrStatus('error')
          setQrMessage(
            res.message || res.error_description || res.error || t('QR connection failed')
          )
        })
        .catch((err: unknown) => {
          if (cancelled) return
          // Transient failure: keep polling and show inline error.
          setQrMessage(formatCatsError(err, t))
          setPollNonce(n => n + 1)
        })
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [catId, step, session, qrStatus, pollNonce, onSaved, region, t])

  useEffect(() => {
    return () => {
      const sid = sessionIdRef.current
      sessionIdRef.current = null
      if (sid) void catsApi.cancelCatFeishuQr(catId, sid).catch(() => {})
    }
  }, [catId])

  const qrMatrix = useMemo(() => {
    if (step !== 2 || qrStatus !== 'pending' || !session?.verification_uri_complete) return null
    try {
      return encodeQr(session.verification_uri_complete)
    } catch {
      return null
    }
  }, [step, qrStatus, session?.verification_uri_complete])

  const restartQr = (nextRegion: FeishuRegion = region) => {
    cancelActiveSession()
    setSession(null)
    setQrStatus('starting')
    setQrMessage(null)
    setSuggestedRegion(null)
    setPollNonce(0)
    setRegion(nextRegion)
    setQrRun(n => n + 1)
  }

  const copyText = async (text: string, key: string) => {
    try {
      const clipboard = getClipboard()
      if (clipboard?.writeText) {
        await clipboard.writeText(text)
        setCopied(key)
        return
      }
    } catch {
      // fall through to legacy copy fallback
    }
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      document.execCommand('copy')
      document.body.removeChild(area)
      setCopied(key)
    } catch {
      setCopied(null)
    }
  }

  const sampleQuestion = t('@{catName} summarize key messages from today for me', { catName })

  const handleManualSave = async () => {
    setManualError(null)
    const webhookUrl = manualWebhookUrl.trim()
    const appId = manualAppId.trim()
    const appSecret = manualAppSecret.trim()
    if (!webhookUrl) {
      if (!appId || !appSecret) {
        setManualError(t('Please fill in App ID and App Secret, or a Webhook URL'))
        return
      }
      if (!FEISHU_APP_ID_RE.test(appId)) {
        setManualError(t('App ID must start with cli_ followed by 16 hexadecimal characters'))
        return
      }
    } else if (!/^https?:\/\//i.test(webhookUrl)) {
      setManualError(t('Webhook URL must be an http(s) link'))
      return
    }
    const label = manualLabel.trim() || (webhookUrl ? t('Feishu bot') : serviceLabel)
    setManualSaving(true)
    try {
      const res = await catsApi.upsertCatConnector(catId, {
        connector_type: 'feishu',
        label,
        enabled: true,
        config: {
          ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
          ...(appId ? { app_id: appId } : {}),
          ...(appSecret ? { app_secret: appSecret } : {}),
        },
      })
      const saved = res?.connector || null
      if (saved) {
        setSavedConnector(saved)
        onSaved(saved)
      }
      setStep(3)
    } catch (err) {
      setManualError(formatCatsError(err, t))
    } finally {
      setManualSaving(false)
    }
  }

  const handleDone = () => {
    onFinished?.(savedConnector)
    onClose()
  }

  const handleStep1Manual = () => {
    cancelActiveSession()
    setStep(4)
  }

  const accessSummary = (() => {
    const config = savedConnector?.config || {}
    const owner = String(config.owner_name || config.owner_open_id || '').trim()
    const members = Array.isArray(config.allow_members) ? config.allow_members : []
    if (!owner && members.length === 0) {
      return t('Only the owner can ask questions (add people or groups on the connector detail page)')
    }
    return owner
      ? t('Owner: {owner} · {n} allowed people/groups can ask questions', {
          owner,
          n: members.length,
        })
      : t('Owner only · {n} allowed people/groups can ask questions', { n: members.length })
  })()

  return (
    <div
      data-testid="feishu-onboarding-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('Connect {catName} to Feishu', { catName })}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[1px]"
    >
      <div className="w-[440px] max-w-[92vw] max-h-[86vh] overflow-y-auto rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#171613] shadow-2xl p-4">
        <div className="flex items-center gap-2 mb-4">
          {step === 4 && (
            <button
              type="button"
              data-testid="feishu-onboarding-back"
              aria-label={t('Back')}
              className="p-1 rounded-md text-neutral-400 hover:bg-neutral-100 dark:hover:bg-white/5"
              onClick={() => setStep(1)}
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
          <div className="w-7 h-7 rounded-lg bg-neutral-100 dark:bg-neutral-800 flex items-center justify-center shrink-0">
            <MessageSquare className="w-3.5 h-3.5 text-neutral-500" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-neutral-900 dark:text-neutral-100 truncate">
              {step === 1
                ? t('Connect {catName} to Feishu', { catName })
                : step === 2
                  ? t('Scan to connect {service}', { service: serviceLabel })
                  : step === 3
                    ? t('{catName} connected to {service}', { catName, service: serviceLabel })
                    : t('Set up Feishu manually')}
            </div>
            <div className="text-[11px] text-neutral-500">
              {t('Step {step} / 4', { step })}
            </div>
          </div>
          <button
            type="button"
            data-testid="feishu-onboarding-close"
            aria-label={t('Close')}
            className="p-1 rounded-md text-neutral-400 hover:bg-neutral-100 dark:hover:bg-white/5"
            onClick={onClose}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {step === 1 && (
          <div data-testid="feishu-onboarding-step1" className="space-y-4">
            <div className="text-xs leading-5 text-neutral-500 dark:text-neutral-400">
              {t(
                'Choose the app region, then show the QR code and scan it with {service} on your phone. Direct official connection; no third-party cloud.',
                { service: serviceLabel }
              )}
            </div>
            <div className="space-y-2" role="radiogroup" aria-label={t('Service region')}>
              <button
                type="button"
                role="radio"
                aria-checked={region === 'feishu'}
                data-testid="feishu-region-feishu"
                className={`w-full flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left ${
                  region === 'feishu'
                    ? 'border-neutral-900 dark:border-neutral-200 bg-neutral-50 dark:bg-white/5'
                    : 'border-neutral-200 dark:border-neutral-800 hover:bg-neutral-50 dark:hover:bg-white/5'
                }`}
                onClick={() => setRegion('feishu')}
              >
                <span
                  className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                    region === 'feishu' ? 'border-neutral-900 dark:border-neutral-200' : 'border-neutral-300'
                  }`}
                >
                  {region === 'feishu' && <span className="w-1.5 h-1.5 rounded-full bg-neutral-900 dark:bg-neutral-200" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-neutral-800 dark:text-neutral-200">
                    {t('Feishu (Mainland China)')}
                  </span>
                  <span className="block text-[11px] text-neutral-500">accounts.feishu.cn / open.feishu.cn</span>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={region === 'lark'}
                data-testid="feishu-region-lark"
                className={`w-full flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left ${
                  region === 'lark'
                    ? 'border-neutral-900 dark:border-neutral-200 bg-neutral-50 dark:bg-white/5'
                    : 'border-neutral-200 dark:border-neutral-800 hover:bg-neutral-50 dark:hover:bg-white/5'
                }`}
                onClick={() => setRegion('lark')}
              >
                <span
                  className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                    region === 'lark' ? 'border-neutral-900 dark:border-neutral-200' : 'border-neutral-300'
                  }`}
                >
                  {region === 'lark' && <span className="w-1.5 h-1.5 rounded-full bg-neutral-900 dark:bg-neutral-200" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-neutral-800 dark:text-neutral-200">
                    {t('Lark')}
                  </span>
                  <span className="block text-[11px] text-neutral-500">accounts.larksuite.com / open.larksuite.com</span>
                </span>
              </button>
            </div>
            <div className="flex items-center justify-between gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-800">
              <button
                type="button"
                data-testid="feishu-manual-mode"
                className="text-[11px] text-neutral-500 underline hover:text-neutral-700 dark:hover:text-neutral-300"
                onClick={handleStep1Manual}
              >
                {t('Manual setup')}
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="feishu-onboarding-cancel"
                  className="rounded-lg border border-neutral-200 dark:border-neutral-700 px-2.5 py-1.5 text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                  onClick={onClose}
                >
                  {t('Close')}
                </button>
                <button
                  type="button"
                  data-testid="feishu-show-qr"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 dark:bg-neutral-100 px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-900 hover:bg-neutral-800 disabled:opacity-50"
                  onClick={() => setStep(2)}
                >
                  {t('Show QR code')}
                </button>
              </div>
            </div>
          </div>
        )}

        {step === 2 && (
          <div data-testid="feishu-onboarding-step2" className="space-y-3">
            <div className="text-xs leading-5 text-neutral-500 dark:text-neutral-400">
              {t(
                'Scan the QR code below with {service} on your phone, then confirm the app creation and authorization on your phone.',
                { service: serviceLabel }
              )}
            </div>
            {(qrStatus === 'starting' || qrStatus === 'idle') && (
              <div
                data-testid="feishu-qr-starting"
                className="h-56 rounded-xl border border-dashed border-neutral-200 dark:border-neutral-700 flex flex-col items-center justify-center gap-2 text-xs text-neutral-500"
              >
                <Loader2 className="w-5 h-5 animate-spin" />
                {t('Generating QR code…')}
              </div>
            )}
            {qrStatus === 'pending' && (
              <>
                {qrMatrix ? (
                  <div
                    data-testid="feishu-qr"
                    className="mx-auto w-56 h-56 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white p-2"
                  >
                    <svg
                      data-testid="feishu-qr-svg"
                      role="img"
                      aria-label={t('{service} QR registration code', { service: serviceLabel })}
                      viewBox={`0 0 ${qrMatrix.size + 8} ${qrMatrix.size + 8}`}
                      className="w-full h-full block"
                      shapeRendering="crispEdges"
                    >
                      <rect width={qrMatrix.size + 8} height={qrMatrix.size + 8} fill="#ffffff" />
                      <path d={qrSvgPath(qrMatrix, 4)} fill="#000000" />
                    </svg>
                  </div>
                ) : (
                  <div
                    data-testid="feishu-qr-unavailable"
                    className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-700"
                  >
                    {t(
                      'This environment cannot render the QR code. Copy the link to open it in a browser, or use manual setup.'
                    )}
                  </div>
                )}
                <div
                  data-testid="feishu-qr-status"
                  className="flex items-center justify-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-300"
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  {t('Waiting for scan… checking every {seconds} seconds', {
                    seconds: session?.interval_sec ?? 5,
                  })}
                </div>
                {session?.verification_uri_complete && (
                  <div className="space-y-1.5">
                    <div
                      data-testid="feishu-qr-url"
                      className="rounded-md bg-neutral-50 dark:bg-white/5 px-2 py-1.5 text-[10px] leading-4 text-neutral-500 break-all max-h-16 overflow-y-auto"
                    >
                      {session.verification_uri_complete}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        data-testid="feishu-open-in-browser"
                        className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 dark:border-neutral-700 px-2 py-1 text-[11px] text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                        onClick={() =>
                          window.open(session.verification_uri_complete, '_blank', 'noopener,noreferrer')
                        }
                      >
                        <ExternalLink className="w-3 h-3" />
                        {t('Open in browser')}
                      </button>
                      <button
                        type="button"
                        data-testid="feishu-copy-link"
                        className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 dark:border-neutral-700 px-2 py-1 text-[11px] text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                        onClick={() => void copyText(session.verification_uri_complete, 'link')}
                      >
                        {copied === 'link' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                        {copied === 'link' ? t('Copied') : t('Copy link')}
                      </button>
                    </div>
                  </div>
                )}
                {qrMessage && (
                  <div
                    data-testid="feishu-qr-warning"
                    className="rounded-md bg-amber-50 px-2 py-1.5 text-[11px] text-amber-700 break-words"
                  >
                    {qrMessage}
                  </div>
                )}
              </>
            )}

            {qrStatus === 'domain_switched' && (
              <div
                data-testid="feishu-qr-domain-switched"
                className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 text-xs text-amber-800"
              >
                <div>{qrMessage || t('This app belongs to another region. Switch region and scan again.')}</div>
                <button
                  type="button"
                  data-testid="feishu-switch-region"
                  className="rounded-lg bg-neutral-900 dark:bg-neutral-100 px-2.5 py-1.5 text-xs font-medium text-white dark:text-neutral-900"
                  onClick={() => restartQr(suggestedRegion || 'lark')}
                >
                  {t('Switch to {region} and scan again', {
                    region: suggestedRegion === 'lark' ? t('Lark') : t('Feishu (Mainland China)'),
                  })}
                </button>
              </div>
            )}

            {(qrStatus === 'denied' || qrStatus === 'expired' || qrStatus === 'error') && (
              <div
                data-testid="feishu-qr-error"
                className="rounded-lg border border-red-200 bg-red-50 p-3 space-y-2 text-xs text-red-700"
              >
                <div>{qrMessage || t('QR connection failed')}</div>
                <button
                  type="button"
                  data-testid="feishu-qr-retry"
                  className="rounded-lg border border-red-200 bg-white px-2.5 py-1.5 text-xs text-red-700 hover:bg-red-50"
                  onClick={() => restartQr()}
                >
                  {t('Show a new QR code')}
                </button>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-800">
              <button
                type="button"
                data-testid="feishu-step2-manual-mode"
                className="text-[11px] text-neutral-500 underline hover:text-neutral-700 dark:hover:text-neutral-300"
                onClick={() => {
                  cancelActiveSession()
                  setStep(4)
                }}
              >
                {t('Manual setup')}
              </button>
              <button
                type="button"
                data-testid="feishu-step2-cancel"
                className="rounded-lg border border-neutral-200 dark:border-neutral-700 px-2.5 py-1.5 text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                onClick={onClose}
              >
                {t('Close')}
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div data-testid="feishu-onboarding-step3" className="space-y-4">
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 flex items-center gap-2 text-xs text-emerald-700">
              <Check className="w-4 h-4 shrink-0" />
              <span>{t('{catName} connected to {service}', { catName, service: serviceLabel })}</span>
            </div>
            <div className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-3 space-y-2">
              <div className="text-[11px] font-medium text-neutral-500">{t('Sample question')}</div>
              <div className="flex items-center gap-2">
                <code
                  data-testid="feishu-sample-question"
                  className="flex-1 rounded bg-neutral-50 dark:bg-white/5 px-2 py-1.5 text-[11px] text-neutral-700 dark:text-neutral-300 break-all"
                >
                  {sampleQuestion}
                </code>
                <button
                  type="button"
                  data-testid="feishu-copy-example"
                  className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 dark:border-neutral-700 px-2 py-1 text-[11px] text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                  onClick={() => void copyText(sampleQuestion, 'sample')}
                >
                  {copied === 'sample' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copied === 'sample' ? t('Copied') : t('Copy')}
                </button>
              </div>
            </div>
            <div className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-3 space-y-1">
              <div className="text-[11px] font-medium text-neutral-500">{t('Access permissions')}</div>
              <div data-testid="feishu-access-summary" className="text-xs text-neutral-700 dark:text-neutral-300">
                {accessSummary}
              </div>
              <div className="text-[10px] text-neutral-400">
                {t('Credentials are encrypted and stored locally')}
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-800">
              <button
                type="button"
                data-testid="feishu-step3-open"
                className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 dark:border-neutral-700 px-2.5 py-1.5 text-xs text-neutral-700 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                onClick={() => window.open(serviceOpenUrl, '_blank', 'noopener,noreferrer')}
              >
                <ExternalLink className="w-3 h-3" />
                {t('Open in {service}', { service: serviceLabel })}
              </button>
              <button
                type="button"
                data-testid="feishu-step3-done"
                className="rounded-lg bg-neutral-900 dark:bg-neutral-100 px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-900 hover:bg-neutral-800"
                onClick={handleDone}
              >
                {t('Done')}
              </button>
            </div>
          </div>
        )}

        {step === 4 && (
          <div data-testid="feishu-onboarding-step4" className="space-y-3">
            <div className="text-xs leading-5 text-neutral-500 dark:text-neutral-400">
              {t(
                'When the QR code is unavailable, manually enter the App ID / App Secret of the Feishu Open Platform app, or use a group bot Webhook URL.'
              )}
            </div>
            <div
              data-testid="feishu-manual-form"
              className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-3 space-y-2"
            >
              <div>
                <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-label">
                  {t('Name (optional)')}
                </label>
                <input
                  id="cat-connector-label"
                  data-testid="cat-connector-label"
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#11100d] px-2.5 py-1.5 text-xs text-neutral-900 dark:text-neutral-100 outline-none focus:border-neutral-400"
                  value={manualLabel}
                  onChange={e => setManualLabel(e.target.value)}
                  placeholder={t('e.g. Release notifications')}
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-app-id">
                  {t('App ID')}
                </label>
                <input
                  id="cat-connector-app-id"
                  data-testid="cat-connector-app-id"
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#11100d] px-2.5 py-1.5 text-xs text-neutral-900 dark:text-neutral-100 outline-none focus:border-neutral-400"
                  value={manualAppId}
                  onChange={e => setManualAppId(e.target.value)}
                  placeholder="cli_xxxxxxxxxxxxxxxx"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-app-secret">
                  {t('App Secret')}
                </label>
                <input
                  id="cat-connector-app-secret"
                  data-testid="cat-connector-app-secret"
                  type="password"
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#11100d] px-2.5 py-1.5 text-xs text-neutral-900 dark:text-neutral-100 outline-none focus:border-neutral-400"
                  value={manualAppSecret}
                  onChange={e => setManualAppSecret(e.target.value)}
                  placeholder={t('Only shown as a mask after saving')}
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-neutral-500 mb-1" htmlFor="cat-connector-webhook-url">
                  {t('Webhook URL (optional)')}
                </label>
                <input
                  id="cat-connector-webhook-url"
                  data-testid="cat-connector-webhook-url"
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#11100d] px-2.5 py-1.5 text-xs text-neutral-900 dark:text-neutral-100 outline-none focus:border-neutral-400"
                  value={manualWebhookUrl}
                  onChange={e => setManualWebhookUrl(e.target.value)}
                  placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                />
              </div>
              {manualError && (
                <div
                  data-testid="feishu-manual-error"
                  className="rounded-md bg-red-50 px-2 py-1.5 text-[11px] text-red-700 break-words"
                >
                  {manualError}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  data-testid="cat-connector-cancel"
                  className="rounded-lg border border-neutral-200 dark:border-neutral-700 px-2.5 py-1.5 text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                  disabled={manualSaving}
                  onClick={onClose}
                >
                  {t('Cancel')}
                </button>
                <button
                  type="button"
                  data-testid="cat-connector-save"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 dark:bg-neutral-100 px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-900 hover:bg-neutral-800 disabled:opacity-50"
                  disabled={manualSaving}
                  onClick={() => void handleManualSave()}
                >
                  {manualSaving && <Loader2 className="w-3 h-3 animate-spin" />}
                  {t('Save connector')}
                </button>
              </div>
            </div>
            <div className="text-[10px] leading-4 text-neutral-400">
              {t(
                'Required events: im.message.receive_v1, im.chat.member.bot.added_v1, im.chat.member.bot.deleted_v1; callback: card.action.trigger.'
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default FeishuOnboardingModal