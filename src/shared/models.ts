export type ProviderType = 'codex' | 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'ollama' | 'openai-compatible'
export type SpeedTier = 'fast' | 'medium' | 'slow'
export type IntelligenceTier = 'low' | 'medium' | 'high'

export interface ModelDef {
  id: string           // model id 传给 API
  name: string         // 显示名称
  provider: ProviderType
  speed: SpeedTier
  intelligence: IntelligenceTier
  thinking?: boolean   // 是否有 thinking/reasoning
  description?: string
}

export const MODEL_CATALOG: ModelDef[] = [
  // DeepSeek
  { id: 'deepseek-chat', name: 'DeepSeek V3', provider: 'deepseek', speed: 'fast', intelligence: 'high' },
  { id: 'deepseek-reasoner', name: 'DeepSeek R1', provider: 'deepseek', speed: 'medium', intelligence: 'high', thinking: true },
  // OpenAI
  { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai', speed: 'fast', intelligence: 'high' },
  { id: 'gpt-4o-mini', name: 'GPT-4o Mini', provider: 'openai', speed: 'fast', intelligence: 'medium' },
  { id: 'gpt-4.1', name: 'GPT-4.1', provider: 'openai', speed: 'fast', intelligence: 'high' },
  // Anthropic
  { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', provider: 'anthropic', speed: 'fast', intelligence: 'high', thinking: true },
  { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', provider: 'anthropic', speed: 'slow', intelligence: 'high', thinking: true },
  { id: 'claude-3-5-haiku-20241022', name: 'Claude Haiku 3.5', provider: 'anthropic', speed: 'fast', intelligence: 'medium' },
  // Gemini
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash Medium', provider: 'gemini', speed: 'fast', intelligence: 'medium' },
  { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', provider: 'gemini', speed: 'fast', intelligence: 'medium' },
  { id: 'gemini-1.5-pro', name: 'Gemini 1.5 Pro', provider: 'gemini', speed: 'medium', intelligence: 'high' },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', provider: 'gemini', speed: 'medium', intelligence: 'high', thinking: true },
  // Ollama (local)
  { id: 'llama3.2', name: 'Llama 3.2 (Local)', provider: 'ollama', speed: 'fast', intelligence: 'medium' },
  { id: 'qwen2.5-coder', name: 'Qwen2.5 Coder (Local)', provider: 'ollama', speed: 'fast', intelligence: 'medium' },
]

export function getModelDef(modelId: string): ModelDef | undefined {
  return MODEL_CATALOG.find(m => m.id === modelId)
}

/** 未标注窗口时的默认值（与 ContextCompactor.DEFAULT_CONTEXT_WINDOW_TOKENS 一致）。 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000

/** 窗口 tag 形如 '1M' / '1.5M' / '200K' / '128K' / '8K'。 */
const CONTEXT_WINDOW_TAG = /^(\d+(?:\.\d+)?)\s*([KM])$/i

/** tag 是否是窗口标注（用于从 tag chips 里剔除，避免与圆圈重复）。 */
export function isContextWindowTag(tag: string): boolean {
  return CONTEXT_WINDOW_TAG.test(String(tag).trim())
}

/** 从模型 tags 解析窗口：'1M'→1_000_000、'128K'→128_000；无则 undefined。 */
export function parseContextWindowTag(tags?: string[]): number | undefined {
  if (!tags) return undefined
  for (const tag of tags) {
    const match = String(tag).trim().match(CONTEXT_WINDOW_TAG)
    if (!match) continue
    const value = Number(match[1])
    if (!Number.isFinite(value) || value <= 0) continue
    return Math.round(value * (match[2].toUpperCase() === 'M' ? 1_000_000 : 1_000))
  }
  return undefined
}

/** 模型声明的窗口：显式字段优先，其次窗口 tag；都无则 undefined（未知）。 */
export function resolveModelContextWindow(
  model?: Pick<ModelItem, 'contextWindowTokens' | 'tags'>
): number | undefined {
  if (!model) return undefined
  if (typeof model.contextWindowTokens === 'number' && model.contextWindowTokens > 0) {
    return model.contextWindowTokens
  }
  return parseContextWindowTag(model.tags)
}

export interface EffectiveContextWindow {
  tokens: number
  /** 是否来自模型自身声明（false = 未知，展示的是默认值）。 */
  known: boolean
}

/** UI 展示用：未知时回退默认窗口并标记 known=false。 */
export function effectiveContextWindow(
  model?: Pick<ModelItem, 'contextWindowTokens' | 'tags'>
): EffectiveContextWindow {
  const resolved = resolveModelContextWindow(model)
  return resolved !== undefined
    ? { tokens: resolved, known: true }
    : { tokens: DEFAULT_CONTEXT_WINDOW_TOKENS, known: false }
}

/** 窗口档位（用于圆圈配色）。 */
export type ContextWindowTier = 'small' | 'medium' | 'large'

export function contextWindowTier(tokens: number): ContextWindowTier {
  if (tokens > 200_000) return 'large'
  if (tokens > 32_000) return 'medium'
  return 'small'
}

/** '1M' / '200K' / '128K' 文本（圆圈内显示）。 */
export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '—'
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`
  }
  return `${Math.round(tokens / 1_000)}K`
}

import { ModelProvider, ProviderConfig, ModelItem } from './types'

export function isCodexProvider(provider: Pick<ModelProvider, 'id' | 'apiFormat'>): boolean {
  return provider.id === 'codex' && provider.apiFormat === 'codex_app_server'
}

/** Migrate only real legacy entries, never seed example model IDs. */
export function createDefaultProviders(legacy?: Partial<ProviderConfig>): ModelProvider[] {
  if (!legacy) return []
  const id = legacy.providerType || (legacy.baseURL?.includes('deepseek') ? 'deepseek' : 'openai')
  const defaults: Record<string, [string, string, ModelProvider['apiFormat']]> = {
    deepseek: ['DeepSeek','https://api.deepseek.com','chat_completions'],
    openai: ['OpenAI','https://api.openai.com/v1','chat_completions'],
    anthropic: ['Anthropic','https://api.anthropic.com','anthropic_messages'],
    gemini: ['Google Gemini','https://generativelanguage.googleapis.com/v1beta','google_generative_ai'],
    ollama: ['Ollama',legacy.ollamaBaseURL || 'http://localhost:11434/v1','chat_completions']
  }
  const migrated: ModelProvider[] = []
  for (const key of new Set([id, 'anthropic', 'gemini', 'ollama'])) {
    if (key === 'codex') {
      const id = legacy.activeModelId || legacy.model
      if (id) migrated.push({
        id: 'codex', name: 'Codex（ChatGPT 登录）', group: 'preset', enabled: true,
        baseURL: '', apiKey: '', apiFormat: 'codex_app_server', models: [{ id, name: id, enabled: true }],
      })
      continue
    }
    const [name, url, apiFormat] = defaults[key] ?? defaults.openai
    const apiKey = (key === id && legacy.apiKey) || (key === 'anthropic' && legacy.anthropicApiKey) ||
      (key === 'gemini' && legacy.geminiApiKey) || ''
    const model = key === id && (legacy.activeModelId || legacy.model)
    if (!apiKey && !(key === 'ollama' && legacy.ollamaBaseURL) && !(model && legacy.baseURL)) continue
    migrated.push({ id: key, name, group: 'custom', baseURL: (key === id && legacy.baseURL) || url, apiFormat,
      apiKey, enabled: true, models: model ? [{id:model,name:model,enabled:true}] : [] })
  }
  return migrated
}

export function getEnabledModelsGrouped(providers?: ModelProvider[]): { provider: ModelProvider; models: ModelItem[] }[] {
  if (!providers || !Array.isArray(providers)) return []
  return providers
    .filter(p => p.enabled)
    .map(p => ({
      provider: p,
      models: (p.models || []).filter(m => m.enabled)
    }))
    .filter(group => group.models.length > 0)
}

export function findActiveModelAndProvider(
  providers?: ModelProvider[],
  modelId?: string,
  providerId?: string
): { provider: ModelProvider; model: ModelItem } | undefined {
  if (!providers || !Array.isArray(providers)) return undefined

  // A missing account model must never silently route this conversation to HTTP.
  if (providerId === 'codex') {
    const candidates = providers.filter(p => p.id === 'codex')
    const provider = candidates[0]
    if (candidates.length !== 1 || !provider.enabled || !isCodexProvider(provider)) return undefined
    const model = provider.models.find(m => m.enabled && (!modelId || m.id === modelId))
    return model ? { provider, model } : undefined
  }
  if (providerId) {
    const targetProvider = providers.find(p => p.id === providerId && p.enabled)
    if (targetProvider) {
      if (modelId) {
        const targetModel = targetProvider.models.find(m => m.id === modelId && m.enabled)
        if (targetModel) return { provider: targetProvider, model: targetModel }
      }
      const firstEnabled = targetProvider.models.find(m => m.enabled)
      if (firstEnabled) return { provider: targetProvider, model: firstEnabled }
    }
  }

  if (modelId) {
    for (const p of providers) {
      if (!p.enabled || (providerId && isCodexProvider(p))) continue
      const m = p.models.find(item => item.id === modelId && item.enabled)
      if (m) return { provider: p, model: m }
    }
  }

  // Fallback to first available enabled model
  for (const p of providers) {
    if (!p.enabled || (providerId && isCodexProvider(p))) continue
    const m = p.models.find(item => item.enabled)
    if (m) return { provider: p, model: m }
  }

  return undefined
}

