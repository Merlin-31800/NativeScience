import { configuredProviders } from '../../shared/modelAvailability'
import type { ModelProvider, ProviderConfig } from '../../shared/types'

// The browser sidecar accepts HTTP credentials only. Refuse before its defaults
// can route a Codex model name, workspace goal or browser contents to another service.
export function assertBrowserModelSupported(config: ProviderConfig): void {
  if (config.activeProviderId === 'codex' || config.providerType === 'codex') {
    throw new Error('浏览器任务不支持 Codex（ChatGPT 登录），请先选择支持浏览器任务的模型。')
  }
}

// A bare model name may identify different accounts. The UI supplies both IDs.
// Keep legacy calls for unambiguous choices, but fail closed on duplicate names.
export function providerForSwitch(config: ProviderConfig, modelId: string, providerId?: string): ModelProvider | undefined {
  const matches = configuredProviders(config.providers).filter(provider =>
    (providerId === undefined || provider.id === providerId) &&
    provider.models.some(model => model.id === modelId)
  )
  return matches.length === 1 ? matches[0] : undefined
}
