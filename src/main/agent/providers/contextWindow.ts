import type { ProviderConfig } from '../../../shared/types'
import { resolveModelContextWindow } from '../../../shared/models'

/** '1M' tag 推断出的窗口大小（保留导出，供既有引用）。 */
export const TAG_1M_CONTEXT_WINDOW = 1_000_000

/**
 * 从 provider 配置解析当前模型的上下文窗口（token）。
 *
 * 优先级：active model 的显式 `contextWindowTokens` 或窗口 tag（'1M'/'200K'/'128K'…）
 * → ProviderConfig 级 `contextWindowTokens` → undefined（由 ContextCompactor 落到默认 128k）。
 *
 * provider/model 选择：activeProviderId 命中优先，否则取第一个 enabled provider；
 * model 同理（activeModelId 命中优先，否则该 provider 的第一个模型）。
 */
export function resolveContextWindowTokens(config?: ProviderConfig): number | undefined {
  if (!config) return undefined
  const providers = config.providers ?? []
  const provider =
    providers.find((p) => p.id === config.activeProviderId) ?? providers.find((p) => p.enabled)
  const models = provider?.models ?? []
  const model = models.find((m) => m.id === config.activeModelId) ?? models[0]

  if (model) {
    const declared = resolveModelContextWindow(model)
    if (declared !== undefined) return declared
  }
  if (typeof config.contextWindowTokens === 'number' && config.contextWindowTokens > 0) {
    return config.contextWindowTokens
  }
  return undefined
}
