// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, cleanup, act } from '@testing-library/react'
import { ArtifactCanvas } from '../../src/renderer/src/components/ArtifactCanvas'
import { useArtifactStore, ArtifactData } from '../../src/renderer/src/stores/artifactStore'

vi.mock('../../src/renderer/src/components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>MD:{content}</div>
}))

// 版本下拉 DOM 契约：触发器 + 版本行（含时间）/ 点击切换（复用脏草稿确认）/
// Esc/外点关闭 / 单版本无触发器 / 旧数据无 versionTimestamps 不炸（回填）。

function seedArtifact(overrides: Partial<ArtifactData>): string {
  const base: ArtifactData = {
    id: 'demo',
    identifier: 'demo',
    title: 'Demo',
    type: 'text/markdown',
    language: 'markdown',
    versions: ['# v1', '# v2'],
    versionTimestamps: [1700000000000, 1700000600000],
    activeVersionIndex: 1,
    isStreaming: false,
    createdAt: 0,
    updatedAt: 0
  }
  const art = { ...base, ...overrides, identifier: overrides.identifier ?? 'demo' }
  useArtifactStore.setState((s) => ({
    artifacts: { ...s.artifacts, [art.identifier]: art },
    activeArtifactId: art.identifier,
    isOpen: true
  }))
  return art.identifier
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

describe('画布版本下拉（DOM 契约）', () => {
  it('多版本显示触发器，点开列出版本+时间，点击切版本', () => {
    seedArtifact({})
    const view = render(<ArtifactCanvas />)
    const trigger = view.getByTestId('version-dropdown-trigger')
    expect(trigger.textContent).toContain('2 / 2')
    expect(view.queryByTestId('version-menu')).toBeNull()
    fireEvent.click(trigger)
    expect(view.getByTestId('version-menu')).toBeTruthy()
    expect(view.getByTestId('version-item-1')).toBeTruthy()
    expect(view.getByTestId('version-item-2')).toBeTruthy()
    // 时间来自 versionTimestamps（与实现同一套本地时区格式化）
    const d = new Date(1700000000000)
    const pad = (n: number) => String(n).padStart(2, '0')
    const expected = `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    expect(view.getByTestId('version-item-1').textContent).toContain(expected)
    fireEvent.click(view.getByTestId('version-item-1'))
    expect(useArtifactStore.getState().artifacts.demo.activeVersionIndex).toBe(0)
    expect(view.queryByTestId('version-menu')).toBeNull()
  })

  it('脏草稿下切版本走 confirm 保护；Esc 与外点关闭菜单', () => {
    const confirmSpy = window.confirm as ReturnType<typeof vi.fn>
    seedArtifact({})
    const view = render(<ArtifactCanvas />)
    // 制造脏草稿
    fireEvent.click(view.getByRole('button', { name: '代码' }))
    const editor = view.getByTestId('artifact-source-editor') as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: '# dirty' } })
    confirmSpy.mockClear()

    fireEvent.click(view.getByTestId('version-dropdown-trigger'))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(view.queryByTestId('version-menu')).toBeNull()

    fireEvent.click(view.getByTestId('version-dropdown-trigger'))
    fireEvent.mouseDown(document.body)
    expect(view.queryByTestId('version-menu')).toBeNull()

    fireEvent.click(view.getByTestId('version-dropdown-trigger'))
    fireEvent.click(view.getByTestId('version-item-1'))
    expect(confirmSpy).toHaveBeenCalled()
    expect(useArtifactStore.getState().artifacts.demo.activeVersionIndex).toBe(0)
  })

  it('单版本无触发器；旧数据无 versionTimestamps 时回填不炸', () => {
    seedArtifact({ versions: ['# only'], versionTimestamps: undefined })
    const view = render(<ArtifactCanvas />)
    expect(view.queryByTestId('version-dropdown-trigger')).toBeNull()

    // 挂载后切 artifact：store 变更需 act 包裹才能同步刷出
    act(() => {
      seedArtifact({ identifier: 'legacy', versions: ['# l1', '# l2'], activeVersionIndex: 0 })
      const legacy = useArtifactStore.getState().artifacts.legacy
      legacy.versionTimestamps = undefined
      useArtifactStore.setState((s) => ({ artifacts: { ...s.artifacts, legacy } }))
    })
    const trigger = view.getByTestId('version-dropdown-trigger')
    fireEvent.click(trigger)
    expect(view.getByTestId('version-item-2')).toBeTruthy()
    // 时间单元格为空但不报错
    expect(view.getByTestId('version-item-2').textContent).not.toContain('NaN')
  })
})
