// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { ArtifactCanvas } from '../../src/renderer/src/components/ArtifactCanvas'
import { useArtifactStore, ArtifactData } from '../../src/renderer/src/stores/artifactStore'

vi.mock('../../src/renderer/src/components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="md-preview">MD:{content}</div>
}))

// 画布源码编辑 DOM 契约：五类型编辑态 / 实时与防抖预览 / Ctrl+S 追加版本 /
// 草稿持久化恢复 / 版本切换保护 / 流式禁编辑 / 沙箱错误条。

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function seedArtifact(overrides: Partial<ArtifactData>): string {
  const base: ArtifactData = {
    id: 'demo',
    identifier: 'demo',
    title: 'Demo',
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
    isOpen: true
  }))
  return art.identifier
}

function getEditor(view: ReturnType<typeof render>) {
  return view.getByTestId('artifact-source-editor') as HTMLTextAreaElement
}

function openCodeMode(view: ReturnType<typeof render>) {
  fireEvent.click(view.getByRole('button', { name: '代码' }))
}

beforeEach(() => {
  useArtifactStore.setState({ artifacts: {}, activeArtifactId: null, isOpen: false, viewMode: 'preview' })
  localStorage.clear()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('Artifact 画布源码编辑（DOM 契约）', () => {
  it('预览模式显示「编辑内容」入口，一键进入编辑态并出现操作提示', () => {
    seedArtifact({})
    const view = render(<ArtifactCanvas />)
    // 预览态：入口可见，textarea 不存在
    const entry = view.getByTestId('artifact-edit-entry')
    expect(entry.textContent).toContain('编辑内容')
    expect(view.queryByTestId('artifact-source-editor')).toBeNull()
    fireEvent.click(entry)
    // 进入代码（编辑）模式：textarea + 操作提示 + 保存钮
    expect(view.getByTestId('artifact-source-editor')).toBeTruthy()
    expect(view.getByText(/直接修改源码/)).toBeTruthy()
    expect(view.getByRole('button', { name: '保存' })).toBeTruthy()
  })

  it('Markdown：代码模式双栏实时预览，Ctrl+S 追加新版本并清草稿', async () => {
    seedArtifact({})
    const view = render(<ArtifactCanvas />)
    openCodeMode(view)
    const editor = getEditor(view)
    expect(editor.value).toBe('# hello')
    // 编辑 → 防抖后预览更新
    fireEvent.change(editor, { target: { value: '# changed body' } })
    expect(view.getByText('未保存草稿')).toBeTruthy()
    await waitFor(() => expect(view.getByTestId('md-preview').textContent).toBe('MD:# changed body'), { timeout: 1500 })
    // 未保存：store 未变
    expect(useArtifactStore.getState().artifacts.demo.versions.length).toBe(1)
    // Ctrl+S → 追加版本 + 活跃版本切换 + 草稿清除
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    const art = useArtifactStore.getState().artifacts.demo
    expect(art.versions.length).toBe(2)
    expect(art.versions[1]).toBe('# changed body')
    expect(art.activeVersionIndex).toBe(1)
    expect(getEditor(view).value).toBe('# changed body')
    expect(view.queryByText('未保存草稿')).toBeNull()
    // localStorage 草稿已清除
    expect(localStorage.getItem('nexus-artifact-draft:demo')).toBeNull()
  })

  it('草稿自动持久化：刷新（重挂载）后恢复，保存后清除', async () => {
    seedArtifact({})
    const view = render(<ArtifactCanvas />)
    openCodeMode(view)
    fireEvent.change(getEditor(view), { target: { value: '# draft in progress' } })
    await waitFor(() => expect(localStorage.getItem('nexus-artifact-draft:demo')).toBeTruthy())
    // 重挂载（模拟重开画布）
    cleanup()
    const view2 = render(<ArtifactCanvas />)
    openCodeMode(view2)
    expect(getEditor(view2).value).toBe('# draft in progress')
    expect(view2.getByText('未保存草稿')).toBeTruthy()
    // 保存 → 草稿与正式版本都正确
    fireEvent.click(view2.getByRole('button', { name: '保存' }))
    const art = useArtifactStore.getState().artifacts.demo
    expect(art.versions[art.versions.length - 1]).toBe('# draft in progress')
    expect(localStorage.getItem('nexus-artifact-draft:demo')).toBeNull()
  })

  it('版本切换保护：脏草稿需确认，确认后丢弃草稿并切版本', async () => {
    seedArtifact({ versions: ['# v1', '# v2'], activeVersionIndex: 1 })
    const view = render(<ArtifactCanvas />)
    openCodeMode(view)
    fireEvent.change(getEditor(view), { target: { value: '# editing' } })
    // 拒绝确认：版本不动、草稿保留
    ;(window.confirm as ReturnType<typeof vi.fn>).mockReturnValueOnce(false)
    fireEvent.click(view.getByTitle('上一版本'))
    expect(view.getByTestId('artifact-source-editor').value).toBe('# editing')
    expect(useArtifactStore.getState().artifacts.demo.activeVersionIndex).toBe(1)
    // 确认：草稿丢弃、切到 v1
    fireEvent.click(view.getByTitle('上一版本'))
    expect(window.confirm).toHaveBeenCalled()
    expect(useArtifactStore.getState().artifacts.demo.activeVersionIndex).toBe(0)
    expect(getEditor(view).value).toBe('# v1')
  })

  it('流式生成中：编辑禁用、保存禁用、Ctrl+S 无效', () => {
    seedArtifact({ isStreaming: true })
    const view = render(<ArtifactCanvas />)
    openCodeMode(view)
    const editor = getEditor(view)
    expect(editor.disabled).toBe(true)
    expect(view.getByText('实时生成中…')).toBeTruthy()
    expect((view.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(useArtifactStore.getState().artifacts.demo.versions.length).toBe(1)
  })

  it('React：编辑经防抖进入沙箱 srcDoc；错误回传显示错误条', async () => {
    seedArtifact({
      identifier: 'rc',
      type: 'application/vnd.ant.react',
      language: 'typescript',
      versions: ['export default function App() { return null }']
    })
    const view = render(<ArtifactCanvas />)
    openCodeMode(view)
    fireEvent.change(getEditor(view), { target: { value: 'export default function App() { return <div>BROKEN( { }' } })
    await waitFor(
      () => {
        const frame = view.container.querySelector('iframe[title="React Sandbox"]') as HTMLIFrameElement | null
        expect(frame?.getAttribute('srcdoc') ?? '').toContain('BROKEN')
      },
      { timeout: 1500 }
    )
    // 沙箱错误回传 → 错误条（状态更新在事件外，用 waitFor 等 React 提交）
    expect(view.queryByText('预览错误')).toBeNull()
    window.dispatchEvent(
      new MessageEvent('message', { data: { source: 'nexus-react-sandbox', message: 'SyntaxError: boom' } })
    )
    await waitFor(() => expect(view.getByText('预览错误')).toBeTruthy(), { timeout: 1500 })
    expect(view.getByText(/SyntaxError: boom/)).toBeTruthy()
  })

  it('纯代码类型（vnd.ant.code）：单栏编辑无预览；内容无变化保存不追加版本', () => {
    seedArtifact({ identifier: 'plain', type: 'application/vnd.ant.code', language: 'python', versions: ['print(1)'] })
    const view = render(<ArtifactCanvas />)
    // vnd.ant.code 默认进 code 视图（openArtifact 逻辑），state 直接给 preview 需手动切
    openCodeMode(view)
    expect(view.container.querySelector('iframe')).toBeNull()
    expect(view.queryByTestId('md-preview')).toBeNull()
    // 编辑回原内容再保存：不追加版本、草稿清除
    const editor = getEditor(view)
    fireEvent.change(editor, { target: { value: 'print(2)' } })
    fireEvent.change(editor, { target: { value: 'print(1)' } })
    fireEvent.click(view.getByRole('button', { name: '保存' }))
    const art = useArtifactStore.getState().artifacts.plain
    expect(art.versions.length).toBe(1)
    expect(view.queryByText('未保存草稿')).toBeNull()
  })

  it('SVG 与 HTML：编辑后预览内容随防抖更新', async () => {
    seedArtifact({ identifier: 'svg1', type: 'image/svg+xml', language: 'svg', versions: ['<svg xmlns="http://www.w3.org/2000/svg"></svg>'] })
    const view = render(<ArtifactCanvas />)
    openCodeMode(view)
    fireEvent.change(getEditor(view), { target: { value: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>' } })
    await waitFor(() => {
      // happy-dom 序列化自闭合标签为展开形式，断言属性而非完整字符串
      expect(view.container.innerHTML).toContain('circle')
      expect(view.container.innerHTML).toContain('r="4"')
    }, { timeout: 1500 })
  })

  it('产物会话间持久化：保存后防抖落盘；重启（重置模块）后注水，流式状态强制复位', async () => {
    seedArtifact({})
    const view = render(<ArtifactCanvas />)
    openCodeMode(view)
    fireEvent.change(getEditor(view), { target: { value: '# persisted' } })
    fireEvent.click(view.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      const raw = localStorage.getItem('nexus-artifacts-store:v1')
      expect(raw).toBeTruthy()
      expect(raw).toContain('# persisted')
    }, { timeout: 1500 })
    // 模拟重启：脏污流式状态写入存储 → 重置模块重新加载 store → 注水并复位
    const stored = JSON.parse(localStorage.getItem('nexus-artifacts-store:v1')!)
    stored.artifacts.demo.isStreaming = true
    localStorage.setItem('nexus-artifacts-store:v1', JSON.stringify(stored))
    cleanup()
    vi.resetModules()
    const fresh = await import('../../src/renderer/src/stores/artifactStore')
    const state = fresh.useArtifactStore.getState()
    expect(state.artifacts.demo?.versions[state.artifacts.demo.versions.length - 1]).toBe('# persisted')
    expect(state.artifacts.demo?.isStreaming).toBe(false)
  })
})
