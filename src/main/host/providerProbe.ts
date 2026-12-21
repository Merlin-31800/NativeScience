import type { ApiFormat } from '../../shared/types'
import type { ModelAvailabilityStatus, ProviderAvailabilityStatus } from '../../shared/modelAvailability'

/**
 * 供应商探测的**纯**部分：请求构造与失败归类。
 * 无副作用、无网络，便于单测锁定 URL/请求体与状态码语义
 * （`providerConnectivity.ts` 的「测速」按钮复用同一构造器，避免两处漂移）。
 */

export interface ProbeRequest {
  url: string
  headers: Record<string, string>
  body?: unknown
}

export { isLocalBaseURL } from '../../shared/modelAvailability'

function trimBase(baseURL: string): string {
  return (baseURL || '').trim().replace(/\/+$/, '')
}

function authHeaders(apiFormat: ApiFormat, apiKey: string): Record<string, string> {
  if (apiFormat === 'codex_app_server') throw new Error('Codex requires its app server')
  if (apiFormat.startsWith('google_')) return { 'x-goog-api-key': apiKey }
  if (apiFormat === 'anthropic_messages') {
    // x-api-key 始终发送（含空值），与重构前的「测速」行为逐字一致
    return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) }
  }
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
}

/** 最小推理请求：1 个 token 的 ping，用来确证「这个模型名真的能调」。 */
export function buildCompletionProbe(
  baseURL: string,
  apiFormat: ApiFormat,
  apiKey: string,
  modelId: string
): ProbeRequest {
  const base = trimBase(baseURL)
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...authHeaders(apiFormat, apiKey) }

  if (apiFormat.startsWith('google_')) {
    return { url: base + '/models/' + encodeURIComponent(modelId) + ':generateContent', headers,
      body: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } } }
  }
  if (apiFormat === 'anthropic_messages') {
    return {
      url:
        base.endsWith('/v1/messages') || base.endsWith('/messages') ? base : base.endsWith('/v1') ? base + '/messages' : base + '/v1/messages',
      headers,
      body: { model: modelId, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
    }
  }
  if (apiFormat === 'responses') {
    return {
      url: base.endsWith('/responses') ? base : `${base}/responses`,
      headers,
      body: { model: modelId, input: [{ role: 'user', content: 'ping' }], max_output_tokens: 1 }
    }
  }
  return {
    url: base.endsWith('/chat/completions') ? base : `${base}/chat/completions`,
    headers,
    body: { model: modelId, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }
  }
}

/**
 * 模型列表端点。OpenAI 兼容系的 baseURL 已含版本段（`…/v1`），直接拼 `/models`；
 * Anthropic 系的 baseURL 通常是裸域名，需补 `/v1`。
 * 猜错也无害：404/405 会退化为逐个 ping。
 */
export function buildModelsListRequest(baseURL: string, apiFormat: ApiFormat, apiKey: string): ProbeRequest {
  let base = trimBase(baseURL)
  base = base.replace(/\/(?:chat\/completions|responses|v1\/messages|models)$/i, '')
  const url =
    apiFormat === 'anthropic_messages'
      ? /\/v\d+$/.test(base)
        ? `${base}/models`
        : `${base}/v1/models`
      : `${base}/models`
  return { url, headers: authHeaders(apiFormat, apiKey) }
}

/** 从各家列表响应里取模型 id；形状不认识时返回 undefined（= 无从判定，退化为逐个 ping）。 */
export function extractModelIds(payload: unknown): string[] | undefined {
  const json = payload as { data?: unknown; models?: unknown } | null
  if (!json || typeof json !== 'object') return undefined
  const rows = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : undefined
  if (!rows) return undefined
  const ids: string[] = []
  for (const row of rows) {
    const entry = row as { id?: unknown; name?: unknown }
    const id = typeof entry?.id === 'string' ? entry.id : typeof entry?.name === 'string' ? entry.name : undefined
    if (id) ids.push(id.replace(/^models\//, ''))
  }
  return ids
}

/**
 * 供应商明确指认「模型名不存在」的措辞（DeepSeek/OpenAI 实测措辞）。
 *
 * 必须**排除参数类 400**：OpenAI o 系列 / GPT-5.x 对 `max_tokens` 回
 * 「Unsupported parameter: 'max_tokens' is not supported with this model. Use
 * 'max_completion_tokens' instead.」——本仓 runtime 正因此改用 max_completion_tokens
 * （见 src/packages/ai-provider/registry.ts）。把这类文案算作「模型不存在」会把可用的
 * 真实模型隐藏掉，是本功能最坏的失败方向。
 */
const INVALID_MODEL_HINT =
  /(supported\s+api\s+model|model[_ ]not[_ ]found|(?:invalid|unknown|unsupported|no\s+such)\s+model|model[^.\n]{0,60}(?:does\s+not\s+exist|not\s+exist|not\s+found|is\s+not\s+available|is\s+unavailable))/i

/**
 * HTTP 失败归类。只有**供应商明确指认模型名**才判 `invalid-model`（隐藏）；
 * 其余（429/5xx/参数类 400/看不懂的 400）判 `unknown`（保留）—— 证据不足不冤枉模型。
 */
export function classifyHttpFailure(status: number, bodyText: string): ModelAvailabilityStatus {
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 404) return 'invalid-model'
  if (status === 400 && INVALID_MODEL_HINT.test(bodyText || '')) return 'invalid-model'
  return 'unknown'
}

function errorCode(err: unknown): string | undefined {
  const direct = (err as { code?: unknown })?.code
  if (typeof direct === 'string') return direct
  const cause = (err as { cause?: { code?: unknown } })?.cause
  return typeof cause?.code === 'string' ? cause.code : undefined
}

/**
 * 明确表示「端点不存在」的错误码（大小写与措辞随运行时不同：Node/undici 用 POSIX `ECONNREFUSED`，
 * Bun 用友好名 `ConnectionRefused` —— 实测于本机未启动的 Ollama）。
 */
const UNREACHABLE_CODE = /^(?:econnrefused|connectionrefused|enotfound|hostnotfound|nameornotknown)$/i
/**
 * 连接失败文案兜底：不同运行时（Node/undici、Bun、Electron 工具进程）的措辞与 code 挂载位置不同。
 * `fetch failed` 是 undici 的网络层失败专用文案 —— HTTP 4xx/5xx 会作为 Response 返回而非抛出，
 * 因此它只可能来自 DNS/连接/TLS/代理失败（abort 与 timeout 另有 name）。
 * ECONNRESET / EAI_AGAIN / EHOSTUNREACH / ENETUNREACH 等**瞬时**故障不在此列：那是「暂时连不上」，
 * 不是「端点不存在」，判 unreachable 会让整组模型被隐藏 10 分钟。
 */
const UNREACHABLE_MESSAGE =
  /(econnrefused|enotfound|connection refused|unable to connect|could not connect|failed to connect|fetch failed|name or service not known)/i

/**
 * 网络层失败归类。连接被拒/域名解析不到 = 端点不存在（隐藏整组）；
 * 超时/中断/瞬时故障 = 证据不足（保留）—— 慢不等于假，抖动不等于不存在。
 *
 * 有错误码时**只信错误码**：undici 把底层错误包成通用文案 `fetch failed`，
 * 若再拿文案兜底，ECONNRESET/EAI_AGAIN 这类瞬时故障会被通用文案误判成「端点不存在」。
 */
export function classifyFetchError(err: unknown): ProviderAvailabilityStatus {
  const name = (err as { name?: string })?.name
  if (name === 'TimeoutError' || name === 'AbortError') return 'unknown'
  const code = errorCode(err)
  if (code) return UNREACHABLE_CODE.test(code) ? 'unreachable' : 'unknown'
  const cause = (err as { cause?: { message?: unknown } })?.cause
  const message = `${(err as Error)?.message || ''} ${typeof cause?.message === 'string' ? cause.message : ''}`
  if (UNREACHABLE_MESSAGE.test(message)) return 'unreachable'
  return 'unknown'
}

/** 失败摘要：把供应商返回的正文压成一行，便于在 UI/日志里说明「为什么被隐藏」。 */
export function describeProbeFailure(status: number, bodyText: string): string {
  let detail = ''
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string }; message?: string }
    detail = parsed?.error?.message || parsed?.message || ''
  } catch {
    detail = (bodyText || '').trim()
  }
  detail = detail.replace(/\s+/g, ' ').trim().slice(0, 160)
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`
}
