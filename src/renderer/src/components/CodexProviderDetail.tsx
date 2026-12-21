import { useEffect, useState } from 'react'
import { Check, RefreshCcw } from 'lucide-react'
import type { ModelItem, ModelProvider } from '@shared/types'
import { Switch } from './ModelEditor'
import { ProviderLogo } from './ProviderLogo'

type Account = Awaited<ReturnType<typeof window.electronAPI.codexAccount>>

interface Props {
  provider: ModelProvider
  activeId?: string
  update: (provider: ModelProvider, active?: ModelItem) => Promise<void>
}

export function CodexProviderDetail({ provider, activeId, update }: Props) {
  const [account, setAccount] = useState<Account>()
  const [refresh, setRefresh] = useState(0)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let live = true
    async function load() {
      try {
        const result = await window.electronAPI.codexAccount()
        if (live) setAccount(result)
      } catch {
        if (live)
          setAccount({
            signedIn: false,
            models: [],
            defaultModel: '',
            error: '无法检查 Codex 登录状态，请稍后重试。',
          })
      }
    }
    void load()
    return () => {
      live = false
    }
  }, [refresh])

  const ids = account?.signedIn ? Array.from(new Set(account.models.filter((id) => id.trim()))) : []
  if (account && ids.includes(account.defaultModel)) {
    ids.splice(ids.indexOf(account.defaultModel), 1)
    ids.unshift(account.defaultModel)
  }
  const models = ids.map((id) => provider.models.find((m) => m.id === id) ?? { id, name: id, enabled: true })
  const changed =
    models.length !== provider.models.length || models.some((m, i) => m.id !== provider.models[i]?.id)
  const missing = !!activeId && !ids.includes(activeId)
  const commit = async (enabled: boolean, active?: ModelItem) => {
    if (saving || (enabled && !models.length)) return
    setSaving(true)
    try {
      await update(
        {
          ...provider,
          apiKey: '',
          baseURL: '',
          enabled,
          models: enabled ? models.map((m) => (m === active ? { ...m, enabled: true } : m)) : provider.models,
        },
        active,
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="mp-provider mp-codex" aria-label="Codex 账号设置">
      <header>
        <ProviderLogo id="openai" size={20} />
        <h2 className="truncate">{provider.name}</h2>
        <div className="flex-1" />
        <Switch
          label="启用供应商"
          checked={provider.enabled}
          disabled={saving || (!provider.enabled && !models.length)}
          onChange={(enabled) => void commit(enabled)}
        />
      </header>
      <div className="mp-caption">
        <span role="status" className="mp-login" data-signed-in={account?.signedIn}>
          {!account ? '正在检查登录状态…' : account.signedIn ? 'ChatGPT 已登录' : 'ChatGPT 未连接'}
        </span>
        <button
          disabled={!account || saving}
          onClick={() => {
            setAccount(undefined)
            setRefresh((n) => n + 1)
          }}
        >
          <RefreshCcw size={14} />
          刷新模型
        </button>
      </div>
      <p>沿用本机 Codex 的 ChatGPT 登录，无需 API Key。聊天与 Word 工具共用 Codex 配额。</p>
      {account?.error && <p role="alert">{account.error}</p>}
      {account && !account.signedIn && !account.error && (
        <p>
          请在终端运行 <code>codex login</code>，使用 ChatGPT 账号登录后刷新模型。
        </p>
      )}
      {account?.signedIn && !account.error && !models.length && <p>账号暂无可用模型，请稍后刷新。</p>}
      {!!models.length && (
        <>
          <div className="mp-caption">
            <span>账号可用模型 · {models.length}</span>
            {provider.enabled && changed && !missing && (
              <button disabled={saving} className="mp-outline" onClick={() => void commit(true)}>
                更新聊天列表
              </button>
            )}
          </div>
          {missing && <p role="alert">当前模型不在账号的可用列表中，请选择其他模型。</p>}
          <div className="mp-rows">
            {models.map((m) => (
              <div key={m.id}>
                <span title={m.id} className="truncate">
                  {m.id}
                </span>
                {m.id === account?.defaultModel && <small>默认</small>}
                <div className="flex-1" />
                {m.id === activeId && provider.enabled ? (
                  <span className="mp-selected">
                    <Check size={14} />
                    当前模型
                  </span>
                ) : (
                  <button aria-label={'使用 ' + m.id} disabled={saving} onClick={() => void commit(true, m)}>
                    {provider.enabled ? '使用' : '启用并使用'}
                  </button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
