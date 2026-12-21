import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import type { ModelItem, ModelProvider, ProviderConfig } from '../src/shared/types'
import {
  isProviderUnavailable,
  selectAvailableModelGroups,
  type AvailabilityReport
} from '../src/shared/modelAvailability'
import {
  buildCompletionProbe,
  buildModelsListRequest,
  classifyFetchError,
  classifyHttpFailure,
  describeProbeFailure,
  extractModelIds,
  isLocalBaseURL
} from '../src/main/host/providerProbe'
import {
  DEFAULT_PROBE_TIMEOUTS,
  HOST_CALL_BUDGET_MS,
  availabilityFingerprint,
  invalidateAvailabilityCache,
  probeProviderAvailability,
  probeTargets
} from '../src/main/host/providerAvailability'

/**
 * 模型下拉「只显示真实模型」的契约与实现。
 *
 * 实测依据（2026-11-08，api.deepseek.com）：
 * - `GET /models` → 200，只列 `deepseek-flash` / `deepseek-v4-pro`；
 * - `POST /chat/completions` model=deepseek-v4.1-flash-expires-on-0910 → 200（响应 model=deepseek-flash）
 *   ⇒ 列表**非穷尽**，别名可用，不能靠成员判定；
 * - `POST /chat/completions` model=deepseek-v4.1-flash → 400「The supported API model names are
 *   deepseek-flash, deepseek-v4-pro, but you passed …」⇒ 只有真实调用能识别不存在的模型名。
 */

const model = (id: string, enabled = true): ModelItem => ({ id, name: id, enabled, tags: [] })

const provider = (over: Partial<ModelProvider> = {}): ModelProvider => ({
  id: 'p',
  name: 'P',
  enabled: true,
  baseURL: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  apiFormat: 'chat_completions',
  models: [model('m1')],
  ...over
})

const report = (providers: AvailabilityReport['providers']): AvailabilityReport => ({
  checkedAt: 1,
  providers
})

describe('selectAvailableModelGroups — 只保留确证可用的模型', () => {
  it('无校验数据时乐观渲染（不剔除任何条目）', () => {
    const view = selectAvailableModelGroups([provider()], undefined)
    expect(view).toHaveLength(1)
    expect(view[0].models.map((m) => m.id)).toEqual(['m1'])
  })

  it('无 key / 凭据被拒 / 不可达的供应商整组不出现', () => {
    for (const status of ['no-key', 'unauthorized', 'unreachable'] as const) {
      const view = selectAvailableModelGroups(
        [
          provider({ id: 'a', models: [model('x1'), model('x2')] }),
          provider({ id: 'b', models: [model('m1'), model('m2')] })
        ],
        report([
          { providerId: 'a', status, checkedAt: 1, models: [] },
          { providerId: 'b', status: 'ok', checkedAt: 1, models: [{ modelId: 'm1', status: 'ok', checkedAt: 1 }] }
        ])
      )
      expect(view.map((g) => g.provider.id)).toEqual(['b'])
      expect(isProviderUnavailable({ providerId: 'a', status, checkedAt: 1, models: [] })).toBe(true)
    }
  })

  it('当前正在使用的供应商即便被判不可用也保留（否则界面像丢了自己的选择）', () => {
    const view = selectAvailableModelGroups([provider({ id: 'a' })], report([
      { providerId: 'a', status: 'unreachable', checkedAt: 1, models: [] }
    ]), { modelId: 'm1', providerId: 'a' })
    expect(view.map((g) => g.provider.id)).toEqual(['a'])
  })

  it('被供应商明确拒绝的模型隐藏；unknown/unreachable 保留（证据不足不等于假）', () => {
    const view = selectAvailableModelGroups(
      [provider({ models: [model('fake'), model('slow'), model('alias')] })],
      report([
        {
          providerId: 'p',
          status: 'ok',
          checkedAt: 1,
          models: [
            { modelId: 'fake', status: 'invalid-model', error: 'HTTP 400', checkedAt: 1 },
            { modelId: 'slow', status: 'unknown', checkedAt: 1 },
            { modelId: 'alias', status: 'ok', resolvedModelId: 'real', checkedAt: 1 }
          ]
        }
      ])
    )
    expect(view[0].models.map((m) => m.id)).toEqual(['slow', 'alias'])
  })

  it('当前选中的模型即便校验失败也保留（必须能看见自己选了什么）', () => {
    const view = selectAvailableModelGroups(
      [provider({ models: [model('fake')] })],
      report([
        { providerId: 'p', status: 'ok', checkedAt: 1, models: [{ modelId: 'fake', status: 'invalid-model', checkedAt: 1 }] }
      ]),
      { modelId: 'fake', providerId: 'p' }
    )
    expect(view[0].models.map((m) => m.id)).toEqual(['fake'])
  })

  it('报告里没有条目的供应商按未知处理（保留），禁用项照旧被过滤', () => {
    const view = selectAvailableModelGroups(
      [
        provider({ id: 'missing' }),
        provider({ id: 'off', enabled: false }),
        provider({ id: 'nomodel', models: [model('m1', false)] })
      ],
      report([])
    )
    expect(view.map((g) => g.provider.id)).toEqual(['missing'])
  })

  it('某供应商的模型全被剔除时该分组不渲染', () => {
    const view = selectAvailableModelGroups(
      [provider({ models: [model('a'), model('b')] })],
      report([
        {
          providerId: 'p',
          status: 'ok',
          checkedAt: 1,
          models: [
            { modelId: 'a', status: 'invalid-model', checkedAt: 1 },
            { modelId: 'b', status: 'invalid-model', checkedAt: 1 }
          ]
        }
      ])
    )
    expect(view).toEqual([])
  })
})

describe('providerProbe — 请求构造（与「测速」按钮共用）', () => {
  it('chat_completions：POST {base}/chat/completions，Bearer 头，1 token ping', () => {
    const req = buildCompletionProbe('https://api.deepseek.com/', 'chat_completions', 'sk-x', 'deepseek-flash')
    expect(req.url).toBe('https://api.deepseek.com/chat/completions')
    expect(req.headers.Authorization).toBe('Bearer sk-x')
    expect(req.body).toEqual({
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1
    })
  })

  it('已含端点后缀的 base 不重复拼接（与 runtime 的 AnthropicProvider 宽松规则一致）', () => {
    expect(buildCompletionProbe('https://x/v1/chat/completions', 'chat_completions', 'k', 'm').url).toBe(
      'https://x/v1/chat/completions'
    )
    expect(buildCompletionProbe('https://x/v1/responses', 'responses', 'k', 'm').url).toBe('https://x/v1/responses')
    expect(buildCompletionProbe('https://x/v1/messages', 'anthropic_messages', 'k', 'm').url).toBe(
      'https://x/v1/messages'
    )
    // AnthropicProvider.ts:23-25 也接受以 /messages 结尾的 base
    expect(buildCompletionProbe('https://api.z.ai/api/anthropic/messages', 'anthropic_messages', 'k', 'm').url).toBe(
      'https://api.z.ai/api/anthropic/messages'
    )
  })

  it('anthropic_messages：x-api-key + anthropic-version；responses：max_output_tokens', () => {
    const anthropic = buildCompletionProbe('https://api.anthropic.com', 'anthropic_messages', 'sk-ant', 'claude-x')
    expect(anthropic.url).toBe('https://api.anthropic.com/v1/messages')
    expect(anthropic.headers['x-api-key']).toBe('sk-ant')
    expect(anthropic.headers['anthropic-version']).toBe('2023-06-01')
    expect(anthropic.body).toEqual({ model: 'claude-x', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] })

    const responses = buildCompletionProbe('https://api.openai.com/v1', 'responses', 'sk-y', 'gpt-x')
    expect(responses.url).toBe('https://api.openai.com/v1/responses')
    expect(responses.body).toEqual({ model: 'gpt-x', input: [{ role: 'user', content: 'ping' }], max_output_tokens: 1 })
  })

  it('无 key 时不带认证头', () => {
    expect(buildCompletionProbe('http://localhost:11434/v1', 'chat_completions', '', 'llama3.2').headers).toEqual({
      'Content-Type': 'application/json'
    })
  })

  it('列表端点：OpenAI 兼容 base 已含版本段；Anthropic 裸域名补 /v1', () => {
    expect(buildModelsListRequest('https://api.deepseek.com', 'chat_completions', 'k').url).toBe(
      'https://api.deepseek.com/models'
    )
    expect(buildModelsListRequest('https://api.openai.com/v1', 'chat_completions', 'k').url).toBe(
      'https://api.openai.com/v1/models'
    )
    expect(buildModelsListRequest('https://api.anthropic.com', 'anthropic_messages', 'k').url).toBe(
      'https://api.anthropic.com/v1/models'
    )
    expect(buildModelsListRequest('https://api.anthropic.com/v1', 'anthropic_messages', 'k').url).toBe(
      'https://api.anthropic.com/v1/models'
    )
    expect(buildModelsListRequest('https://api.z.ai/api/anthropic', 'anthropic_messages', 'k').url).toBe(
      'https://api.z.ai/api/anthropic/v1/models'
    )
    expect(buildModelsListRequest('http://localhost:11434/v1', 'chat_completions', '').url).toBe(
      'http://localhost:11434/v1/models'
    )
  })

  it('本地端点识别（无需 key 的推理服务，含私网/局域网）', () => {
    for (const url of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:1234/v1',
      'http://host.docker.internal:11434/v1',
      'http://192.168.1.50:11434/v1',
      'http://10.0.0.5:8000/v1',
      'http://172.16.3.9:8000/v1',
      'http://172.31.255.1/v1',
      'http://169.254.10.1/v1',
      'http://gpu-box.local:11434/v1'
    ]) {
      expect(isLocalBaseURL(url)).toBe(true)
    }
    for (const url of ['https://api.deepseek.com', 'https://localhost.example.com/v1', 'http://172.32.0.1/v1', 'http://11.0.0.1/v1']) {
      expect(isLocalBaseURL(url)).toBe(false)
    }
  })
})

describe('providerProbe — 失败归类（不冤枉模型 / 不放过假模型）', () => {
  it('401/403 = 凭据被拒；404 = 模型不存在', () => {
    expect(classifyHttpFailure(401, '')).toBe('unauthorized')
    expect(classifyHttpFailure(403, '{"error":{"message":"Request not allowed"}}')).toBe('unauthorized')
    expect(classifyHttpFailure(404, 'model not found')).toBe('invalid-model')
  })

  it('400 只在供应商明确指认模型名时判假（实测 DeepSeek 文案）', () => {
    expect(
      classifyHttpFailure(
        400,
        '{"error":{"message":"The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed deepseek-v4.1-flash."}}'
      )
    ).toBe('invalid-model')
    expect(classifyHttpFailure(400, '{"error":{"message":"Model foo does not exist","code":"model_not_found"}}')).toBe(
      'invalid-model'
    )
    expect(classifyHttpFailure(400, '{"error":{"message":"The model `gpt-9` is not found"}}')).toBe('invalid-model')
  })

  it('[P0 回归] 参数类 400 不得判成假模型：GPT-5.x/o 系列对 max_tokens 的拒绝文案', () => {
    // 本仓 runtime 正因此改用 max_completion_tokens（src/packages/ai-provider/registry.ts:21,187）
    expect(
      classifyHttpFailure(
        400,
        `{"error":{"message":"Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.","type":"invalid_request_error"}}`
      )
    ).toBe('unknown')
    expect(classifyHttpFailure(400, '{"error":{"message":"Non-streaming requests are not supported"}}')).toBe('unknown')
    expect(classifyHttpFailure(400, '{"error":{"message":"tools are not supported for this model"}}')).toBe('unknown')
    expect(classifyHttpFailure(400, '{"error":{"message":"max_tokens must be at least 1"}}')).toBe('unknown')
    expect(classifyHttpFailure(400, '{"error":{"message":"temperature out of range"}}')).toBe('unknown')
  })

  it('429/5xx 判 unknown（限流/服务端故障 ≠ 模型是假的）', () => {
    expect(classifyHttpFailure(429, 'rate limited')).toBe('unknown')
    expect(classifyHttpFailure(500, 'internal')).toBe('unknown')
    expect(classifyHttpFailure(503, 'unavailable')).toBe('unknown')
  })

  it('连接层错误 = 不可达；超时/中断/瞬时故障 = 证据不足', () => {
    expect(classifyFetchError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' }))).toBe('unreachable')
    expect(classifyFetchError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))).toBe('unreachable')
    expect(classifyFetchError(new TypeError('fetch failed'))).toBe('unreachable')
    // Bun 的措辞与友好错误码（无 cause，实测于本机未启动的 Ollama）
    expect(classifyFetchError(new Error('Unable to connect. Is the computer able to access the url?'))).toBe('unreachable')
    expect(
      classifyFetchError(
        Object.assign(new TypeError('Unable to connect. Is the computer able to access the url?'), {
          code: 'ConnectionRefused'
        })
      )
    ).toBe('unreachable')
    expect(classifyFetchError(new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.x.com') }))).toBe('unreachable')
    // 瞬时故障不得判不可达：否则一次抖动就把整组模型隐藏 10 分钟
    for (const code of ['ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT']) {
      expect(classifyFetchError(Object.assign(new TypeError('fetch failed'), { cause: { code } }))).toBe('unknown')
    }
    const timeout = new Error('timed out')
    timeout.name = 'TimeoutError'
    expect(classifyFetchError(timeout)).toBe('unknown')
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    expect(classifyFetchError(abort)).toBe('unknown')
    expect(classifyFetchError(new Error('socket hang up'))).toBe('unknown')
  })

  it('列表响应取 id：OpenAI/Anthropic data[].id、Gemini models[].name（去 models/ 前缀）', () => {
    expect(extractModelIds({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] })).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro'
    ])
    expect(extractModelIds({ models: [{ name: 'models/gemini-2.5-pro' }] })).toEqual(['gemini-2.5-pro'])
    expect(extractModelIds({ object: 'list' })).toBeUndefined()
    expect(extractModelIds('nope')).toBeUndefined()
  })

  it('失败摘要取供应商文案并压成一行', () => {
    expect(describeProbeFailure(400, '{"error":{"message":"  bad   model  "}}')).toBe('HTTP 400: bad model')
    expect(describeProbeFailure(502, 'plain body')).toBe('HTTP 502: plain body')
    expect(describeProbeFailure(500, '')).toBe('HTTP 500')
  })
})

describe('providerAvailability — 探测（列表快路 + 别名 ping）', () => {
  const realFetch = globalThis.fetch
  let calls: Array<{ url: string; init: RequestInit }> = []

  const jsonResponse = (status: number, payload: unknown) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
      text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload))
    }) as any

  const stubFetch = (handler: (url: string, init: RequestInit) => any) => {
    ;(globalThis as any).fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return handler(url, init)
    }
  }

  const config = (providers: ModelProvider[]): ProviderConfig => ({ providers, activeProviderId: providers[0]?.id })

  beforeEach(() => {
    calls = []
    invalidateAvailabilityCache()
  })
  afterEach(() => {
    ;(globalThis as any).fetch = realFetch
  })

  it('列表命中即确证：不再逐个 ping（1 次请求覆盖全部模型）', async () => {
    stubFetch((url) =>
      url.endsWith('/models')
        ? jsonResponse(200, { data: [{ id: 'm1' }, { id: 'm2' }] })
        : jsonResponse(500, 'should not be called')
    )
    const result = await probeProviderAvailability(
      config([provider({ models: [model('m1'), model('m2')] })])
    )
    expect(calls).toHaveLength(1)
    expect(result.providers[0].status).toBe('ok')
    expect(result.providers[0].models.map((m) => m.status)).toEqual(['ok', 'ok'])
  })

  it('别名场景（实测）：不在列表里但 ping 200 → 保留并记录解析后的模型名', async () => {
    stubFetch((url) => {
      if (url.endsWith('/models')) return jsonResponse(200, { data: [{ id: 'deepseek-flash' }] })
      const body = JSON.parse(String((calls[calls.length - 1].init as RequestInit).body)) as { model: string }
      return body.model === 'deepseek-v4.1-flash-expires-on-0910'
        ? jsonResponse(200, { model: 'deepseek-flash' })
        : jsonResponse(400, { error: { message: `unsupported model ${body.model}` } })
    })
    const result = await probeProviderAvailability(
      config([
        provider({
          models: [model('deepseek-flash'), model('deepseek-v4.1-flash-expires-on-0910'), model('deepseek-v4.1-flash')]
        })
      ])
    )
    const byId = new Map(result.providers[0].models.map((m) => [m.modelId, m]))
    expect(byId.get('deepseek-flash')?.status).toBe('ok')
    expect(byId.get('deepseek-v4.1-flash-expires-on-0910')).toMatchObject({
      status: 'ok',
      resolvedModelId: 'deepseek-flash'
    })
    expect(byId.get('deepseek-v4.1-flash')?.status).toBe('invalid-model')
    expect(byId.get('deepseek-v4.1-flash')?.error).toContain('HTTP 400')
  })

  it('列表端点 404（供应商无列表能力）→ 退化为逐个 ping', async () => {
    stubFetch((url, init) =>
      url.endsWith('/models')
        ? jsonResponse(404, 'no such endpoint')
        : jsonResponse(200, { model: 'm1' })
    )
    const result = await probeProviderAvailability(config([provider()]))
    expect(calls.map((c) => c.url)).toEqual(['https://api.example.com/v1/models', 'https://api.example.com/v1/chat/completions'])
    expect(result.providers[0].models[0].status).toBe('ok')
  })

  it('连接被拒（Ollama 未启动）→ unreachable', async () => {
    stubFetch(() => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    })
    const result = await probeProviderAvailability(
      config([provider({ id: 'ollama', baseURL: 'http://localhost:11434/v1', apiKey: '' })])
    )
    expect(result.providers[0].status).toBe('unreachable')
  })

  it('远端无 key = 未配置：判 no-key 且不发任何请求；本地无 key 照常探测', async () => {
    stubFetch(() => jsonResponse(200, { data: [{ id: 'llama3.2' }] }))
    const result = await probeProviderAvailability(
      config([
        provider({ id: 'anthropic', apiKey: '' }),
        provider({ id: 'ollama', baseURL: 'http://localhost:11434/v1', apiKey: '', models: [model('llama3.2')] })
      ])
    )
    expect(result.providers[0]).toMatchObject({ providerId: 'anthropic', status: 'no-key' })
    expect(calls.map((c) => c.url)).toEqual(['http://localhost:11434/v1/models'])
    expect(result.providers[1]).toMatchObject({ providerId: 'ollama', status: 'ok' })
  })

  it('超时（慢模型）判 unknown → 界面保留，不误杀', async () => {
    stubFetch((url) => {
      if (url.endsWith('/models')) return jsonResponse(200, { data: [] })
      const err = new Error('The operation was aborted due to timeout')
      err.name = 'TimeoutError'
      throw err
    })
    const result = await probeProviderAvailability(config([provider()]))
    expect(result.providers[0].status).toBe('ok')
    expect(result.providers[0].models[0].status).toBe('unknown')
  })

  it('列表 401/403（网关拦住列表，补全仍可能可用）→ 退化为逐个 ping', async () => {
    stubFetch((url) =>
      url.endsWith('/models') ? jsonResponse(401, { error: { message: 'invalid api key' } }) : jsonResponse(200, { model: 'm1' })
    )
    const result = await probeProviderAvailability(config([provider()]))
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.example.com/v1/models',
      'https://api.example.com/v1/chat/completions'
    ])
    expect(result.providers[0]).toMatchObject({ status: 'ok' })
  })

  it('[P1 回归] 单个模型 403（无该模型权限）不得把整组判成 unauthorized', async () => {
    stubFetch((url, init) => {
      if (url.endsWith('/models')) return jsonResponse(200, { data: [{ id: 'ok-model' }] })
      const body = JSON.parse(String(init.body)) as { model: string }
      return body.model === 'no-access' ? jsonResponse(403, { error: { message: 'permission denied' } }) : jsonResponse(200, {})
    })
    const result = await probeProviderAvailability(
      config([provider({ models: [model('ok-model'), model('no-access')] })])
    )
    expect(result.providers[0].status).toBe('ok')
    const view = selectAvailableModelGroups([provider({ models: [model('ok-model'), model('no-access')] })], result)
    expect(view[0].models.map((m) => m.id)).toEqual(['ok-model'])
  })

  it('全部模型都 401 时供应商判 unauthorized（凭据无效）', async () => {
    stubFetch((url) => (url.endsWith('/models') ? jsonResponse(403, '') : jsonResponse(401, { error: { message: 'bad key' } })))
    const result = await probeProviderAvailability(config([provider()]))
    expect(result.providers[0].status).toBe('unauthorized')
  })

  it('[P1 回归] 总墙钟有上限：挂起的请求不会让报告无限等待，且预算远小于宿主 30s 调用上限', async () => {
    // 模拟真实 fetch：按传入的 AbortSignal 超时中止（模型超时故意设成 5s，只有 deadline 能兜住）
    stubFetch((url, init) =>
      url.endsWith('/models')
        ? jsonResponse(200, { data: [] })
        : new Promise((_resolve, reject) => {
            const signal = init.signal as AbortSignal
            signal.addEventListener('abort', () => {
              const err = new Error('The operation was aborted due to timeout')
              err.name = 'TimeoutError'
              reject(err)
            })
          })
    )
    const started = Date.now()
    const result = await probeProviderAvailability(
      config([provider({ models: [model('m1'), model('m2'), model('m3')] })]),
      { timeouts: { list: 60, model: 5_000, deadline: 150 } }
    )
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(1_000)
    expect(result.providers[0].status).toBe('ok')
    expect(result.providers[0].models.map((m) => m.status)).toEqual(['unknown', 'unknown', 'unknown'])
    expect(DEFAULT_PROBE_TIMEOUTS.deadline).toBeLessThan(HOST_CALL_BUDGET_MS)
  })

  it('列表端点超时/5xx（unknown）时不隐藏任何模型：按未知处理，整组保留', async () => {
    stubFetch((_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal as AbortSignal
        signal.addEventListener('abort', () => {
          const err = new Error('timeout')
          err.name = 'TimeoutError'
          reject(err)
        })
      })
    )
    const result = await probeProviderAvailability(config([provider()]), {
      timeouts: { list: 60, model: 60, deadline: 300 }
    })
    expect(result.providers[0]).toMatchObject({ status: 'unknown', models: [] })
    const view = selectAvailableModelGroups([provider()], result)
    expect(view[0].models.map((m) => m.id)).toEqual(['m1'])
  })

  it('同配置并发探测只打一次网络（多个下拉实例同时打开）', async () => {
    stubFetch(() => jsonResponse(200, { data: [{ id: 'm1' }] }))
    const cfg = config([provider()])
    const [a, b] = await Promise.all([probeProviderAvailability(cfg), probeProviderAvailability(cfg)])
    expect(calls).toHaveLength(1)
    expect(a).toBe(b)
  })

  it('缓存 10 分钟：重复调用不再打网络；force 与配置变更（key/模型）后重新探测', async () => {
    stubFetch(() => jsonResponse(200, { data: [{ id: 'm1' }] }))
    const cfg = config([provider()])
    await probeProviderAvailability(cfg)
    expect(calls).toHaveLength(1)

    await probeProviderAvailability(cfg)
    expect(calls).toHaveLength(1)

    await probeProviderAvailability(cfg, { force: true })
    expect(calls).toHaveLength(2)

    await probeProviderAvailability(config([provider({ apiKey: 'sk-rotated' })]))
    expect(calls).toHaveLength(3)

    // 新增的 m2 不在列表里 → 多一次 ping（4 次列表/探测调用 + 1 次 ping）
    await probeProviderAvailability(config([provider({ models: [model('m1'), model('m2')] })]))
    expect(calls).toHaveLength(5)
    expect(calls[4].url).toBe('https://api.example.com/v1/chat/completions')
  })

  it('没有 enabled 模型的供应商不参与探测（不产生无谓请求）', async () => {
    stubFetch(() => jsonResponse(200, { data: [] }))
    const cfg = config([provider({ models: [model('m1', false)] }), provider({ id: 'empty', models: [] })])
    expect(probeTargets(cfg)).toEqual([])
    const result = await probeProviderAvailability(cfg)
    expect(result.providers).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('指纹只覆盖 enabled 供应商/模型，且不含明文 key', () => {
    const fp = availabilityFingerprint([provider({ apiKey: 'sk-secret-value' })])
    expect(fp).not.toContain('sk-secret-value')
    expect(availabilityFingerprint([provider({ models: [model('m1'), model('m2', false)] })])).toBe(
      availabilityFingerprint([provider({ models: [model('m1')] })])
    )
    expect(availabilityFingerprint([provider({ apiKey: 'a' })])).not.toBe(availabilityFingerprint([provider({ apiKey: 'b' })]))
  })
})
