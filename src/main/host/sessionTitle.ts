import type { ProviderConfig } from '../../shared/types'
import { createProvider } from '../agent/providers/ProviderFactory'

/**
 * AI 摘要式会话标题（2026-11-01 三轮反馈追加）：
 * 占位符标题（New Task 等）先用首条消息截断保底命名，随后异步用一次轻量
 * LLM 调用生成 ≤16 字标题替换；失败/超长回退保留截断名。
 * cron 会话不经过这里——任务已有明确标题（sessionTitle）。
 */

/** 清洗模型输出：去引号/句读；超长视为模型未遵循指令，返回 null 回退 */
export function sanitizeSessionTitle(raw: string | undefined | null): string | null {
  const t = (raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .trim()
    .replace(/^[《「『"'“”]+/, '')
    // 结尾去任意标点/空白（含全角句读），标题不该以句读收尾
    .replace(/[\p{P}\p{S}\s]+$/u, '')
    .trim()
  if (!t || t.length < 2 || t.length > 40) return null
  return t.length <= 24 ? t : t.slice(0, 24)
}

/** 生成一次会话标题；任何失败返回 null（调用方保留截断名）。factory 可注入用于测试。 */
export async function generateSessionTitle(
  prompt: string,
  providerConfig: ProviderConfig,
  factory: (c: ProviderConfig) => { chatStream: (messages: Array<{ role: 'user'; content: string }>, tools: never[], onChunk: () => void) => Promise<{ fullContent: string }> } = createProvider as any
): Promise<string | null> {
  try {
    const provider = factory(providerConfig)
    const instruction =
      prompt.slice(0, 500) +
      '\n\n---\n请用上面用户消息的主要语言，为这段对话生成一个不超过 16 个字的简短标题。只输出标题本身：不要引号、书名号、句号、前缀或任何解释。'
    const res = await provider.chatStream([{ role: 'user', content: instruction }], [], () => {})
    return sanitizeSessionTitle(res?.fullContent)
  } catch {
    return null
  }
}
