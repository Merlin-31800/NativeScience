import { ProviderModelReasoningLevelEditor } from './ProviderModelReasoningLevelEditor'
import { templates } from '@shared/modelSettings'
// Adapted from ZCode ProviderModelMetadataDialog and ProviderModelReasoningLevelEditor.
import { useState, useEffect, useRef, type ReactNode } from 'react'
import { Check, ChevronRight, X, RotateCcw } from 'lucide-react'
import { modelOptions } from '@shared/modelSettings'
import { compileModelOptionMap } from '@shared/zcode/model-option-map'
import type { ModelItem, ModelProvider } from '@shared/types'

export function Switch({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      className="mp-switch"
      onClick={() => onChange(!checked)}
    >
      <i />
    </button>
  )
}

export function Modal({
  title,
  children,
  close,
  confirm,
  action,
  leading,
}: {
  title: string
  children: ReactNode
  close: () => void
  confirm: () => void
  action: string
  leading?: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current
    el?.showModal?.()
    return () => el?.close?.()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className={'mp-dialog ' + (leading ? 'mp-large' : '')}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
    >
      <header>
        <h2>{title}</h2>
        <button aria-label="关闭" onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="mp-form">{children}</div>
      <footer>
        {leading}
        <div className="flex-1" />
        <button onClick={close}>取消</button>
        <button className="mp-primary" onClick={confirm}>
          {action}
        </button>
      </footer>
    </dialog>
  )
}

const capabilityLabels = {
  supportsJsonSchemaOutput: '结构化输出',
  supportsNativeWebSearch: '原生联网搜索',
  supportsMidConversationSystem: '对话中系统消息',
}
const kinds = { Text: '文本', Image: '图片', Video: '视频', Pdf: 'PDF' }

export function ModelEditor({
  model,
  provider,
  save,
  close,
}: {
  model: ModelItem
  provider: ModelProvider
  save: (item: ModelItem) => void
  close: () => void
}) {
  const [draft, setDraft] = useState(model)
  const [advanced, setAdvanced] = useState(false)
  const [error, setError] = useState('')
  const builtin = templates.find((t) => t.id === provider.templateId)?.models.includes(model.id)
  const [tags, setTags] = useState(model.tags?.join(', ') ?? '')
  const options = modelOptions(provider, draft)
  const smart = draft.useRecommendedConfig !== false
  const levels = options.levels
  const inputs =
    draft.inputFormats ??
    Object.keys(kinds).filter((k) => k === 'Text' || options.props.inputFormat?.['supports' + k])
  const patch = (change: Partial<ModelItem>) => {
    setDraft((d) => ({ ...d, ...change }))
    setError('')
  }
  const reset = () =>
    patch({
      contextWindowTokens: undefined,
      maxOutputTokens: undefined,
      reasoningMap: undefined,
      supportedReasoningEfforts: undefined,
      capabilities: undefined,
      inputFormats: undefined,
      useRecommendedConfig: true,
    })
  const submit = () => {
    const id = draft.id.trim()
    if (!id) return setError('模型 ID 不能为空')
    if (provider.models.some((m) => m !== model && m.id === id)) return setError('模型 ID 已存在')
    if (!Number.isSafeInteger(options.context) || options.context < 1) return setError('上下文窗口必须是正整数')
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) return setError('最大输出 Token 必须是正整数')
    const clean = levels.map((l) => l.trim())
    if (!clean.length || clean.includes('') || new Set(clean).size !== clean.length)
      return setError('推理档位不能为空或重复')
    try {
      const program = compileModelOptionMap(options.map, 'reasoningLevel')
      clean.forEach((level) => program.evaluate(level))
    } catch (e) {
      setAdvanced(true)
      return setError('推理参数映射无效 · ' + (e as Error).message)
    }
    save({
      ...draft,
      useRecommendedConfig: smart,
      id,
      name: draft.name.trim() || id,
      contextWindowTokens: options.context,
      tags: tags
        .split(/[,，]/)
        .map((v) => v.trim())
        .filter(Boolean),
      supportedReasoningEfforts: draft.supportedReasoningEfforts ? clean : undefined,
      reasoningEffort:
        draft.reasoningEffort && clean.includes(draft.reasoningEffort) ? draft.reasoningEffort : undefined,
    })
  }
  return (
    <Modal
      title={model.id ? '编辑模型配置' : '添加模型'}
      action="保存"
      close={close}
      confirm={submit}
      leading={
        <>
          <span>智能配置</span>
          <Switch
            label="智能配置"
            checked={smart}
            onChange={(on) =>
              on
                ? reset()
                : patch({
                    useRecommendedConfig: false,
                    contextWindowTokens: options.context,
                    maxOutputTokens: options.limit,
                    supportedReasoningEfforts: levels,
                    reasoningMap: options.map,
                  })
            }
          />
          <button title="恢复推荐配置" aria-label="恢复推荐配置" onClick={reset}>
            <RotateCcw size={14} />
          </button>
        </>
      }
    >
      <label>
        模型 ID
        <input
          autoFocus
          readOnly={builtin}
          aria-label="模型 ID"
          className="font-mono"
          placeholder="模型 ID"
          value={draft.id}
          onChange={(e) => {
            patch({
              id: e.target.value,
              ...(draft.name === draft.id ? { name: '' } : {}),
              ...(smart ? { contextWindowTokens: undefined } : {}),
            })
          }}
        />
      </label>
      <label>
        上下文窗口
        <input
          type="number"
          min={1}
          aria-label="上下文窗口"
          value={options.context || ''}
          onChange={(e) => patch({ contextWindowTokens: Number(e.target.value) })}
        />
      </label>
      <label>
        最大输出 Token
        <input
          type="number"
          min={1}
          aria-label="最大输出 Token"
          value={options.limit || ''}
          onChange={(e) => patch({ maxOutputTokens: Number(e.target.value) })}
        />
      </label>
      <button className="mp-advanced" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
        <ChevronRight size={16} style={{ transform: advanced ? 'rotate(90deg)' : '' }} />
        高级配置
      </button>
      {advanced && (
        <>
          <section>
            <h4>输入类型</h4>
            <div className="mp-chips">
              {Object.entries(kinds).map(([key, label]) => (
                <button
                  key={key}
                  aria-pressed={inputs.includes(key)}
                  disabled={key === 'Text'}
                  onClick={() =>
                    patch({
                      inputFormats: inputs.includes(key) ? inputs.filter((x) => x !== key) : [...inputs, key],
                    })
                  }
                >
                  <i>{inputs.includes(key) && <Check size={12} />}</i>
                  {label}
                </button>
              ))}
            </div>
            <h4>模型能力</h4>
            <div className="mp-chips">
              {Object.entries(capabilityLabels).map(([key, label]) => {
                const enabled = draft.capabilities?.[key] ?? !!options.props[key]
                return (
                  <button
                    key={key}
                    aria-pressed={enabled}
                    onClick={() => patch({ capabilities: { ...draft.capabilities, [key]: !enabled } })}
                  >
                    <i>{enabled && <Check size={12} />}</i>
                    {label}
                  </button>
                )
              })}
            </div>
          </section>
          <section>
            <h4>推理等级（从低到高）</h4>
            <ProviderModelReasoningLevelEditor
              values={levels}
              overridden={!!draft.supportedReasoningEfforts}
              addLabel="添加推理等级"
              deleteLabel="删除推理等级"
              onChange={(next) => patch({ supportedReasoningEfforts: [...next] })}
            />
            <label>
              推理参数映射
              <textarea
                aria-label="推理参数映射"
                spellCheck={false}
                rows={5}
                value={draft.reasoningMap ?? ''}
                placeholder={options.map}
                onChange={(e) => patch({ reasoningMap: e.target.value || undefined })}
              />
            </label>
          </section>
          <section>
            <label>
              显示名称
              <input placeholder={draft.id} value={draft.name} onChange={(e) => patch({ name: e.target.value })} />
            </label>
            <label>
              标签徽章
              <input placeholder="例如: 1M, 思考, 视觉" value={tags} onChange={(e) => setTags(e.target.value)} />
            </label>
          </section>
        </>
      )}
      {error && <div role="alert">{error}</div>}
    </Modal>
  )
}
