// @vitest-environment happy-dom
/**
 * 侧栏导航「自主装卸」+ 功能目录 + Word 文档入口：
 * - 默认仅渲染默认集合六条目(含 Word 文档);功能目录扩展项(终端/模型设置/记忆)默认不上栏
 * - 铅笔面板列出功能目录全部条目,勾选即装上
 * - 装上后:终端入口 → onOpenTerminal;模型设置/记忆 → onOpenSettings('model'/'memory') 深链
 * - 卸掉条目即时消失并持久化到 localStorage;重载按 localStorage 恢复(含仅剩 word 的最小集合与空集)
 * - 全部卸掉后铅笔按钮保持可见(恢复入口不丢失)
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, cleanup } from '@testing-library/react'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'

const NAV_KEY = 'nexus_sidebar_nav_visible'
const DEFAULT_IDS = ['projects', 'artifacts', 'scheduled', 'subagents', 'word', 'customize']
const CATALOG_ONLY_IDS = ['terminal', 'modelSettings', 'memory']
const ALL_IDS = [...DEFAULT_IDS, ...CATALOG_ONLY_IDS]

function setup(props: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  const onNavigateMainView = vi.fn()
  const onOpenTerminal = vi.fn()
  const onOpenSettings = vi.fn()
  const utils = render(
    <Sidebar
      onNavigateMainView={onNavigateMainView}
      onOpenTerminal={onOpenTerminal}
      onOpenSettings={onOpenSettings}
      onNewConversation={() => {}}
      workspace="D:\\Agent"
      {...props}
    />
  )
  return { onNavigateMainView, onOpenTerminal, onOpenSettings, ...utils }
}

describe('Sidebar 导航装卸 + 功能目录 + Word 入口', () => {
  beforeEach(() => {
    localStorage.clear()
    // listSessions 可选链缺失时安全,但显式置空更稳
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
  })
  afterEach(() => {
    cleanup()
  })

  it('默认渲染默认集合六条目(含 Word 文档),目录扩展项不上栏', () => {
    setup()
    for (const id of DEFAULT_IDS) {
      expect(screen.queryByTestId(`nav-${id}`), `nav-${id} 应存在`).toBeTruthy()
    }
    for (const id of CATALOG_ONLY_IDS) {
      expect(screen.queryByTestId(`nav-${id}`), `nav-${id} 默认不上栏`).toBeNull()
    }
    expect(screen.getByTestId('nav-word').textContent).toContain('Word')
  })

  it('点击 Word 文档入口 → onNavigateMainView("word")', () => {
    const { onNavigateMainView } = setup()
    fireEvent.click(screen.getByTestId('nav-word'))
    expect(onNavigateMainView).toHaveBeenCalledWith('word')
  })

  it('装卸面板列出功能目录全部九条目;装上终端/模型设置/记忆后可点击触发', () => {
    const { onOpenTerminal, onOpenSettings } = setup()
    fireEvent.click(screen.getByTestId('nav-customize-trigger'))
    for (const id of ALL_IDS) {
      expect(screen.queryByTestId(`nav-toggle-${id}`), `目录应含 ${id}`).toBeTruthy()
    }

    fireEvent.click(screen.getByTestId('nav-toggle-terminal'))
    fireEvent.click(screen.getByTestId('nav-toggle-modelSettings'))
    fireEvent.click(screen.getByTestId('nav-toggle-memory'))
    fireEvent.click(document.body) // 关闭面板(点击面板外)

    fireEvent.click(screen.getByTestId('nav-terminal'))
    expect(onOpenTerminal).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('nav-modelSettings'))
    expect(onOpenSettings).toHaveBeenCalledWith('model')
    fireEvent.click(screen.getByTestId('nav-memory'))
    expect(onOpenSettings).toHaveBeenCalledWith('memory')

    const stored = JSON.parse(localStorage.getItem(NAV_KEY) ?? '[]') as string[]
    expect(stored).toEqual(expect.arrayContaining(['terminal', 'modelSettings', 'memory']))
  })

  it('装卸面板:取消勾选 Artifacts → 条目消失并持久化', () => {
    setup()
    fireEvent.click(screen.getByTestId('nav-customize-trigger'))
    expect(screen.getByTestId('nav-customize-menu')).toBeTruthy()

    fireEvent.click(screen.getByTestId('nav-toggle-artifacts'))
    expect(screen.queryByTestId('nav-artifacts')).toBeNull()
    expect(screen.queryByTestId('nav-word')).toBeTruthy()

    const stored = JSON.parse(localStorage.getItem(NAV_KEY) ?? '[]') as string[]
    expect(stored).not.toContain('artifacts')
    expect(stored).toContain('word')
  })

  it('重载按 localStorage 恢复:仅保留 word 时只渲染 word 条目', () => {
    localStorage.setItem(NAV_KEY, JSON.stringify(['word']))
    setup()
    expect(screen.queryByTestId('nav-word')).toBeTruthy()
    for (const id of ALL_IDS.filter((x) => x !== 'word')) {
      expect(screen.queryByTestId(`nav-${id}`), `nav-${id} 应被卸掉`).toBeNull()
    }
  })

  it('空集合法:全部卸掉后导航不渲染任何条目,但铅笔按钮保持可见', () => {
    localStorage.setItem(NAV_KEY, JSON.stringify([]))
    setup()
    for (const id of ALL_IDS) {
      expect(screen.queryByTestId(`nav-${id}`)).toBeNull()
    }
    // 空集时铅笔强制可见(非仅 hover 可见),点击可打开面板重新装回
    const trigger = screen.getByTestId('nav-customize-trigger')
    expect(trigger.className).toContain('opacity-100')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByTestId('nav-toggle-word'))
    expect(screen.queryByTestId('nav-word')).toBeTruthy()
  })
})
