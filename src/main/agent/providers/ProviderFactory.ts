import { ILLMProvider, OpenAICompatibleProvider } from './LLMProvider'
import { AnthropicProvider } from './AnthropicProvider'
import { GeminiProvider } from './GeminiProvider'
import { OllamaProvider } from './OllamaProvider'
import { CodexProvider } from './CodexProvider'
import { ResponsesProvider } from './ResponsesProvider'
import { ProviderConfig, ApiFormat } from '@shared/types'
import { findActiveModelAndProvider, isCodexProvider } from '../../../../src/shared/models'

export function createProvider(config: ProviderConfig): ILLMProvider {
  let activeFormat: ApiFormat | undefined = (config as ProviderConfig & { apiFormat?: ApiFormat }).apiFormat
  const requestedProvider = config.activeProviderId || config.providerType
  const requestedModel = config.activeModelId || config.model
  const codexRequested = requestedProvider === 'codex' || activeFormat === 'codex_app_server'
  let effectiveConfig = { ...config }

  // 1. If multi-provider configuration is present, resolve active provider
  if (config.providers && config.providers.length > 0) {
    const resolved = findActiveModelAndProvider(
      config.providers,
      requestedModel,
      codexRequested ? 'codex' : config.activeProviderId
    )
    // A missing Codex model must never fall through to a same-named HTTP model.
    if (codexRequested || resolved?.provider.id === 'codex' || resolved?.provider.apiFormat === 'codex_app_server') {
      if (!resolved || !isCodexProvider(resolved.provider) ||
          (config.activeProviderId && config.activeProviderId !== 'codex') ||
          (requestedModel && resolved.model.id !== requestedModel)) {
        throw new Error('Codex 模型不可用，请检查登录状态并重新选择模型。')
      }
      return new CodexProvider(resolved.model.id, resolved.model.maxOutputTokens)
    }
    if (resolved) {
      const { provider, model } = resolved
      activeFormat = provider.apiFormat
      effectiveConfig = {
        ...config,
        baseURL: provider.baseURL,
        apiKey: provider.apiKey,
        model: model.id,
        activeModelId: model.id,
        activeProviderId: provider.id,
        providerType: provider.id as any
      }
    }
  }

  if (codexRequested) return new CodexProvider(requestedModel || '')

  // 2. Dispatch based on explicit apiFormat
  if (activeFormat?.startsWith('google_')) {
    return new GeminiProvider({...effectiveConfig, geminiApiKey: effectiveConfig.apiKey})
  }
  if (activeFormat === 'anthropic_messages') {
    return new AnthropicProvider(effectiveConfig)
  }
  if (activeFormat === 'responses') {
    return new ResponsesProvider(effectiveConfig)
  }
  if (activeFormat === 'chat_completions') {
    if (effectiveConfig.activeProviderId === 'ollama' || (!effectiveConfig.activeProviderId && effectiveConfig.providerType === 'ollama')) {
      return new OllamaProvider({
        ...effectiveConfig,
        baseURL: effectiveConfig.baseURL || 'http://localhost:11434/v1',
        apiKey: effectiveConfig.apiKey || 'ollama'
      })
    }
    return new OpenAICompatibleProvider(effectiveConfig)
  }

  // 3. Fallback to legacy providerType
  switch (effectiveConfig.providerType) {
    case 'anthropic':
      return new AnthropicProvider(effectiveConfig)
    case 'gemini':
      return new GeminiProvider(effectiveConfig)
    case 'ollama':
      return new OllamaProvider(effectiveConfig)
    case 'deepseek':
      return new OpenAICompatibleProvider({
        ...effectiveConfig,
        baseURL: 'https://api.deepseek.com/v1',
        apiKey: effectiveConfig.apiKey
      })
    case 'openai':
    case 'openai-compatible':
    default:
      return new OpenAICompatibleProvider(effectiveConfig)
  }
}

