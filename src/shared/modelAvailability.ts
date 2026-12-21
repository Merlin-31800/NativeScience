import type { ModelItem, ModelProvider } from './types'
import { getEnabledModelsGrouped } from './models'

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
 * 只保留「真实可用」的模型分组：
 * - 供应商被判定不可用（无 key / 凭据被拒 / 不可达）→ 整组不出现；
 *   例外：当前会话正在使用的供应商始终保留（否则界面会像丢了自己的选择）。
 * - 模型被判定不存在，或该模型上凭据被拒（单模型 403：无该模型权限）→ 不出现；
 *   例外：当前选中的模型始终保留。
 * - `unknown` 一律保留（证据不足不等于假）。
 *
 * 被剔除的条目不在列表里另做汇总提示（对齐 ZCode：列表只呈现可用项，
 * 需要解释时挂在具体条目上，而不是在列表底部堆计数与重试入口）。
 */
export function selectAvailableModelGroups(
  providers: ModelProvider[] | undefined,
  report: AvailabilityReport | undefined,
  active: { modelId?: string; providerId?: string } = {}
): AvailableModelGroup[] {
  const base = getEnabledModelsGrouped(providers)
  if (!report) return base

  const byProvider = new Map(report.providers.map((entry) => [entry.providerId, entry]))
  const groups: AvailableModelGroup[] = []

  for (const { provider, models } of base) {
    const availability = byProvider.get(provider.id)
    if (isProviderUnavailable(availability) && active.providerId !== provider.id) continue

    const modelAvailability = new Map((availability?.models ?? []).map((entry) => [entry.modelId, entry]))
    const kept = models.filter((model) => {
      const isActiveModel =
        model.id === active.modelId && (!active.providerId || active.providerId === provider.id)
      if (isActiveModel) return true
      const status = modelAvailability.get(model.id)?.status
      return status !== 'invalid-model' && status !== 'unauthorized'
    })

    if (kept.length > 0) groups.push({ provider, models: kept })
  }

  return groups
}
