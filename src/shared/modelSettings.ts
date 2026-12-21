// Adapted from ZCode model-config and zcode-builtin revision 53. See zcode/README.md.
import type { ApiFormat, ModelItem, ModelProvider, ProviderConfig } from './types'
import { configuredProviders } from './modelAvailability'
import { createDefaultProviders, findActiveModelAndProvider, isCodexProvider } from './models'
import catalog from './zcode/catalog.json'
import {
  compileModelOptionMap,
  applyOrderedJsonMergePatches,
  type NamedJsonMergePatch,
} from './zcode/model-option-map'

export const formats: Record<ApiFormat, string> = {
  codex_app_server: 'Codex（ChatGPT 登录）',
  anthropic_messages: 'Anthropic Messages (/v1/messages)',
  chat_completions: 'Chat Completions (/chat/completions)',
  responses: 'Responses (/responses)',
  google_interactions: 'Google Interactions (/interactions)',
  google_generative_ai: 'Google generateContent (/models/{model}:streamGenerateContent)',
}
const apiNames: Record<ApiFormat, string> = {
  codex_app_server: 'codex-app-server',
  anthropic_messages: 'anthropic-messages',
  chat_completions: 'openai-chat-completions',
  responses: 'openai-responses',
  google_interactions: 'google-interactions',
  google_generative_ai: 'google-generative-ai',
}
export const officialIds = ['bigmodel-api', 'zai-api', 'bigmodel-standard-api', 'zai-standard-api']
export const templates = catalog.templates.map((t) => ({
  ...t,
  apiFormat: (Object.keys(apiNames) as ApiFormat[]).find((key) => apiNames[key] === t.api)!,
}))
type Rule = {
  templateId?: string
  modelId?: string
  modelMatch?: string
  baseUrlMatch?: string
  apiTypeMatch?: string
  enabled?: boolean
  levels?: string[]
  map?: string
  limit?: number
  limitMap?: string
  props?: { contextWindow?: number; inputFormat?: Record<string, boolean>; [key: string]: unknown }
}
const pattern = (value?: string, flags = '') => value && new RegExp('^(?:' + value + ')$', flags)
const allRules = catalog.rules as Rule[]
const templateRules = new Map(
  allRules.filter((r) => r.templateId).map((r) => [r.templateId + '\0' + r.modelId, r]),
)
const rules = allRules
  .filter((r) => !r.templateId)
  .map((r) => ({
    ...r,
    model: pattern(r.modelMatch, 'i'),
    url: pattern(r.baseUrlMatch),
    api: pattern(r.apiTypeMatch),
  }))

export function modelOptions(provider: ModelProvider, model: ModelItem) {
  let levels: string[] = [],
    map = '{}',
    limitMap = '{}',
    limit = 128000,
    enabled = true
  let props: NonNullable<Rule['props']> = {}
  const url = provider.baseURL.trim().replace(/\/+$/, '')
  const overlay = (rule: Rule) => {
    enabled = rule.enabled ?? enabled
    if (rule.props) props = { ...props, ...rule.props }
    levels = rule.levels ?? levels
    limit = rule.limit ?? limit
    map = rule.map ?? map
    limitMap = rule.limitMap ?? limitMap
  }
  for (const rule of rules) {
    if (rule.model && !rule.model.test(model.id)) continue
    if (rule.api && !rule.api.test(apiNames[provider.apiFormat])) continue
    if (rule.url && !rule.url.test(url)) continue
    overlay(rule)
  }
  const template = provider.templateId && templateRules.get(provider.templateId + '\0' + model.id)
  if (template) overlay(template)
  if (model.useRecommendedConfig === false) {
    levels = []
    map = '{}'
  }
  levels = model.supportedReasoningEfforts ?? levels
  map = model.reasoningMap ?? map
  const effort =
    model.reasoningEffort && levels.includes(model.reasoningEffort) ? model.reasoningEffort : levels.at(-1)
  return {
    levels,
    effort,
    map,
    limitMap,
    enabled,
    props,
    limit: model.maxOutputTokens ?? limit,
    context: model.contextWindowTokens ?? props.contextWindow ?? 1000000,
  }
}

export function makeCodexProvider(): ModelProvider {
  return {
    id: 'codex', name: 'Codex（ChatGPT 登录）', group: 'preset', enabled: false,
    apiKey: '', baseURL: '', apiFormat: 'codex_app_server', models: [],
  }
}

export function makeProvider(templateId?: string, id = 'custom-' + crypto.randomUUID()): ModelProvider {
  const t = templates.find((item) => item.id === templateId)
  const p: ModelProvider = {
    id,
    templateId,
    name: t?.name ?? '新供应商',
    group: 'custom',
    enabled: false,
    apiKey: '',
    baseURL: t?.baseURL ?? '',
    apiFormat: t?.apiFormat ?? 'anthropic_messages',
    models: [],
  }
  p.models = (t?.models ?? []).map((modelId) => {
    const model = { id: modelId, name: modelId, enabled: true }
    const options = modelOptions(p, model)
    return { ...model, enabled: options.enabled, contextWindowTokens: options.context }
  })
  return p
}

// Shared by settings, disk migration and IPC so deleting the last model clears the legacy fields too.
export function normalizeDesktopConfig(input: ProviderConfig): ProviderConfig {
  const config = {
    ...input,
    providers: (Array.isArray(input.providers) ? input.providers : createDefaultProviders(input))
      .map(p => isCodexProvider(p) ? { ...p, apiKey: '', baseURL: '' } : p),
  }
  const requested = input.activeProviderId || (input.providerType === 'codex' ? 'codex' : undefined)
  const active = findActiveModelAndProvider(
    configuredProviders(config.providers),
    input.activeModelId || input.model,
    requested,
  )
  if (requested === 'codex' && !active) {
    // Keep the missing choice visible until the user explicitly changes providers.
    return { ...config, activeProviderId: 'codex', providerType: 'codex', apiKey: '', baseURL: '' }
  }
  config.activeModelId = config.model = active?.model.id
  config.activeProviderId = active?.provider.id
  config.baseURL = active?.provider.baseURL
  config.apiKey = active?.provider.apiKey
  config.providerType = !active
    ? undefined
    : active.provider.apiFormat.startsWith('google_')
      ? 'gemini'
      : active.provider.apiFormat === 'anthropic_messages'
        ? 'anthropic'
        : active.provider.id === 'ollama' || active.provider.id === 'deepseek' || active.provider.id === 'codex'
          ? active.provider.id
          : 'openai'
  if (
    active &&
    input.reasoningEffort &&
    !active.model.reasoningEffort &&
    modelOptions(active.provider, active.model).levels.includes(input.reasoningEffort)
  ) {
    config.providers = config.providers.map((p) =>
      p.id !== active.provider.id
        ? p
        : {
            ...p,
            models: p.models.map((m) =>
              m.id !== active.model.id ? m : { ...m, reasoningEffort: input.reasoningEffort },
            ),
          },
    )
  }
  delete config.reasoningEffort
  return config
}

export function applyModelOptions(config: ProviderConfig, body: Record<string, any>, override?: string) {
  const provider = config.providers?.find((p) => p.id === config.activeProviderId)
  const model = provider?.models.find((m) => m.id === config.model)
  if (!provider || !model) return false
  const options = modelOptions(provider, model)
  const effort = override ?? config.reasoningEffort ?? options.effort
  const patches: NamedJsonMergePatch[] = []
  if (effort && options.levels.includes(effort)) {
    patches.push({
      option: 'reasoningLevel',
      patch: compileModelOptionMap(options.map, 'reasoningLevel').evaluate(effort),
    })
  }
  if (model.maxOutputTokens || provider.templateId || model.useRecommendedConfig) {
    patches.push({
      option: 'maxOutputTokens',
      patch: compileModelOptionMap(options.limitMap, 'maxOutputTokens').evaluate(options.limit),
    })
  }
  if (patches.length) {
    const result = applyOrderedJsonMergePatches(body, patches)
    for (const key of Object.keys(body)) if (!(key in result)) delete body[key]
    for (const [key, value] of Object.entries(result)) {
      if (key !== '__proto__') body[key] = value
    }
  }
  return true
}
