/**
 * 机密脱敏(Codex memories 对齐: codex-rs/memories/write/src/phase1.rs 的
 * `use codex_secrets::redact_secrets` → `Ok(redact_secrets(serialized))`,
 * 测试断言输出含 `[REDACTED_SECRET]`)。
 *
 * nexus 在抽取结果落盘前(MemoryExtractor.extractFromTurn)统一过一层:
 * 无论 LLM 模式还是 regex 回退,记忆文件中都不得残留凭据形态。
 * 宁可误伤(redact 普通词)也不漏——被误伤文本只是失去原值,不破坏可用性。
 */

export const REDACTED_SECRET = '[REDACTED_SECRET]'

const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  // PEM 私钥块(整块替换)
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: REDACTED_SECRET },
  // OpenAI / Anthropic
  { re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, replacement: REDACTED_SECRET },
  // GitHub tokens (ghp_/gho_/ghu_/ghs_/ghr_)
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: REDACTED_SECRET },
  // AWS access keys
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: REDACTED_SECRET },
  // Google API keys
  { re: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: REDACTED_SECRET },
  // Slack tokens
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: REDACTED_SECRET },
  // Bearer 凭据(保留 "Bearer " 前缀,替换凭据本体)
  { re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replacement: `$1${REDACTED_SECRET}` },
  // 赋值形态: password/token/secret/api key = 值(引号或裸词)
  {
    re: /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b(\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;)}\]]+)/gi,
    replacement: `$1$2${REDACTED_SECRET}`
  },
  // 裸长 hex(≥32,排除常见非密写法:全 0/全 f 不特殊处理,直接脱敏)
  { re: /\b[0-9a-fA-F]{32,}\b/g, replacement: REDACTED_SECRET }
]

export function redactSecrets(text: string): string {
  if (!text) return text
  let result = text
  for (const { re, replacement } of SECRET_PATTERNS) {
    result = result.replace(re, replacement)
  }
  return result
}

/** 记忆条目的多字段脱敏(name/description/content)。 */
export function redactMemoryItemFields<T extends { name: string; description?: string; content?: string }>(item: T): T {
  return {
    ...item,
    name: redactSecrets(item.name),
    ...(item.description !== undefined ? { description: redactSecrets(item.description) } : {}),
    ...(item.content !== undefined ? { content: redactSecrets(item.content) } : {})
  }
}
