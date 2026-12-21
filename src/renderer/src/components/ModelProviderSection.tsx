// Adapted from ZCode SectionLayout, Navigation, ProviderTemplatePicker and ProviderCardSections.
import { useMemo, useState } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Info,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCcw,
  Trash2,
  Unplug,
  Image as ImageIcon,
} from 'lucide-react'
import type { ProviderConfig, ModelProvider, ApiFormat, ModelItem } from '@shared/types'
import {
  formats,
  templates,
  officialIds,
  makeCodexProvider,
  makeProvider,
  modelOptions,
} from '@shared/modelSettings'
import { isCodexProvider } from '@shared/models'
import { CodexProviderDetail } from './CodexProviderDetail'
import { isLocalBaseURL } from '@shared/modelAvailability'
import { ProviderLogo } from './ProviderLogo'
import { ModelEditor, Switch, Modal } from './ModelEditor'
import './modelSettings.css'

const tokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

interface Props {
  config: ProviderConfig
  status: string
  reload: () => Promise<void>
  save: (config: ProviderConfig) => Promise<void>
}
const builtins = officialIds.slice(0, 2).map((id) => ({
  ...makeProvider(id, 'preset-' + id),
  name: id === 'zai-api' ? 'Z.ai' : 'BigModel',
  group: 'preset' as const,
}))
function move<T extends { id: string }>(list: T[], from: string, to: string) {
  const copy = [...list],
    start = list.findIndex((i) => i.id === from),
    end = list.findIndex((i) => i.id === to)
  if (start >= 0 && end >= 0) copy.splice(end, 0, ...copy.splice(start, 1))
  return copy
}
function drag(type: string, id: string, reorder: (from: string, to: string) => void) {
  return {
    draggable: true,
    onDragStart: (e: React.DragEvent) => e.dataTransfer.setData(type, id),
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer.types.includes(type)) e.preventDefault()
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault()
      const from = e.dataTransfer.getData(type)
      if (from && from !== id) reorder(from, id)
    },
  }
}

export function ModelProviderSection({ config, status, reload, save }: Props) {
  const [selected, setSelected] = useState('')
  const [adding, setAdding] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const providers = config.providers ?? []
  const presets = builtins.map((b) => providers.find((p) => p.id === b.id) ?? b)
  const codex = providers.find((p) => p.id === 'codex') ?? makeCodexProvider()
  const accounts = isCodexProvider(codex) ? [codex] : []
  const custom = providers.filter((p) => !isCodexProvider(p) && !presets.some((b) => b.id === p.id))
  const all = [...presets, ...accounts, ...custom]
  const current = all.find((p) => p.id === (selected || config.activeProviderId)) ?? custom[0] ?? presets[0]
  const select = (id: string) => {
    setSelected(id)
    setAdding(false)
  }
  const persist = (list: ModelProvider[], active?: ModelItem) =>
    save({
      ...config,
      providers: list,
      ...(active && { activeProviderId: current.id, activeModelId: active.id }),
    })
  const update = (p: ModelProvider, active?: ModelItem) => {
    setSelected(p.id)
    return persist(
      providers.some((entry) => entry.id === p.id)
        ? providers.map((entry) => (entry.id === p.id ? p : entry))
        : [...providers, p],
      active,
    )
  }
  const create = (id?: string) => {
    const p = makeProvider(id)
    void persist([...providers, p])
    select(p.id)
  }
  const nav = (title: string, items: ModelProvider[], sortable = false) => (
    <div>
      <h3>{title}</h3>
      {items.map((p) => (
        <button
          key={p.id}
          title={p.name}
          data-account={isCodexProvider(p) || undefined}
          aria-pressed={!adding && p.id === current.id}
          onClick={() => select(p.id)}
          {...(sortable ? drag('provider', p.id, (from, to) => void persist(move(providers, from, to))) : {})}
        >
          <ProviderLogo id={p.templateId || p.id} />
          <span className="truncate">{p.name}</span>
          <i
            data-enabled={p.enabled && !!(isCodexProvider(p) || p.apiKey || isLocalBaseURL(p.baseURL))}
            style={presets.includes(p) && !p.apiKey ? { background: '#f59e0b' } : undefined}
          />
        </button>
      ))}
      {!items.length && <p>暂无自定义模型供应商</p>}
    </div>
  )
  return (
    <section className="mp-page">
      <h1>模型设置</h1>
      <header>
        <p>管理模型供应商，启用后可在聊天中选择模型。</p>
        <span role="status">{status}</span>
        <button
          className="mp-outline"
          aria-label="刷新"
          title="刷新"
          onClick={async () => {
            await reload()
            setRefresh((n) => n + 1)
          }}
        >
          <RefreshCcw size={16} />
        </button>
        <button className="mp-primary" onClick={() => setAdding(true)}>
          <Plus size={14} />
          添加供应商
        </button>
      </header>
      <div className="mp-panel" data-model-provider-split-panel>
        <nav>
          {!!accounts.length && nav('账号登录', accounts)}
          {nav('智谱', presets)}
          {!!custom.length && nav('自定义供应商', custom, true)}
        </nav>
        <div className="mp-detail">
          {adding ? (
            <section className="mp-picker">
              <header>
                <button aria-label="返回供应商详情" onClick={() => setAdding(false)}>
                  <ArrowLeft size={16} />
                </button>
                <h2>添加供应商</h2>
              </header>
              {['智谱', '其他'].map((label, i) => (
                <section key={label}>
                  <h4>{label}</h4>
                  <div>
                    {i === 1 && accounts.length > 0 && (
                      <button onClick={() => select(codex.id)}>
                        <i>
                          <ProviderLogo id="openai" size={32} />
                        </i>
                        <span>{codex.name}</span>
                        <ChevronRight size={16} />
                      </button>
                    )}
                    {i === 1 && (
                      <button onClick={() => create()}>
                        <b>
                          <Plus size={16} />
                        </b>
                        <span>创建自定义供应商</span>
                        <ChevronRight size={16} />
                      </button>
                    )}
                    {(i === 0
                      ? officialIds.map((id) => templates.find((t) => t.id === id)!)
                      : templates.filter((t) => !officialIds.includes(t.id))
                    ).map((t) => (
                      <button key={t.id} title={t.baseURL} onClick={() => create(t.id)}>
                        <i>
                          <ProviderLogo id={t.id} size={32} />
                        </i>
                        <span>{t.name}</span>
                        <ChevronRight size={16} />
                      </button>
                    ))}
                  </div>
                </section>
              ))}
            </section>
          ) : isCodexProvider(current) ? (
            <CodexProviderDetail
              key={refresh}
              provider={current}
              activeId={config.activeProviderId === current.id ? config.activeModelId : undefined}
              update={update}
            />
          ) : (
            <ProviderDetail
              key={current.id + ':' + refresh}
              provider={current}
              activeId={config.activeProviderId === current.id ? config.activeModelId : undefined}
              update={update}
              preset={presets.includes(current)}
              remove={() => {
                const rest = providers.filter((p) => p.id !== current.id)
                void persist(rest)
                select(rest[0]?.id ?? presets[0].id)
              }}
            />
          )}
        </div>
      </div>
    </section>
  )
}

function ProviderDetail({
  provider: p,
  update,
  remove,
  preset,
  activeId,
}: {
  provider: ModelProvider
  activeId?: string
  update: (p: ModelProvider, active?: ModelItem) => Promise<void>
  remove: () => void
  preset: boolean
}) {
  const [visible, setVisible] = useState(false)
  const [menu, setMenu] = useState(false)
  const [dialog, setDialog] = useState<'delete' | 'model-delete'>()
  const [renaming, setRenaming] = useState(false)
  const [editing, setEditing] = useState<ModelItem>()
  const [name, setName] = useState(p.name)
  const [feedback, setFeedback] = useState('')
  const [testing, setTesting] = useState('')
  const template = templates.find((t) => t.id === p.templateId)
  const metadata = useMemo(() => new Map(p.models.map((m) => [m.id, modelOptions(p, m)])), [p])
  const ready = !!p.baseURL && (!!p.apiKey || isLocalBaseURL(p.baseURL))
  const patch = (data: Partial<ModelProvider>) => void update({ ...p, ...data })
  const test = async (m?: ModelItem) => {
    if (!m) return
    setTesting(m.id)
    setFeedback('')
    try {
      if (!window.electronAPI?.testProviderConnectivity) throw Error()
      const result = await window.electronAPI.testProviderConnectivity({
        modelId: m.id,
        apiFormat: p.apiFormat,
        baseURL: p.baseURL,
        apiKey: p.apiKey,
      })
      setFeedback(
        m.name +
          ' · ' +
          (result.success ? '连接成功 ' + result.latencyMs + 'ms' : result.error || '连接失败'),
      )
    } catch {
      setFeedback('连接失败')
    } finally {
      setTesting('')
    }
  }
  const saveModel = (model: ModelItem) => {
    const exists = !!editing && p.models.includes(editing)
    const models = exists ? p.models.map((m) => (m === editing ? model : m)) : [...p.models, model]
    void update({ ...p, models }, exists && editing?.id === activeId ? model : undefined)
    setEditing(undefined)
  }
  const removeModel = () => {
    patch({ models: p.models.filter((m) => m !== editing) })
    setEditing(undefined)
    setDialog(undefined)
  }
  return (
    <section className="mp-provider">
      <header>
        <ProviderLogo id={p.templateId || p.id} size={20} />
        {renaming ? (
          <input
            className="mp-rename"
            aria-label="名称"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => {
              if (name.trim() && name.trim() !== p.name) patch({ name: name.trim() })
              setRenaming(false)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') e.currentTarget.blur()
              if (e.key === 'Escape') {
                e.preventDefault()
                setRenaming(false)
              }
            }}
          />
        ) : (
          <h2 className="truncate">{p.name}</h2>
        )}
        <div className="flex-1" />
        {!p.templateId && (
          <button
            aria-label="测试连接"
            disabled={!ready || !!testing || !p.models.length}
            onClick={() => test(p.models.find((m) => m.enabled) ?? p.models[0])}
          >
            <Unplug size={14} />
            测试连接
          </button>
        )}
        <Switch
          label="启用供应商"
          checked={p.enabled}
          disabled={!ready && !p.enabled}
          onChange={(enabled) => patch({ enabled })}
        />
        {!preset && (
          <button
            aria-label="更多"
            onBlur={(e) => {
              if (!e.relatedTarget?.closest('.mp-more')) setMenu(false)
            }}
            onClick={() => setMenu(!menu)}
          >
            <MoreHorizontal size={16} />
          </button>
        )}
        {menu && (
          <div
            className="mp-more"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false)
            }}
          >
            <button
              onClick={() => {
                setName(p.name)
                setMenu(false)
                setRenaming(true)
              }}
            >
              <Pencil size={14} />
              重命名
            </button>
            <button
              onClick={() => {
                setMenu(false)
                setDialog('delete')
              }}
            >
              <Trash2 size={14} />
              删除
            </button>
          </div>
        )}
      </header>
      <label>
        Base URL
        <input
          aria-label="Base URL"
          readOnly={preset}
          placeholder="https://api.example.com/v1"
          defaultValue={p.baseURL}
          onBlur={(e) => {
            const baseURL = e.target.value.trim()
            if (baseURL !== p.baseURL) patch({ baseURL, enabled: false })
          }}
        />
      </label>
      <label>
        API 格式
        <select
          aria-label="API 格式"
          disabled={preset}
          value={p.apiFormat}
          onChange={(e) => patch({ apiFormat: e.target.value as ApiFormat })}
        >
          {Object.entries(formats)
            .filter(([id]) => id !== 'codex_app_server')
            .map(([id, title]) => (
              <option value={id} key={id}>
                {title}
              </option>
            ))}
        </select>
        <ChevronDown size={14} />
      </label>
      <div>
        <div className="mp-caption">
          <label htmlFor="mp-key">API Key</label>
          {template?.keyURL && (
            <a href={template.keyURL} target="_blank" rel="noreferrer">
              获取 API Key
            </a>
          )}
        </div>
        <div className="mp-key">
          <input
            id="mp-key"
            type={visible ? 'text' : 'password'}
            autoComplete="off"
            placeholder="输入 API Key"
            defaultValue={p.apiKey}
            onBlur={(e) => {
              const apiKey = e.target.value.trim()
              if (apiKey !== p.apiKey)
                patch({ apiKey, enabled: !!p.baseURL && (!!apiKey || isLocalBaseURL(p.baseURL)) })
            }}
          />
          <button aria-label={visible ? '隐藏 API Key' : '显示 API Key'} onClick={() => setVisible(!visible)}>
            {visible ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        </div>
      </div>
      <div>
        <div className="mp-caption">
          <span>模型列表</span>
          <button onClick={() => setEditing({ id: '', name: '', enabled: true })}>
            <Plus size={14} />
            添加模型
          </button>
        </div>
        {p.models.length ? (
          <div className="mp-rows">
            {p.models.map((m) => {
              const builtin = template?.models.includes(m.id)
              const options = metadata.get(m.id)!
              const vision = m.inputFormats?.includes('Image') ?? options.props.inputFormat?.supportsImage
              return (
                <div
                  key={m.id}
                  {...drag('model', m.id, (from, to) => patch({ models: move(p.models, from, to) }))}
                >
                  <span title={m.id} className="truncate">
                    {m.id}
                  </span>
                  <code>{tokens.format(options.context)}</code>
                  {vision && (
                    <span title="支持图片输入">
                      <ImageIcon size={14} />
                    </span>
                  )}
                  <div className="flex-1" />
                  <button
                    disabled={!ready || !p.enabled || !!testing}
                    aria-label={'测试模型 ' + m.id}
                    title="测试模型"
                    onClick={() => test(m)}
                  >
                    <Unplug size={14} />
                  </button>
                  <button
                    aria-label={'编辑模型配置 ' + m.id}
                    title="编辑模型配置"
                    onClick={() => setEditing(m)}
                  >
                    <Pencil size={14} />
                  </button>
                  {!builtin && (
                    <button
                      aria-label={'删除 ' + m.id}
                      title="删除"
                      onClick={() => {
                        setEditing(m)
                        setDialog('model-delete')
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                  <Switch
                    label={'启用 ' + m.id}
                    checked={m.enabled}
                    onChange={(enabled) =>
                      patch({ models: p.models.map((item) => (item === m ? { ...item, enabled } : item)) })
                    }
                  />
                </div>
              )
            })}
          </div>
        ) : (
          <div className="mp-no-model">
            <Info size={16} />
            当前没有配置模型，添加模型后可在聊天中使用。
          </div>
        )}
      </div>
      {(feedback || testing) && <p role="status">{testing ? '正在测试 ' + testing : feedback}</p>}
      {editing && !dialog && (
        <ModelEditor model={editing} provider={p} save={saveModel} close={() => setEditing(undefined)} />
      )}
      {dialog && (
        <Modal
          title={dialog === 'delete' ? '删除供应商' : '删除模型'}
          action="删除"
          close={() => {
            setEditing(undefined)
            setDialog(undefined)
          }}
          confirm={() => {
            if (dialog === 'delete') remove()
            else removeModel()
          }}
        >
          <p>
            确定删除「{editing?.name || p.name}」{dialog === 'delete' ? '及其所有模型' : ''}？
          </p>
        </Modal>
      )}
    </section>
  )
}
