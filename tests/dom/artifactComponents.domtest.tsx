// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { ArtifactCard } from '../../src/renderer/src/components/ArtifactCard'
import { ArtifactCanvas } from '../../src/renderer/src/components/ArtifactCanvas'
import { ArtifactsGalleryView } from '../../src/renderer/src/components/ArtifactsGalleryView'
import { useArtifactStore } from '../../src/renderer/src/stores/artifactStore'

describe('ArtifactCard & ArtifactCanvas 集成测试', () => {
  beforeEach(() => {
    useArtifactStore.getState().clearArtifacts()
  })

  it('渲染 ArtifactCard，并在点击时打开 ArtifactCanvas', () => {
    // 1. 模拟上报 Artifact
    useArtifactStore.getState().upsertArtifact({
      identifier: 'test-card-app',
      title: '测试组件',
      type: 'application/vnd.ant.react',
      language: 'tsx',
      content: 'export default function App() { return <div>Hello App</div>; }',
      isStreaming: false
    })

    // 2. 渲染 Card 和 Canvas
    render(
      <div>
        <ArtifactCard
          identifier="test-card-app"
          title="测试组件"
          artifactType="application/vnd.ant.react"
          language="tsx"
          isComplete={true}
        />
        <ArtifactCanvas />
      </div>
    )

    // 初始态：卡片可见，画板未展开
    expect(screen.getByText('测试组件')).toBeTruthy()
    expect(screen.getByText(/React Component/)).toBeTruthy()
    expect(screen.queryByTitle('关闭画板')).toBeNull()

    // 点击卡片
    fireEvent.click(screen.getByText('测试组件'))

    // 画板展开，可见关闭按钮与预览/代码模式切换器
    expect(screen.getByTitle('关闭画板')).toBeTruthy()
    expect(screen.getByText('预览')).toBeTruthy()
    expect(screen.getByText('代码')).toBeTruthy()

    // 切换至代码视图
    fireEvent.click(screen.getByText('代码'))
    expect(screen.getByText(/Hello App/)).toBeTruthy()

    // 点击关闭按钮收起画板
    fireEvent.click(screen.getByTitle('关闭画板'))
    expect(screen.queryByTitle('关闭画板')).toBeNull()
  })

  it('支持同一 identifier 的多版本迭代与回溯', () => {
    // 首次创建 V1
    useArtifactStore.getState().upsertArtifact({
      identifier: 'versioned-doc',
      title: '设计文档',
      type: 'text/markdown',
      content: '# Version 1 Content',
      isStreaming: false
    })

    // 再次推入 V2
    useArtifactStore.getState().upsertArtifact({
      identifier: 'versioned-doc',
      title: '设计文档',
      type: 'text/markdown',
      content: '# Version 2 Content Updated',
      isStreaming: true
    })

    const art = useArtifactStore.getState().artifacts['versioned-doc']
    expect(art).toBeTruthy()
    expect(art.versions.length).toBe(2)
    expect(art.activeVersionIndex).toBe(1)
    expect(art.versions[0]).toBe('# Version 1 Content')
    expect(art.versions[1]).toBe('# Version 2 Content Updated')

    // 切换回 V1
    useArtifactStore.getState().setVersion('versioned-doc', 0)
    expect(useArtifactStore.getState().artifacts['versioned-doc'].activeVersionIndex).toBe(0)
  })

  it('支持拖拽把手与双击复位画板宽度', () => {
    useArtifactStore.getState().upsertArtifact({
      identifier: 'test-resize',
      title: '可调整组件',
      type: 'text/markdown',
      content: '# 内容',
      isStreaming: false
    })
    useArtifactStore.getState().openArtifact('test-resize')

    render(<ArtifactCanvas />)

    const handle = screen.getByTestId('artifact-resize-handle')
    expect(handle).toBeTruthy()

    // 触发 doubleClick 复位
    fireEvent.doubleClick(handle)
    expect(useArtifactStore.getState().width).toBeGreaterThanOrEqual(320)
  })

  it('渲染 ArtifactsGalleryView 并支持模版新建与卡片联动画板', () => {
    render(
      <div>
        <ArtifactsGalleryView />
        <ArtifactCanvas />
      </div>
    )

    // 1. 验证标题与分段 Tab（P1 起「与您共享」升级为「市场」）
    expect(screen.getByRole('heading', { level: 1, name: 'Artifacts' })).toBeTruthy()
    expect(screen.getByText('全部')).toBeTruthy()
    expect(screen.getByText('我的')).toBeTruthy()
    expect(screen.getByText('市场')).toBeTruthy()

    // 2. 验证创建新内容模版卡
    expect(screen.getByText('创建新内容')).toBeTruthy()
    expect(screen.getByText('文档')).toBeTruthy()
    expect(screen.getByText('幻灯片')).toBeTruthy()
    expect(screen.getByText('设计')).toBeTruthy()

    // 3. 验证默认官方种子卡片「类 Artifacts 功能开发计划」
    expect(screen.getAllByText('类 Artifacts 功能开发计划').length).toBeGreaterThanOrEqual(1)

    // 4. 点击该卡片打开画板
    fireEvent.click(screen.getAllByText('类 Artifacts 功能开发计划')[0])
    expect(useArtifactStore.getState().activeArtifactId).toBe('artifact-dev-plan')
    expect(screen.getByTitle('关闭画板')).toBeTruthy()
  })
})

