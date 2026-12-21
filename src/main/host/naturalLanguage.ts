import type { ProviderConfig } from '../../shared/types'
import { createProvider } from '../agent/providers/ProviderFactory'
import { validateNaturalParse, extractJsonObject, type NlParseResult } from '../../shared/nlTaskParse'
import { validateCronSchedule } from '../agent/tools/cronTools'

/**
 * NL 创建解析（Batch 5）：一次轻量 chatStream 把用户描述转成结构化预填数据。
 * 复用 sessionTitle 的先例（createProvider + 注入 factory 供测试）；返回内容视为
 * 不可信：提取 JSON → validateNaturalParse 白名单校验 → customCron 经
 * validateCronSchedule 复核（非法剔除）。20s race 超时；任何失败返回 ok:false。
 */

export const NL_PARSE_TIMEOUT_MS = 20_000

export function buildNaturalLanguagePrompt(userText: string): string {
  // 一次性意图（A2 同源：枚举与 nlTaskParse FREQS 逐字一致，含 once）需要今天日期才能解析
  // 「明天/后天/下周三」——锚定 host 本地日期，模型不自算当前时间
  const today = new Date()
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  return `${userText.slice(0, 1000)}

---
请把上面用户对定时任务的描述解析为 JSON。只输出一个 JSON 对象，不要输出任何其他文字或代码围栏。字段定义：
{
  "title": "任务标题，≤30 字，可省略",
  "instruction": "到达执行时间时智能体要做的具体指令（必填，保留用户的完整要求）",
  "frequency": "daily|weekly|monthly|hourly|custom|once 之一；无法确定时为 null",
  "time": "HH:mm 24 小时制；无法确定时为 null",
  "date": "YYYY-MM-DD，仅 frequency=once 且用户表达了一次性时间时提供（今天是 ${todayStr}，据此刻画「明天/后天/下周X」）；推算不出具体日期时为 null",
  "weekdays": [0-6，0=周日]（仅 weekly 且用户明确星期时提供）,
  "dayOfMonth": 1-31（仅 monthly 且用户明确日期时提供）,
  "customCron": "仅当用户给出明确 cron 表达式且无法归入上述频率时提供",
  "permission": "readonly | allow-modify | null。用户明确要求修改代码/提交/推送/写入仓库时才为 allow-modify，并把用户原话依据放入 allowBasis；「生成报告/摘要」等只产出新文件的说法是 readonly；不确定为 null",
  "allowBasis": "判定 allow-modify 所依据的用户原话短语（逐字摘录）",
  "outputDir": "仅当用户原话中明确写出输出目录路径时逐字摘录，否则为 null。绝对不要编造路径"
}
规则：不确定的字段一律 null，禁止猜测；permission 缺省按 readonly 处理；「明天X点/X分钟后」这类一次性意图必须解析为 frequency=once，绝不映射为 daily 等循环频率。`
}

/** host 侧复核：custom 频率的 cron 非法 → 剔除该字段按缺失处理 */
function sanitizeCron(result: NlParseResult): NlParseResult {
  if (!result.ok || !result.fields.customCron) return result
  if (validateCronSchedule(result.fields.customCron)) {
    delete result.fields.customCron
    result.fields.frequency = undefined
    if (!result.unconfirmed.includes('schedule')) result.unconfirmed.push('schedule')
  }
  return result
}

export async function parseNaturalLanguageTask(
  userText: string,
  providerConfig: ProviderConfig,
  factory: (c: ProviderConfig) => { chatStream: (messages: Array<{ role: 'user'; content: string }>, tools: never[], onChunk: () => void) => Promise<{ fullContent: string }> } = createProvider as any,
  timeoutMs: number = NL_PARSE_TIMEOUT_MS
): Promise<NlParseResult & { reason?: string }> {
  try {
    const provider = factory(providerConfig)
    const call = provider.chatStream([{ role: 'user', content: buildNaturalLanguagePrompt(userText) }], [], () => {})
    const res = await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error('nl_parse_timeout')), timeoutMs)
        ;(t as any).unref?.()
      })
    ])
    const raw = extractJsonObject(res?.fullContent ?? '')
    return sanitizeCron(validateNaturalParse(raw, userText))
  } catch (error) {
    const reason = (error as Error)?.message === 'nl_parse_timeout' ? '解析超时，请直接在下方表单填写' : `解析失败：${(error as Error)?.message ?? '未知错误'}`
    return { ok: false, reason }
  }
}
