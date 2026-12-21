import { probeCodexAccount } from './codexAccount'
import { isCodexProvider } from '../../shared/models'
import { selectAvailableModelGroups } from '../../shared/modelAvailability'
import { createHash } from 'node:crypto'
import type { ModelProvider, ProviderConfig } from '../../shared/types'
import type {
  AvailabilityReport,
  ModelAvailability,
  ProviderAvailability,
  ProviderAvailabilityStatus
} from '../../shared/modelAvailability'
import {
  buildCompletionProbe,
  buildModelsListRequest,
  classifyFetchError,
  classifyHttpFailure,
  describeProbeFailure,
  extractModelIds,
  isLocalBaseURL
} from './providerProbe'

/**
 * 模型可用性探测：把「配置里写着」变成「真的能调」。
 *
 * 判定策略（依据见 shared/modelAvailability.ts 的实测注释）：
 * 1. `GET {base}/models` 取实时列表 —— 命中即确证，免费。
 * 2. 未命中的模型逐个 1-token ping —— 供应商列表**非穷尽**（别名/日期后缀 id 不在列表里但可用），
 *    只有真实调用才能区分「别名」与「不存在的模型名」。
 * 3. 判 `unknown`（超时/429/5xx）一律保留：证据不足不等于假。
 *
 * 成本：每个未命中列表的 enabled 模型一次 max_tokens=1 请求；结果缓存 10 分钟，
 * 配置变更靠 `availabilityFingerprint` 自然失效（指纹覆盖 baseURL/apiFormat/key/启用模型集），
 * 另有整份报告的墙钟上限，保证不会超过宿主 30s 调用上限而让功能整体失效。
 */

export const AVAILABILITY_TTL_MS = 10 * 60 * 1000
/** 宿主调用上限（AgentHostClient.ts 的 30s）；报告必须在它之内返回，否则 IPC reject、功能整体失效。 */
export const HOST_CALL_BUDGET_MS = 30_000

export interface ProbeTimeouts {
  list: number
  model: number
  deadline: number
}

export const DEFAULT_PROBE_TIMEOUTS: ProbeTimeouts = {
  list: 8_000,
  model: 8_000,
  // 25 个未命中列表的模型 / 并发 4 × 8s = 64s，远超宿主 30s 上限，必须自己兜住总墙钟：
  // 截止时刻之后不再发请求，未完成的模型一律 unknown（保留）。
  deadline: 12_000
}

/** 单供应商单次探测的 ping 上限，避免大配置一次打出几十个请求。 */
const MAX_MODEL_PROBES = 25
const MODEL_PROBE_CONCURRENCY = 4

let cache: { fingerprint: string; report: AvailabilityReport } | undefined
let inFlight: { fingerprint: string; promise: Promise<AvailabilityReport> } | undefined

export function invalidateAvailabilityCache(): void {
  cache = undefined
  inFlight = undefined
}

function keyFingerprint(apiKey: string): string {
  return apiKey ? createHash('sha256').update(apiKey).digest('hex').slice(0, 16) : ''
}

/** 只覆盖 enabled 供应商的 enabled 模型 —— 也就是下拉里可能出现的全部候选。 */
export function probeTargets(config: ProviderConfig): ModelProvider[] {
  return (config.providers || []).filter(
    (provider) => provider.enabled && (provider.models || []).some((model) => model.enabled)
  )
}

export function availabilityFingerprint(providers: ModelProvider[]): string {
  return JSON.stringify(
    providers.map((provider) => ({
      id: provider.id,
      base: provider.baseURL,
      format: provider.apiFormat,
      key: keyFingerprint(provider.apiKey || ''),
      models: (provider.models || []).filter((model) => model.enabled).map((model) => model.id)
    }))
  )
}

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      out[index] = await run(items[index])
    }
  })
  await Promise.all(workers)
  return out
}

/** 剩余预算；<=0 表示已过截止时刻，不再发起新请求。 */
function budget(deadline: number, cap: number): number {
  return Math.min(cap, deadline - Date.now())
}

/** 已确证可调用 / 被拒 / 证据不足。 */
async function probeModel(
  provider: ModelProvider,
  modelId: string,
  checkedAt: number,
  deadline: number,
  timeouts: ProbeTimeouts
): Promise<ModelAvailability> {
  const timeout = budget(deadline, timeouts.model)
  if (timeout <= 0) return { modelId, status: 'unknown', checkedAt }
  const request = buildCompletionProbe(provider.baseURL, provider.apiFormat, provider.apiKey || '', modelId)
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(timeout)
    })
    if (response.ok) {
      const payload = (await response.json().catch(() => null)) as { model?: unknown } | null
      return {
        modelId,
        status: 'ok',
        ...(typeof payload?.model === 'string' ? { resolvedModelId: payload.model } : {}),
        checkedAt
      }
    }
    const text = await response.text().catch(() => '')
    return {
      modelId,
      status: classifyHttpFailure(response.status, text),
      error: describeProbeFailure(response.status, text),
      checkedAt
    }
  } catch (error) {
    return {
      modelId,
      status: classifyFetchError(error) === 'unreachable' ? 'unreachable' : 'unknown',
      error: (error as Error)?.message || String(error),
      checkedAt
    }
  }
}

/** 列表端点：返回实时 id 集合；`undefined` = 该供应商没有可用列表端点 → 全量 ping。 */
async function fetchLiveModelIds(
  provider: ModelProvider,
  deadline: number,
  timeouts: ProbeTimeouts
): Promise<{ ok: true; ids?: string[] } | { ok: false; status: ProviderAvailabilityStatus; error?: string }> {
  const timeout = budget(deadline, timeouts.list)
  if (timeout <= 0) return { ok: false, status: 'unknown', error: '探测超时' }
  const request = buildModelsListRequest(provider.baseURL, provider.apiFormat, provider.apiKey || '')
  try {
    const response = await fetch(request.url, {
      method: 'GET',
      headers: request.headers,
      signal: AbortSignal.timeout(timeout)
    })
    if (response.ok) {
      const payload = await response.json().catch(() => null)
      return { ok: true, ids: extractModelIds(payload) }
    }
    // 404/405 = 供应商没有列表端点；401/403 = 列表被网关拦（但补全可能仍可用）。
    // 三种都退化为逐个 ping，避免「列表不可用」直接等于「整组不可用」。
    if ([401, 403, 404, 405].includes(response.status)) return { ok: true, ids: undefined }
    const text = await response.text().catch(() => '')
    return { ok: false, status: 'unknown', error: describeProbeFailure(response.status, text) }
  } catch (error) {
    return {
      ok: false,
      status: classifyFetchError(error),
      error: (error as Error)?.message || String(error)
    }
  }
}

async function probeProvider(
  provider: ModelProvider,
  checkedAt: number,
  deadline: number,
  timeouts: ProbeTimeouts
): Promise<ProviderAvailability> {
  const models = (provider.models || []).filter((model) => model.enabled)
  if (provider.id === 'codex' || provider.apiFormat === 'codex_app_server') {
    if (!isCodexProvider(provider)) {
      return { providerId: provider.id, status: 'unreachable', error: 'Codex 服务商配置不匹配', checkedAt, models: [] }
    }
    const { account, status } = await probeCodexAccount(budget(deadline, timeouts.list))
    const available = new Set(account.models)
    return {
      providerId: provider.id,
      status,
      checkedAt,
      ...(account.error && { error: account.error }),
      models: status === 'ok' ? models.map(model => ({
        modelId: model.id,
        status: available.has(model.id) ? 'ok' : 'invalid-model',
        checkedAt
      })) : []
    }
  }
  const base = (provider.baseURL || '').trim()
  if (!base) {
    return { providerId: provider.id, status: 'unreachable', error: '未配置 Base URL', checkedAt, models: [] }
  }
  // 云端供应商没填 Key = 用户从未配置过它，不发无凭据请求；本地服务无此概念，照常探测。
  if (!provider.apiKey && !isLocalBaseURL(base)) {
    return { providerId: provider.id, status: 'no-key', error: '未配置 API Key', checkedAt, models: [] }
  }

  const listing = await fetchLiveModelIds(provider, deadline, timeouts)
  if (!listing.ok) {
    return { providerId: provider.id, status: listing.status, error: listing.error, checkedAt, models: [] }
  }

  const liveIds = listing.ids ? new Set(listing.ids) : undefined
  const pending = models.filter((model) => !liveIds?.has(model.id))
  const probed = new Map(
    (
      await mapLimit(pending.slice(0, MAX_MODEL_PROBES), MODEL_PROBE_CONCURRENCY, (model) =>
        probeModel(provider, model.id, checkedAt, deadline, timeouts)
      )
    ).map((entry) => [entry.modelId, entry])
  )

  const results: ModelAvailability[] = models.map((model) => {
    if (liveIds?.has(model.id)) {
      return { modelId: model.id, status: 'ok', resolvedModelId: model.id, checkedAt }
    }
    return probed.get(model.id) ?? { modelId: model.id, status: 'unknown', checkedAt }
  })

  // 只要有一个模型确证可用，供应商就是可用的：单个模型的 403（无该模型权限）或一次瞬时
  // 连接失败都不该把用户其他能用的模型一起隐藏。
  const status: ProviderAvailabilityStatus = results.some((entry) => entry.status === 'ok')
    ? 'ok'
    : results.some((entry) => entry.status === 'unauthorized')
      ? 'unauthorized'
      : results.some((entry) => entry.status === 'unreachable')
        ? 'unreachable'
        : 'ok'
  return { providerId: provider.id, status, checkedAt, models: results }
}

async function runProbe(targets: ModelProvider[], timeouts: ProbeTimeouts): Promise<AvailabilityReport> {
  const checkedAt = Date.now()
  const deadline = checkedAt + timeouts.deadline
  const providers = await Promise.all(
    targets.map((provider) => probeProvider(provider, checkedAt, deadline, timeouts))
  )
  // checkedAt 记录「报告完成时刻」：TTL 从可用的那一刻起算，而不是从探测开始起算
  return { checkedAt: Date.now(), providers }
}

export async function probeProviderAvailability(
  config: ProviderConfig,
  /** timeouts 仅供测试注入，生产走 DEFAULT_PROBE_TIMEOUTS。 */
  options: { force?: boolean; timeouts?: Partial<ProbeTimeouts> } = {}
): Promise<AvailabilityReport> {
  const targets = probeTargets(config)
  const timeouts: ProbeTimeouts = { ...DEFAULT_PROBE_TIMEOUTS, ...(options.timeouts || {}) }
  const fingerprint = availabilityFingerprint(targets)
  if (!options.force && cache && cache.fingerprint === fingerprint) {
    if (Date.now() - cache.report.checkedAt < AVAILABILITY_TTL_MS) return cache.report
  }
  // 同一份配置的并发探测只跑一次（多个下拉实例同时打开时不该重复打网络）
  if (!options.force && inFlight && inFlight.fingerprint === fingerprint) return inFlight.promise

  const promise = runProbe(targets, timeouts)
    .then((report) => {
      // An account refresh or a newer probe can supersede a still-running request.
      if (inFlight?.promise === promise) cache = { fingerprint, report }
      return report
    })
    .finally(() => {
      if (inFlight?.promise === promise) inFlight = undefined
    })
  inFlight = { fingerprint, promise }
  return promise
}

/** Reuse only a matching, unexpired report. Sending never initiates an additional probe. */
export function rejectedActiveModel(config:ProviderConfig):boolean {
  if (!cache || !config.activeModelId || !config.activeProviderId || Date.now()-cache.report.checkedAt>=AVAILABILITY_TTL_MS) return false
  if (cache.fingerprint!==availabilityFingerprint(probeTargets(config))) return false
  return !selectAvailableModelGroups(config.providers,cache.report).some(g=>g.provider.id===config.activeProviderId &&
    g.models.some(m=>m.id===config.activeModelId))
}
