import { describe, it, expect } from 'bun:test'
import { friendlyRunError } from '../src/renderer/src/utils/runErrors'
import type { CronRun } from '../src/shared/types'

/**
 * 2026-11-01 用户反馈：执行历史报错要考虑用户门槛。
 * "Session is busy"/"LLM 请求超时" 等技术原文不可直接展示给非开发者。
 */

const run = (error: string | undefined, status: CronRun['status'] = 'failed'): CronRun => ({
  runId: 'r', cronId: 'c', trigger: 'cron', sessionId: 'cron-c', startedAt: '2026-11-01T00:00:00.000Z', status, error
})

describe('friendlyRunError — 技术错误 → 用户可读文案', () => {
  it('skipped（忙时跳过）不渲染任何错误：标签已自解释', () => {
    expect(friendlyRunError(run('Session is busy; cancel and wait before sending again', 'skipped'))).toBeNull()
  })

  it('连接类：busy/timeout/网络错误 → 可行动文案', () => {
    expect(friendlyRunError(run('Session is busy; cancel and wait'))).toBe('上一次执行尚未结束，本次未重复启动')
    expect(friendlyRunError(run('LLM 请求超时'))).toBe('连接模型服务失败或超时，请检查网络后重试')
    expect(friendlyRunError(run('fetch failed: ETIMEDOUT 110 connect'))).toBe('连接模型服务失败或超时，请检查网络后重试')
    expect(friendlyRunError(run('Request timed out after 30000ms'))).toBe('连接模型服务失败或超时，请检查网络后重试')
  })

  it('认证/配额/审批超时/停止 → 各自专属文案', () => {
    expect(friendlyRunError(run('401 Unauthorized: invalid api key'))).toBe('模型服务认证失败，请到「设置」检查 API Key')
    expect(friendlyRunError(run('rate limit exceeded (429)'))).toBe('模型服务限流或余额不足，请稍后重试或检查账户')
    expect(friendlyRunError(run('无人值守执行：审批超时未响应，已自动拒绝'))).toBe('等待审批超时（10 分钟无人响应），本次执行已自动取消')
    expect(friendlyRunError(run('aborted by user'))).toBe('本次执行已停止')
  })

  it('未知错误：保留原文但前置「执行出错」；无错误返回 null', () => {
    expect(friendlyRunError(run('Some weird provider error'))).toBe('执行出错：Some weird provider error')
    expect(friendlyRunError(run(undefined))).toBeNull()
  })
})
