import type { ModelItem, ModelProvider } from './types'
import { getEnabledModelsGrouped, isCodexProvider } from './models'

/**
 * 模型可用性校验的契约层。
 *
 * 背景（实测证据，2026-11-08）：
 * - `GET https://api.deepseek.com/models` 只列 `deepseek-flash` / `deepseek-v4-pro`，
 *   但 `deepseek-v4.1-flash-expires-on-0910` 实际可用（POST 200，响应 `model=deepseek-flash`）
 *   —— 供应商的列表端点**不是穷尽的**，别名/带日期后缀的 id 可以正常调用。
 * - `deepseek-v4.1-flash` 被拒：HTTP 400「The supported API model names are deepseek-flash,
 *   deepseek-v4-pro」—— 配置里存在**真的不存在**的模型 id。
 *
 * 因此「真实」不能靠列表成员判定，只能靠**一次真实调用**判定：列表命中算快路（免费），
 * 未命中再逐个 ping；判定为不存在的模型在下拉里隐藏。
 */

export type ModelAvailabilityStatus =
  /** 已确证可调用（列表命中，或 ping 返回 2xx）。 */
  | 'ok'
  /** 供应商明确拒绝该模型名（不存在/未开通）→ 隐藏。 */
  | 'invalid-model'
  /** 凭据被拒（401/403）→ 隐藏整个供应商分组。 */
  | 'unauthorized'
  /** 连接层不可达（ECONNREFUSED/ENOTFOUND 等）→ 隐藏整个供应商分组。 */
  | 'unreachable'
  /** 证据不足（超时/429/5xx/无法解析）→ **保留**，不冤枉慢模型。 */
  | 'unknown'

export type ProviderAvailabilityStatus = 'ok' | 'no-key' | 'unauthorized' | 'unreachable' | 'unknown'

export interface ModelAvailability {
  modelId: string
  status: ModelAvailabilityStatus
  /** 供应商解析后的模型 id；别名命中时与请求 id 不同（如 …-expires-on-0910 → deepseek-flash）。 */
  resolvedModelId?: string
  error?: string
  checkedAt: number
}

export interface ProviderAvailability {
  providerId: string
  status: ProviderAvailabilityStatus
  error?: string
  checkedAt: number
  /** 仅覆盖该供应商下 enabled 的模型；整组被拒时为空数组。 */
  models: ModelAvailability[]
}

export interface AvailabilityReport {
  checkedAt: number
  providers: ProviderAvailability[]
}

/** 已判定不可用（应隐藏整组）的供应商状态。 */
export function isProviderUnavailable(availability?: ProviderAvailability): boolean {
  if (!availability) return false
  return (
    availability.status === 'no-key' ||
    availability.status === 'unauthorized' ||
    availability.status === 'unreachable'
  )
}

export interface AvailableModelGroup {
  provider: ModelProvider
  models: ModelItem[]
}

/**
 * 私网/本机地址：这类推理服务（Ollama / LM Studio / vLLM / llama.cpp）不需要凭据，
 * 未启动时表现为连接被拒。漏判会把「无 key 但可用」的自建服务整组隐藏。
 */
const LOCAL_HOST =
  /(?:^|\/\/)(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|[a-z0-9-]+\.local)(?::|\/|$)/i

export function isLocalBaseURL(baseURL: string): boolean {
  return LOCAL_HOST.test(baseURL || '')
}

export function configuredProviders(providers: ModelProvider[] = []): ModelProvider[] {
  return providers
    .filter((p) => {
      if (!p.enabled) return false
      if (p.id === 'codex' || p.apiFormat === 'codex_app_server') return isCodexProvider(p)
      return p.baseURL?.trim() && (p.apiKey?.trim() || isLocalBaseURL(p.baseURL.trim()))
    })
    .map((p) => ({
      ...p,
      models: (p.models ?? []).filter(
        (m) => m.enabled && m.id?.trim() && !(m.id === 'default-model' && m.name === 'Default Model'),
      ),
    }))
    .filter((p) => p.models.length > 0)
}

export function selectAvailableModelGroups(
  providers: ModelProvider[] | undefined,
  report?: AvailabilityReport,
): AvailableModelGroup[] {
  const groups = getEnabledModelsGrouped(configuredProviders(providers))
  const byProvider = new Map(report?.providers.map((entry) => [entry.providerId, entry]))
  return groups.flatMap(({ provider, models }) => {
    const availability = byProvider.get(provider.id)
    if (isProviderUnavailable(availability)) return []
    const statuses = new Map(availability?.models.map((entry) => [entry.modelId, entry.status]))
    const kept = models.filter((m) => {
      const status = statuses.get(m.id)
      if (provider.id === 'ollama' && provider.group === 'preset' && ['llama3.2', 'qwen2.5-coder'].includes(m.id))
        return status === 'ok'
      return status !== 'invalid-model' && status !== 'unauthorized' && status !== 'unreachable'
    })
    return kept.length ? [{ provider, models: kept }] : []
  })
}
