// @vitest-environment happy-dom
import React, { useState } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, cleanup, act } from '@testing-library/react'
import { FloatingInputDock } from '../../src/renderer/src/components/FloatingInputDock'
import { useArtifactStore, ArtifactData } from '../../src/renderer/src/stores/artifactStore'
import {
  parseSlashQuery,
  filterSlashCommands,
  isArtifactsCommand,
  expandSlashCommand
} from '../../src/renderer/src/utils/slashCommands'

// 斜杠命令 DOM 契约：模板展开格式（成对闭合 antArtifact）/ 菜单过滤与键盘 /
// /artifacts 一次回车直达列表 / enabled=false 全部忽略 / 最近产物胶囊。

function seedArtifact(overrides: Partial<ArtifactData>): string {
  const base: ArtifactData = {
    id: 'demo',
    identifier: 'demo',
    title: '季度回顾',
    type: 'text/markdown',
    language: 'markdown',
    versions: ['# hello'],
    activeVersionIndex: 0,
    isStreaming: false,
    createdAt: 0,
    updatedAt: 0
  }
  const art = { ...base, ...overrides, identifier: overrides.identifier ?? 'demo' }
  useArtifactStore.setState((s) => ({
    artifacts: { ...s.artifacts, [art.identifier]: art },
    activeArtifactId: art.identifier,
    lastOpenedId: art.identifier,
    isOpen: true
  }))
  return art.identifier
}

// 受控 Harness：持有输入值，模拟 ChatPane 的接线方式
function Harness({ onKeyDown, onSend }: { onKeyDown: (e: React.KeyboardEvent) => void; onSend: () => void }) {
  const [v, setV] = useState('')
  return (
    <FloatingInputDock
      promptInput={v}
      onChange={(e) => setV((e.target as HTMLTextAreaElement).value)}
      onKeyDown={onKeyDown}
      onSend={onSend}
      onScrollToBottom={() => {}}
      currentModelId="m1"
      status="idle"
    />
  )
}

beforeEach(() => {
  useArtifactStore.setState({
    artifacts: {},
    activeArtifactId: null,
    lastOpenedId: null,
    isOpen: false,
    isGalleryOpen: false,
    viewMode: 'preview',
    width: 520,
    enabled: true,
    autoOpen: true
  })
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('slashCommands 工具（模板与解析）', () => {
  it('/slides 展开为钉死格式的提示词：成对闭合标签 + text/html + 嵌入简述', () => {
    const out = expandSlashCommand('/slides Q3 回顾与下季度计划')
    expect(out).toBeTruthy()
    expect(out).toContain('<antArtifact identifier="')
    expect(out).toContain('type="text/html"')
    expect(out).toContain('</antArtifact>')
    expect(out).toContain('Q3 回顾与下季度计划')
    expect(out).toContain('16:9')
  })

  it('/design /doc 各自钉死 type，且 identifier 约束在模板中', () => {
    expect(expandSlashCommand('/design 登录页原型')).toContain('type="application/vnd.ant.react"')
    expect(expandSlashCommand('/doc API 设计文档')).toContain('type="text/markdown"')
    expect(expandSlashCommand('/doc x')).toContain('a-z、0-9、-')
  })

  it('命令名容错单复数，缺简述用通用兜底（2026-11-03 实机翻车：/slide 原文漏给模型被当技能）', () => {
    const out = expandSlashCommand('/slide 对这些有趣的新闻创建ppt')
    expect(out).toContain('type="text/html"')
    expect(out).toContain('对这些有趣的新闻创建ppt')
    expect(expandSlashCommand('/slides')).toContain('主题自拟')
    expect(expandSlashCommand('/docs x')).toContain('type="text/markdown"')
  })

  it('非模板命令返回 null：普通文本 / 未知命令', () => {
    expect(expandSlashCommand('帮我写个总结')).toBeNull()
    expect(expandSlashCommand('/foo bar')).toBeNull()
  })

  it('parseSlashQuery 仅在「/开头且 token 无空白」时命中，/artifacts 与过滤逻辑正确', () => {
    expect(parseSlashQuery('/')).toBe('')
    expect(parseSlashQuery('/sl')).toBe('sl')
    expect(parseSlashQuery('/SL')).toBe('sl')
    expect(parseSlashQuery('/slides hello')).toBeNull()
    expect(parseSlashQuery('hello')).toBeNull()
    expect(filterSlashCommands('sl')).toEqual(['slides'])
    expect(filterSlashCommands('')).toEqual(['slides', 'design', 'doc', 'artifacts'])
    expect(isArtifactsCommand(' /ARTIFACTS ')).toBe(true)
    expect(isArtifactsCommand('/artifacts x')).toBe(false)
  })
})

describe('FloatingInputDock 斜杠菜单与胶囊（DOM 契约）', () => {
  it('输入 / 出现菜单（4 项），继续输入过滤，↑↓ 移动高亮，Enter 补全命令', () => {
    const onKeyDown = vi.fn()
    const view = render(<Harness onKeyDown={onKeyDown} onSend={() => {}} />)
    const textarea = view.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '/' } })
    const menu = view.getByTestId('slash-menu')
    expect(menu.querySelectorAll('[data-testid^="slash-item-"]').length).toBe(4)
    fireEvent.change(textarea, { target: { value: '/sl' } })
    expect(view.getByTestId('slash-item-slides')).toBeTruthy()
    expect(view.queryByTestId('slash-item-design')).toBeNull()
    fireEvent.keyDown(textarea, { key: 'ArrowDown' })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    // Enter 被菜单消费，未透传给 ChatPane
    expect(onKeyDown).not.toHaveBeenCalled()
    expect(textarea.value).toBe('/slides ')
    // 补全后菜单关闭（带空格不再是命令 token）
    expect(view.queryByTestId('slash-menu')).toBeNull()
  })

  it('/artifacts 一次回车直达列表模态：输入清空且 isGalleryOpen=true', () => {
    const onKeyDown = vi.fn()
    const view = render(<Harness onKeyDown={onKeyDown} onSend={() => {}} />)
    const textarea = view.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '/artifacts' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(useArtifactStore.getState().isGalleryOpen).toBe(true)
    expect(textarea.value).toBe('')
  })

  it('Esc 关闭菜单后 Enter 透传；enabled=false 时菜单不出现', () => {
    const onKeyDown = vi.fn()
    const view = render(<Harness onKeyDown={onKeyDown} onSend={() => {}} />)
    const textarea = view.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '/doc' } })
    expect(view.getByTestId('slash-menu')).toBeTruthy()
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(view.queryByTestId('slash-menu')).toBeNull()
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onKeyDown).toHaveBeenCalledTimes(1)

    useArtifactStore.setState({ enabled: false })
    fireEvent.change(textarea, { target: { value: '/' } })
    expect(view.queryByTestId('slash-menu')).toBeNull()
  })

  it('最近产物胶囊：enabled + lastOpenedId 才显示，点击经 reopenLast 开/合画布', () => {
    seedArtifact({})
    useArtifactStore.setState({ isOpen: false })
    const view = render(<Harness onKeyDown={() => {}} onSend={() => {}} />)
    const pill = view.getByTestId('artifact-pill') as HTMLButtonElement
    expect(pill.textContent).toContain('季度回顾')
    expect(pill.textContent).toContain('1')
    fireEvent.click(pill)
    expect(useArtifactStore.getState().isOpen).toBe(true)
    expect(useArtifactStore.getState().activeArtifactId).toBe('demo')
    fireEvent.click(pill)
    expect(useArtifactStore.getState().isOpen).toBe(false)
    // 关闭能力后胶囊消失
    act(() => {
      useArtifactStore.setState({ enabled: false })
    })
    expect(view.queryByTestId('artifact-pill')).toBeNull()
  })
})
