// Cats 错误横幅统一脱敏薄适配器（Cats Workbench 共享）
//
// 失败原因兜底脱敏：即使上游 error_message / sidecar error 夹带了凭证片段，
// 也绝不在界面回显明文。Canonical 规则统一维护在 `src/shared/secretRedaction.ts`；
// 本文件只固定错误展示面的占位符语义与 Authorization scheme 整体吞并行为。

import { redactSecrets as redactCanonicalSecrets } from '../../../../shared/secretRedaction'

export function redactFailureMessage(raw: string): string {
  return redactCanonicalSecrets(raw, {
    placeholder: '[REDACTED]',
    keyPlaceholder: '[REDACTED_KEY]',
    tokenPlaceholder: '[REDACTED_TOKEN]',
    consumeAuthorizationScheme: true,
  })
}