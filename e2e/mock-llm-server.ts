/**
 * E2E Mock LLM（OpenAI 兼容 /v1/chat/completions SSE，127.0.0.1 only）。
 *
 * Mock 边界（见 docs/SUB_AGENT_E2E_TEST_REPORT.md）：仅替代 LLM 这个不稳定外部
 * 依赖，用「内容路由」脚本化每次响应；其下全部链路真实——UI → IPC → agent 宿主 →
 * query 循环 → SubagentManager → 子代理 query 循环 → 真实文件系统工具 → AgentEvent
 * → 渲染层。每个请求被完整记录（扁平化 messages + 是否含工具结果 + 是否完成流），
 * 供测试断言「子代理真实执行了工具」（工具结果出现在子代理下一次 LLM 请求里）。
 * 未命中任何路由 → 默认挂起（宁可超时失败，不可静默成功）。
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface RecordedRequest {
  at: number
  url: string
  model: string
  /** 扁平化消息：content 序列化为文本，保留 tool_calls 摘要 */
  messages: Array<{ role: string; text: string; toolCalls?: string }>
  /** 模型侧工具名单（tools 载荷的函数名——「无人值守不广告交互工具」断言用） */
  tools: string[]
  /** 是否存在 role==='tool' 的消息（工具结果已回喂模型） */
  hasToolResult: boolean
  /** 最后一条 tool 消息的文本（本轮最新工具结果——路由匹配用，避免历史干扰） */
  lastToolText: string
  /** 全部消息拼接文本（断言用） */
  text: string
  servedFrames: number
  finished: boolean
}

export interface MockResponseDef {
  content?: string
  thinking?: string
  toolCalls?: Array<{ id?: string; name: string; arguments: unknown }>
  /** 延迟后再发帧（制造 UI「运行中」观察窗口） */
  delayMs?: number
  /** 流永不完成（故障注入：LLM/网络挂起） */
  hang?: boolean
}

export interface RouteContext {
  /** 含当前请求在内的已记录请求（按到达顺序） */
  requests: RecordedRequest[]
}

export interface MockRoute {
  name: string
  match: (req: RecordedRequest, ctx: RouteContext) => boolean
  respond: MockResponseDef | ((req: RecordedRequest, ctx: RouteContext) => MockResponseDef)
}

export interface MockLLM {
  port: number
  baseURL: string
  requests: RecordedRequest[]
  setRoutes(routes: MockRoute[]): void
  waitForRequest(pred: (req: RecordedRequest) => boolean, timeoutMs: number): Promise<RecordedRequest>
  close(): Promise<void>
}

/** 从已记录请求中提取 spawn_agent 工具结果里的 agent_id（首个匹配）。 */
export function extractAgentId(req: RecordedRequest): string | undefined {
  for (const m of req.messages) {
    const match = m.text.match(/"agent_id"\s*:\s*"([^"]+)"/)
    if (match) return match[1]
  }
  return undefined
}

export function startMockLLM(): Promise<MockLLM> {
  const requests: RecordedRequest[] = []
  let routes: MockRoute[] = []

  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (req.url === '/__health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (!req.url?.includes('/chat/completions')) {
        res.writeHead(404)
        res.end()
        return
      }
      let parsed: { model?: string; messages?: Array<Record<string, unknown>>; tools?: Array<Record<string, unknown>> } = {}
      try {
        parsed = JSON.parse(body || '{}')
      } catch {
        parsed = {}
      }
      const toText = (content: unknown): string => {
        if (typeof content === 'string') return content
        if (Array.isArray(content)) {
          // OpenAI content blocks → 取 text 字段拼接（保持未转义文本供路由匹配）
          return content
            .map((b) =>
              b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : JSON.stringify(b)
            )
            .join('\n')
        }
        if (content && typeof content === 'object') return JSON.stringify(content)
        return String(content ?? '')
      }
      const messages = (parsed.messages ?? []).map((m) => {
        const text = toText(m.content)
        return {
          role: String(m.role ?? ''),
          text,
          toolCalls: m.tool_calls ? JSON.stringify(m.tool_calls).slice(0, 800) : undefined,
        }
      })
      const record: RecordedRequest = {
        at: Date.now(),
        url: req.url ?? '',
        model: String(parsed.model ?? ''),
        messages,
        tools: Array.isArray(parsed.tools)
          ? parsed.tools
              .map((t) => String((t as { function?: { name?: string } })?.function?.name ?? (t as { name?: string })?.name ?? ''))
              .filter(Boolean)
          : [],
        hasToolResult: messages.some((m) => m.role === 'tool'),
        lastToolText: [...messages].reverse().find((m) => m.role === 'tool')?.text ?? '',
        text: messages.map((m) => m.text).join('\n---\n'),
        servedFrames: 0,
        finished: false,
      }
      requests.push(record)

      const ctx: RouteContext = { requests }
      const route = routes.find((r) => {
        try {
          return r.match(record, ctx)
        } catch {
          return false
        }
      })
      const toolMsg = record.messages.find((m) => m.role === 'tool')
      console.log(
        `[mock-llm] req#${requests.length} roles=[${record.messages.map((m) => m.role).join(',')}] toolResult=${record.hasToolResult} tools=${record.tools.length} route=${route?.name ?? 'NO-ROUTE'} head=${record.text.slice(0, 200).replace(/\s+/g, ' ')}${toolMsg ? ` tool=<${toolMsg.text.slice(0, 300).replace(/\s+/g, ' ')}>` : ''}`
      )

      const respondSSE = (def: MockResponseDef) => {
        if (def.hang) {
          // 故障注入：发头不发包，流挂起（连接由 closeAllConnections 清理）
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          })
          res.write(': hanging\n\n')
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const emit = () => {
          const frames: Array<Record<string, unknown>> = []
          if (def.thinking) frames.push({ delta: { reasoning_content: def.thinking } })
          if (def.toolCalls && def.toolCalls.length > 0) {
            def.toolCalls.forEach((tc, i) => {
              frames.push({
                delta: {
                  tool_calls: [
                    {
                      index: i,
                      id: tc.id ?? `call_${requests.length}_${i}`,
                      type: 'function',
                      function: { name: tc.name, arguments: '' },
                    },
                  ],
                },
              })
              frames.push({
                delta: { tool_calls: [{ index: i, function: { arguments: JSON.stringify(tc.arguments) } }] },
              })
            })
            frames.push({ delta: {}, finish_reason: 'tool_calls' })
          } else {
            const content = def.content ?? ''
            const mid = Math.ceil(content.length / 2)
            const chunks = content.length > 40 ? [content.slice(0, mid), content.slice(mid)] : [content]
            for (const chunk of chunks) frames.push({ delta: { content: chunk } })
            frames.push({ delta: {}, finish_reason: 'stop' })
          }
          for (const f of frames) {
            res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, ...f }] })}\n\n`)
            record.servedFrames += 1
          }
          res.write('data: [DONE]\n\n')
          res.end()
          record.finished = true
        }
        if (def.delayMs && def.delayMs > 0) setTimeout(emit, def.delayMs)
        else emit()
      }

      if (!route) {
        // 未脚本化的请求 → 挂起，保证测试失败可见而非假绿
        respondSSE({ hang: true })
        return
      }
      const def = typeof route.respond === 'function' ? route.respond(record, ctx) : route.respond
      respondSSE(def)
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        port,
        baseURL: `http://127.0.0.1:${port}/v1`,
        requests,
        setRoutes: (r) => (routes = r),
        waitForRequest: (pred, timeoutMs) =>
          new Promise((res, rej) => {
            const deadline = Date.now() + timeoutMs
            const tick = () => {
              const hit = requests.find(pred)
              if (hit) return res(hit)
              if (Date.now() > deadline) return rej(new Error('waitForRequest timeout'))
              setTimeout(tick, 100)
            }
            tick()
          }),
        close: () =>
          new Promise((res) => {
            server.close(() => res())
            server.closeAllConnections()
          }),
      })
    })
  })
}
