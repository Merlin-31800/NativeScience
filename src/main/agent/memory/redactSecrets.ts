/**
 * 记忆落盘前的机密脱敏薄适配器。
 *
 * Canonical 规则统一维护在 `src/shared/secretRedaction.ts`；本文件只固定 memory 面
 * 的默认占位符 `[REDACTED_SECRET]` 与多字段导出，避免存储格式被跨层硬改。
 * MemoryExtractor 在抽取结果落盘前统一调用，无论 LLM 模式还是 regex 回退，
 * 记忆文件中都不得残留凭据形态。
 */

import { redactSecrets as redactCanonicalSecrets } from '../../../shared/secretRedaction'

export const REDACTED_SECRET = '[REDACTED_SECRET]'

export function redactSecrets(text: string): string {
  return redactCanonicalSecrets(text, {
    placeholder: REDACTED_SECRET,
    keyPlaceholder: REDACTED_SECRET,
    tokenPlaceholder: REDACTED_SECRET,
  })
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