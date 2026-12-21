// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { render, fireEvent, cleanup } from '@testing-library/react'
import { ContextWindowBadge } from '../../src/renderer/src/components/ContextWindowBadge'
import { ModelSelector } from '../../src/renderer/src/components/ModelSelector'

afterEach(() => cleanup())

describe('ContextWindowBadge — 窗口圆圈', () => {
  it('renders the window label from a tag', () => {
    const { getByTestId } = render(
      <ContextWindowBadge model={{ id: 'x', name: 'X', enabled: true, tags: ['1M'] }} />
    )
    const badge = getByTestId('context-window-badge')
    expect(badge.textContent).toBe('1M')
    expect(badge.getAttribute('data-known')).toBe('true')
    expect(badge.getAttribute('data-tier')).toBe('large')
  })

  it('renders an explicit window and formats K', () => {
    const { getByTestId } = render(
      <ContextWindowBadge model={{ id: 'y', name: 'Y', enabled: true, tags: [], contextWindowTokens: 200_000 }} />
    )
    const badge = getByTestId('context-window-badge')
    expect(badge.textContent).toBe('200K')
    expect(badge.getAttribute('data-tier')).toBe('medium')
  })

  it('falls back to the default (unknown) when unlabelled', () => {
    const { getByTestId } = render(
      <ContextWindowBadge model={{ id: 'z', name: 'Z', enabled: true, tags: ['High'] }} />
    )
    const badge = getByTestId('context-window-badge')
    expect(badge.textContent).toBe('128K')
    expect(badge.getAttribute('data-known')).toBe('false')
    expect(badge.getAttribute('data-tier')).toBe('unknown')
  })
})

describe('ModelSelector — 每个模型旁的窗口圆圈', () => {
  const providers = [
    {
      id: 'p',
      name: 'P',
      enabled: true,
      baseURL: 'http://localhost:8000',
      apiKey: '',
      apiFormat: 'chat_completions' as const,
      models: [
        { id: 'm1', name: 'Model One', tags: ['1M', 'Fast'], enabled: true },
        { id: 'm2', name: 'Model Two', tags: ['High'], enabled: true, contextWindowTokens: 200_000 }
      ]
    }
  ]

  it('shows one badge per model row and drops window tags from chips', () => {
    const { container } = render(
      <ModelSelector
        currentModelId="m1"
        currentProviderId="p"
        onModelChange={() => {}}
        providers={providers as any}
      />
    )
    // 点模型 chip（第一个 button 现在是圆圈触发器）
    const chip = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Model One')
    )!
    fireEvent.click(chip)

    const badges = container.querySelectorAll('[data-testid="context-window-badge"]')
    // 触发器改用用量环，列表行仍各有一个窗口徽标
    expect(badges.length).toBe(2)
    expect(Array.from(badges).map((b) => b.textContent).sort()).toEqual(['1M', '200K'])

    // '1M' 只出现在 m1 行的徽标里（窗口 tag 已从 chips 剔除）
    const oneM = Array.from(container.querySelectorAll('span')).filter((s) => s.textContent === '1M')
    expect(oneM.length).toBe(1)
    // 非窗口 tag 仍保留
    expect(container.textContent).toContain('Fast')
  })
})
