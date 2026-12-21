import { useEffect, useState } from 'react'
import type { MailerConfig } from '../../../shared/types'
import { useI18n } from '../i18n'

const EMAIL_RE = /^\S+@\S+\.\S+$/

/** 任务弹窗内的 SMTP 配置面板：邮箱地址+授权码 → 保存并发送测试邮件（简化 UI 固定 QQ SMTP；其他服务商需手动编辑 mailer.json） */
export function MailerConfigPanel() {
  const { t } = useI18n()
  const [config, setConfig] = useState<MailerConfig | null>(null)
  const [editing, setEditing] = useState(false)
  const [email, setEmail] = useState('')
  const [authCode, setAuthCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const cfg = (await window.electronAPI?.getMailerConfig?.()) as MailerConfig | null | undefined
        if (!alive) return
        setConfig(cfg && typeof cfg === 'object' ? cfg : null)
        setEditing(!cfg)
      } catch {
        if (alive) setEditing(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  const canSave = EMAIL_RE.test(email.trim()) && (Boolean(config?.authCode) || authCode.trim().length > 0)

  function showResult(result?: { ok: boolean; error?: string }) {
    setMessage(
      result?.ok
        ? { ok: true, text: t.automationMailTestOk || '测试邮件已发送，请查收' }
        : { ok: false, text: `${t.automationMailTestFail || '发送失败'}：${result?.error || ''}` }
    )
  }

  async function saveAndTest() {
    if (!canSave || busy) return
    setBusy(true)
    setMessage(null)
    const next: MailerConfig = {
      host: 'smtp.qq.com',
      port: 465,
      secure: true,
      user: email.trim(),
      from: email.trim(),
      to: email.trim(),
      authCode: authCode.trim() || config?.authCode || '',
      enabled: true
    }
    const saved = await window.electronAPI?.saveMailerConfig?.(next)
    if (!saved) {
      showResult({ ok: false })
      setBusy(false)
      return
    }
    const result = (await window.electronAPI?.testMailerEmail?.()) as { ok: boolean; error?: string } | undefined
    setConfig(next)
    setEditing(false)
    setAuthCode('')
    setBusy(false)
    showResult(result)
  }

  async function sendTestOnly() {
    if (busy) return
    setBusy(true)
    setMessage(null)
    const result = (await window.electronAPI?.testMailerEmail?.()) as { ok: boolean; error?: string } | undefined
    setBusy(false)
    showResult(result)
  }

  if (!editing) {
    return (
      <div className="mt-2 space-y-1.5">
        <div className="flex items-center gap-2.5 text-[11px] text-neutral-500 dark:text-neutral-400">
          <span className="truncate">
            {t.automationMailConfiguredAs || '当前邮箱'}：<span className="font-medium text-neutral-700 dark:text-neutral-300">{config?.user}</span>
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void sendTestOnly()}
            className="shrink-0 px-2 py-0.5 rounded-lg border border-[#e5dfd5] dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
          >
            {t.automationMailSendTest || '发送测试邮件'}
          </button>
          <button
            type="button"
            onClick={() => {
              setEmail(config?.user || '')
              setAuthCode('')
              setMessage(null)
              setEditing(true)
            }}
            className="shrink-0 text-[#75A7E3] hover:underline"
          >
            {t.automationMailModify || '修改'}
          </button>
        </div>
        {message && (
          <p className={`text-[11px] ${message.ok ? 'text-emerald-600' : 'text-red-600'}`}>{message.text}</p>
        )}
      </div>
    )
  }

  return (
    <div className="mt-2 space-y-1.5" data-testid="mailer-config-panel">
      <div className="flex items-center gap-1.5">
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder={t.automationMailAddress || '邮箱地址'}
          className="flex-1 min-w-0 px-3 py-2 text-xs rounded-xl bg-[#faf8f5] dark:bg-neutral-900 border border-[#e5dfd5] dark:border-neutral-700 focus:outline-none focus:border-[#75A7E3] text-neutral-900 dark:text-neutral-100"
        />
        <input
          type="password"
          value={authCode}
          onChange={(e) => setAuthCode(e.target.value)}
          placeholder={config?.authCode ? (t.automationMailAuthCodeKeep || '已设置，留空保持不变') : (t.automationMailAuthCode || '授权码')}
          className="flex-1 min-w-0 px-3 py-2 text-xs rounded-xl bg-[#faf8f5] dark:bg-neutral-900 border border-[#e5dfd5] dark:border-neutral-700 focus:outline-none focus:border-[#75A7E3] text-neutral-900 dark:text-neutral-100"
        />
      </div>
      <p className="text-[11px] text-neutral-400 leading-relaxed">
        {t.automationMailHelp || '授权码获取：QQ 邮箱网页版 → 设置 → 账号 → 开启「IMAP/SMTP 服务」生成授权码（此处固定使用 QQ 邮箱 SMTP）'}
      </p>
      {message && <p className={`text-[11px] ${message.ok ? 'text-emerald-600' : 'text-red-600'}`}>{message.text}</p>}
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          data-testid="mailer-save-test"
          disabled={!canSave || busy}
          onClick={() => void saveAndTest()}
          className="px-2.5 py-1 text-[11px] font-medium rounded-lg bg-[#151515] dark:bg-white text-white dark:text-[#151515] hover:opacity-90 disabled:opacity-40"
        >
          {t.automationMailSaveTest || '保存并发送测试邮件'}
        </button>
        {config && (
          <button
            type="button"
            onClick={() => {
              setEditing(false)
              setMessage(null)
            }}
            className="text-[11px] text-neutral-500 dark:text-neutral-400 hover:underline"
          >
            {t.cancel || '取消'}
          </button>
        )}
      </div>
    </div>
  )
}
