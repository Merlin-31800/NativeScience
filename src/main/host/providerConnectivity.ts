import { probeCodexAccount } from './codexAccount'
import { buildCompletionProbe } from './providerProbe'
import type { ApiFormat } from '../../shared/types'

export async function testProviderConnectivity(params: { baseURL: string; apiKey?: string; apiFormat: string; modelId?: string }): Promise<unknown> {
    const { baseURL, apiKey = '', apiFormat, modelId } = params
    const startTime = Date.now()
    if (apiFormat === 'codex_app_server') {
      const { account } = await probeCodexAccount()
      const error = account.error ?? (modelId && !account.models.includes(modelId) ? '当前账号的 Codex 模型列表中没有该模型。' : undefined)
      return { success: !error, latencyMs: Date.now() - startTime, ...(error && { error }) }
    }
    const cleanBase = (baseURL || '').replace(/\/+$/, '')

    if (!cleanBase) {
      return { success: false, latencyMs: 0, error: 'Base URL 不能为空' }
    }

    try {
      // 请求构造与模型可用性探测共用同一处(providerProbe.buildCompletionProbe),避免两处漂移
      const { url: targetUrl, headers, body } = buildCompletionProbe(
        cleanBase,
        apiFormat as ApiFormat,
        apiKey,
        modelId || (apiFormat === 'anthropic_messages' ? 'claude-3-5-haiku-20241022' : 'gpt-4o-mini')
      )

      const res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000)
      })

      const latencyMs = Date.now() - startTime

      if (res.ok) {
        return { success: true, latencyMs, statusCode: res.status }
      } else {
        const errorText = await res.text().catch(() => '')
        let shortMsg = `HTTP ${res.status}`
        try {
          const parsed = JSON.parse(errorText)
          if (parsed.error?.message) shortMsg += `: ${parsed.error.message}`
          else if (parsed.message) shortMsg += `: ${parsed.message}`
        } catch {
          if (errorText) shortMsg += `: ${errorText.slice(0, 100)}`
        }
        return { success: false, latencyMs, statusCode: res.status, error: shortMsg }
      }
    } catch (err: any) {
      const latencyMs = Date.now() - startTime
      let errorMsg = err.message || String(err)
      if (err.name === 'TimeoutError' || errorMsg.includes('aborted')) {
        errorMsg = '请求超时 (超过 6 秒未响应)'
      }
      return { success: false, latencyMs, error: errorMsg }
    }
}
