// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, cleanup, act } from '@testing-library/react'
import { ChatTimeline } from '../../src/renderer/src/components/ChatTimeline'
import { Sidebar } from '../../src/renderer/src/components/Sidebar'
import { SettingsModal } from '../../src/renderer/src/components/SettingsModal'
import { ChatMessage } from '@shared/types'
import { useArtifactStore } from '../../src/renderer/src/stores/artifactStore'

// 全门控 DOM 契约（09 方案 #7）：
// autoOpen 完成态翻转自动开画布 / 历史回灌不误开 / enabled=false 不回灌不渲染卡片 /
// 侧栏入口隐藏 / 设置开关写 localStorage。

vi.mock('../../src/renderer/src/components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>MD:{content}</div>
}))
vi.mock('../../src/renderer/src/components/StreamingText', () => ({
  StreamingText: ({ content }: { content: string }) => <div>STREAM:{content}</div>
}))

const CLOSED_TAG = '<antArtifact identifier="flow-1" title="流程图" type="text/markdown">内容正文</antArtifact>'
const OPEN_TAG = '<antArtifact identifier="flow-1" title="流程图" type="text/markdown">内容正'

function msg(id: string, content: string, isStreaming?: boolean): ChatMessage {
  return { id, role: 'assistant', content, timestamp: Date.now(), isStreaming }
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
  localStorage.clear()
})

describe('自动打开画布（autoOpen）', () => {
  it('流式未完成 → 完成：完成态翻转自动打开画布', () => {
    const view = render(<ChatTimeline messages={[msg('m1', OPEN_TAG, true)]} />)
    expect(useArtifactStore.getState().isOpen).toBe(false)
    expect(useArtifactStore.getState().artifacts['flow-1'].isStreaming).toBe(true)
    // 完成回灌
    view.rerender(<ChatTimeline messages={[msg('m1', CLOSED_TAG, false)]} />)
    const st = useArtifactStore.getState()
    expect(st.artifacts['flow-1'].isStreaming).toBe(false)
    expect(st.isOpen).toBe(true)
    expect(st.activeArtifactId).toBe('flow-1')
  })

  it('autoOpen=false：入库但不自动打开', () => {
    useArtifactStore.setState({ autoOpen: false })
    const view = render(<ChatTimeline messages={[msg('m1', OPEN_TAG, true)]} />)
    view.rerender(<ChatTimeline messages={[msg('m1', CLOSED_TAG, false)]} />)
    expect(useArtifactStore.getState().isOpen).toBe(false)
    expect(useArtifactStore.getState().artifacts['flow-1']).toBeTruthy()
  })

  it('历史回灌（装载即完成）不触发自动打开', () => {
    render(<ChatTimeline messages={[msg('m1', CLOSED_TAG, false)]} />)
    expect(useArtifactStore.getState().isOpen).toBe(false)
    expect(useArtifactStore.getState().artifacts['flow-1']).toBeTruthy()
  })
})

describe('enabled=false 全门控', () => {
  it('关闭时不回灌 antArtifact、不渲染产物卡；重开后恢复回灌', () => {
    useArtifactStore.setState({ enabled: false })
    const view = render(<ChatTimeline messages={[msg('m1', CLOSED_TAG, false)]} />)
    expect(useArtifactStore.getState().artifacts['flow-1']).toBeUndefined()
    // 关闭期间的流式生成不新增入库
    view.rerender(<ChatTimeline messages={[msg('m1', OPEN_TAG, true)]} />)
    expect(useArtifactStore.getState().artifacts['flow-1']).toBeUndefined()
    // 重开恢复：历史整段重新回灌（已是完成态）
    useArtifactStore.setState({ enabled: true })
    view.rerender(<ChatTimeline messages={[msg('m1', CLOSED_TAG, false)]} />)
    expect(useArtifactStore.getState().artifacts['flow-1']).toBeTruthy()
    expect(useArtifactStore.getState().isOpen).toBe(false)
  })

  it('关闭时正在流式中的产物放行完成（不新增、不中断）', () => {
    const view = render(<ChatTimeline messages={[msg('m1', OPEN_TAG, true)]} />)
    expect(useArtifactStore.getState().artifacts['flow-1'].isStreaming).toBe(true)
    useArtifactStore.setState({ enabled: false })
    view.rerender(<ChatTimeline messages={[msg('m1', CLOSED_TAG, false)]} />)
    const art = useArtifactStore.getState().artifacts['flow-1']
    expect(art.isStreaming).toBe(false)
    // 自动打开被门控
    expect(useArtifactStore.getState().isOpen).toBe(false)
  })

  it('关闭时侧栏 Artifacts 入口隐藏，开启时显示', () => {
    act(() => {
      useArtifactStore.setState({ enabled: false })
    })
    const view = render(<Sidebar />)
    expect(view.queryByText('Artifacts')).toBeNull()
    act(() => {
      useArtifactStore.setState({ enabled: true })
    })
    expect(view.getByText('Artifacts')).toBeTruthy()
  })
})

describe('设置开关持久化（localStorage）', () => {
  it('设置面板两个开关可渲染，切换写 localStorage 与 store', () => {
    ;(window as any).electronAPI = {}
    const view = render(<SettingsModal isOpen onClose={() => {}} initialTab="artifacts" />)
    const enabledToggle = view.getByTestId('artifacts-enabled-toggle') as HTMLButtonElement
    const autoToggle = view.getByTestId('artifacts-auto-open-toggle') as HTMLButtonElement
    expect(enabledToggle).toBeTruthy()
    fireEvent.click(enabledToggle)
    expect(useArtifactStore.getState().enabled).toBe(false)
    expect(localStorage.getItem('nexus_artifacts_enabled')).toBe('false')
    fireEvent.click(autoToggle)
    expect(useArtifactStore.getState().autoOpen).toBe(false)
    expect(localStorage.getItem('nexus_artifact_auto_open')).toBe('false')
    // 关闭状态写入的 key 保留（store 惰性初始化同一 key）
    expect(localStorage.getItem('nexus_artifacts_enabled')).toBe('false')
  })
})
