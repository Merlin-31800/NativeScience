// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { ContextUsagePopover } from '../../src/renderer/src/components/ContextUsagePopover'
import type { ContextUsage } from '../../src/shared/types'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const usage: ContextUsage = {
  used: 413_000,
  size: 1_000_000,
  breakdown: [
    { source: 'messages', chars: 858 },
    { source: 'system_tool_schemas', chars: 100 },
    { source: 'mcp_tool_schemas', chars: 23 },
    { source: 'system_prompt', chars: 9 },
    { source: 'skills', chars: 9 },
    { source: 'meta_user_context', chars: 1 }
  ],
  cache: {
    hitRate: 0.987,
    totalInputTokens: 1_000_000,
    totalCacheReadTokens: 987_000,
    totalCacheWriteTokens: 0,
    latestHitRate: 0.99,
    requestCount: 12
  }
}

const model = { id: 'm', name: 'M', enabled: true, tags: ['1M'] }

describe('ContextUsagePopover — 上下文容量弹层', () => {
  it('shows the window badge as the trigger and loads usage on open', async () => {
    const contextUsage = vi.fn(async () => usage)
    window.electronAPI = { contextUsage } as any

    const { getByTestId, queryByTestId } = render(
      <ContextUsagePopover model={model} sessionId="s1" />
    )

    // 未打开时无弹层
    expect(queryByTestId('context-usage-popover')).toBeNull()
    // 触发器是用量环（ZCode 风格），不是文字徽标
    expect(getByTestId('context-usage-ring')).toBeTruthy()
    expect(queryByTestId('context-window-badge')).toBeNull()

    fireEvent.click(getByTestId('context-usage-trigger'))
    await waitFor(() => expect(getByTestId('context-usage-popover')).toBeTruthy())

    expect(contextUsage).toHaveBeenCalledWith('s1')
    // 用量环按 used/size 比例绘制
    expect(getByTestId('context-usage-ring').getAttribute('data-ratio')).toBe('0.4130')
    // 已用/窗口（41.3%）
    expect(getByTestId('context-usage-ratio').textContent).toContain('41.3%')
    // 分类占比
    expect(getByTestId('context-usage-pct-messages').textContent).toBe('85.8%')
    expect(getByTestId('context-usage-pct-system_tool_schemas').textContent).toBe('10%')
    // 分段进度条每段一个色块
    expect(getByTestId('context-usage-seg-messages')).toBeTruthy()
    expect(getByTestId('context-usage-seg-mcp_tool_schemas')).toBeTruthy()
    // 中文分类名
    expect(getByTestId('context-usage-popover').textContent).toContain('消息')
    expect(getByTestId('context-usage-popover').textContent).toContain('MCP 工具')
    // 平均缓存命中率
    expect(getByTestId('context-usage-popover').textContent).toContain('平均缓存命中率')
    expect(getByTestId('context-usage-cache-rate').textContent).toBe('98.7%')
  })

  it('hides the cache row when the provider reported no usage', async () => {
    const contextUsage = vi.fn(async () => ({ ...usage, cache: undefined }))
    window.electronAPI = { contextUsage } as any

    const { getByTestId, queryByTestId } = render(<ContextUsagePopover model={model} sessionId="s1" />)
    fireEvent.click(getByTestId('context-usage-trigger'))
    await waitFor(() => expect(getByTestId('context-usage-popover')).toBeTruthy())
    expect(queryByTestId('context-usage-cache')).toBeNull()
  })

  it('renders an explicit empty state when no session is available', async () => {
    window.electronAPI = {} as any
    const { getByTestId } = render(<ContextUsagePopover model={model} />)
    fireEvent.click(getByTestId('context-usage-trigger'))
    await waitFor(() => expect(getByTestId('context-usage-popover')).toBeTruthy())
    expect(getByTestId('context-usage-ratio').textContent).toBe('暂无数据')
    expect(getByTestId('context-usage-empty').textContent).toContain('本会话尚无请求')
  })

  it('surfaces a read failure instead of crashing', async () => {
    window.electronAPI = {
      contextUsage: vi.fn(async () => {
        throw new Error('boom')
      })
    } as any
    const { getByTestId } = render(<ContextUsagePopover model={model} sessionId="s1" />)
    fireEvent.click(getByTestId('context-usage-trigger'))
    await waitFor(() => expect(getByTestId('context-usage-popover').textContent).toContain('无法读取上下文用量'))
  })
})
