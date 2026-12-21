import type { CronRun } from '../../../shared/types'

/**
 * 执行历史错误文案的用户门槛适配（2026-11-01 用户反馈）：
 * 原始技术错误（Session is busy / LLM timeout / ECONNRESET…）对非开发者不可读。
 * runs.jsonl 保留原文用于诊断；渲染层统一映射为可行动的中文文案，原文保留在 title 提示里。
 * skipped 状态的错误（忙时跳过）不渲染——「已跳过」标签已自解释。
 */

export function friendlyRunError(run: CronRun): string | null {
  if (!run.error) return null
  if (run.status === 'skipped') return null
  const raw = run.error
  if (/approval|审批/i.test(raw) && /timeout|超时/i.test(raw)) {
    return '等待审批超时（10 分钟无人响应），本次执行已自动取消'
  }
  if (/abort|interrupt|取消|停止/i.test(raw)) {
    return '本次执行已停止'
  }
  if (/401|403|unauthorized|api[ _-]?key|authentication|认证|鉴权/i.test(raw)) {
    return '模型服务认证失败，请到「设置」检查 API Key'
  }
  if (/timeout|timed out|超时|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|network|fetch failed|socket|hang up|EPIPE/i.test(raw)) {
    return '连接模型服务失败或超时，请检查网络后重试'
  }
  if (/rate[ _-]?limit|429|quota|配额|余额/i.test(raw)) {
    return '模型服务限流或余额不足，请稍后重试或检查账户'
  }
  if (/busy/i.test(raw)) {
    return '上一次执行尚未结束，本次未重复启动'
  }
  return `执行出错：${raw}`
}

/** 原始错误（诊断用），悬浮提示展示 */
export function rawRunErrorTooltip(run: CronRun): string | undefined {
  return run.error
}
