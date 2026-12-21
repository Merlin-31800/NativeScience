// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, cleanup } from '@testing-library/react'
import { ArtifactsModal } from '../../src/renderer/src/components/ArtifactsModal'
import { useArtifactStore, ArtifactData } from '../../src/renderer/src/stores/artifactStore'

// 产物列表模态 DOM 契约：行列表 + 本次会话/更早分组 + 键盘
// （↑↓/Enter 打开/C 复制/D 删除/F 宽度切换/Esc 关闭）+ 搜索 + 输入框焦点不抢字母键。

const NOW = Date.now()

function seed(identifier: string, overrides: Partial<ArtifactData>): string {
  const base: ArtifactData = {
    id: identifier,
    identifier,
    title: identifier,
    type: 'text/markdown',
    language: 'markdown',
    versions: [`# ${identifier} v1`],
    activeVersionIndex: 0,
    isStreaming: false,
    createdAt: NOW - 48 * 3600 * 1000,
    updatedAt: NOW - 48 * 3600 * 1000
  }
  const art = { ...base, ...overrides, identifier }
  useArtifactStore.setState((s) => ({
    artifacts: { ...s.artifacts, [identifier]: art },
    lastOpenedId: s.lastOpenedId
  }))
  return identifier
}

function openModal() {
  useArtifactStore.setState({ isGalleryOpen: true })
  return render(<ArtifactsModal />)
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
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('ArtifactsModal 键盘列表模态（DOM 契约）', () => {
  it('行列表呈现名称/版本数/更新时间，并按「本次会话/更早」分组', () => {
    // updatedAt 取调用时刻（必然晚于组件模块的 SESSION_START），归入「本次会话」组
    seed('fresh-doc', { title: '新产物', updatedAt: Date.now(), versions: ['a', 'b'], activeVersionIndex: 1 })
    seed('old-doc', { title: '旧产物' })
    const view = openModal()
    expect(view.getByText('新产物')).toBeTruthy()
    expect(view.getByText('旧产物')).toBeTruthy()
    expect(view.getByText('本次会话')).toBeTruthy()
    expect(view.getByText('更早')).toBeTruthy()
    const rows = view.getAllByTestId('artifact-row')
    expect(rows.length).toBe(2)
    // v2/2 徽章（activeVersionIndex 1 + versions 2）
    expect(rows[0].textContent).toContain('v2/2')
  })

  it('↑↓ 移动高亮，Enter 打开画布并关闭模态', () => {
    seed('a-doc', { title: '甲' })
    seed('b-doc', { title: '乙', updatedAt: NOW - 48 * 3600 * 1000 })
    const view = openModal()
    const rows = view.getAllByTestId('artifact-row')
    expect(rows[0].getAttribute('data-selected')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    const rowsAfter = view.getAllByTestId('artifact-row')
    expect(rowsAfter[1].getAttribute('data-selected')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Enter' })
    const st = useArtifactStore.getState()
    expect(st.isOpen).toBe(true)
    expect(st.isGalleryOpen).toBe(false)
    expect(['a-doc', 'b-doc']).toContain(st.activeArtifactId)
  })

  it('C 复制当前版本内容到剪贴板', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    seed('copy-me', { title: '可复制', versions: ['# v1 body', '# v2 body'], activeVersionIndex: 1 })
    const view = openModal()
    fireEvent.keyDown(window, { key: 'c' })
    expect(writeText).toHaveBeenCalledWith('# v2 body')
  })

  it('D 删除需确认，确认后行与 store 同步移除', () => {
    const confirmSpy = window.confirm as ReturnType<typeof vi.fn>
    seed('doomed', { title: '待删除' })
    const view = openModal()
    fireEvent.keyDown(window, { key: 'd' })
    expect(confirmSpy).toHaveBeenCalled()
    expect(useArtifactStore.getState().artifacts['doomed']).toBeUndefined()
    expect(view.queryByText('待删除')).toBeNull()
  })

  it('F 打开画布并切换到近全屏宽度', () => {
    seed('wide-doc', { title: '宽屏' })
    const view = openModal()
    fireEvent.keyDown(window, { key: 'f' })
    const st = useArtifactStore.getState()
    expect(st.isOpen).toBe(true)
    expect(st.isGalleryOpen).toBe(false)
    expect(st.width).toBeGreaterThan(700)
  })

  it('Esc 关闭模态；搜索框聚焦时字母键不触发删除', () => {
    seed('safe-doc', { title: '不被误删' })
    const view = openModal()
    const input = view.getByPlaceholderText('搜索产物名称、类型或标识符...') as HTMLInputElement
    fireEvent.keyDown(input, { key: 'd' })
    expect(useArtifactStore.getState().artifacts['safe-doc']).toBeTruthy()
    // 搜索过滤
    fireEvent.change(input, { target: { value: 'zzz-none' } })
    expect(view.queryAllByTestId('artifact-row').length).toBe(0)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useArtifactStore.getState().isGalleryOpen).toBe(false)
  })

  it('空态：无产物时显示空态文案', () => {
    const view = openModal()
    expect(view.getByText('当前暂无独立产物')).toBeTruthy()
  })
})
