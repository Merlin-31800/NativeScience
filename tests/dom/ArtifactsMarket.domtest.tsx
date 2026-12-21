// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { ArtifactsGalleryView } from '../../src/renderer/src/components/ArtifactsGalleryView'
import { ArtifactCanvas } from '../../src/renderer/src/components/ArtifactCanvas'
import { useMarketStore } from '../../src/renderer/src/stores/marketStore'
import { useArtifactStore } from '../../src/renderer/src/stores/artifactStore'

vi.mock('../../src/renderer/src/components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>
}))

// 市场三 tab UI 的 DOM 契约：mock electronAPI.artifactsMarket（内存实现，形状与
// preload 契约一致），断言 tab 切换 / 分组 / 安装状态机 / 搜索 / 空态 / 发布流。

const BUNDLED_MANIFEST = {
  name: 'nexus-bundled',
  featured: ['doc-template'],
  plugins: [
    {
      name: 'doc-template',
      version: '1.0.0',
      description: '空白模板',
      source: { source: 'directory', path: './doc-template' },
      category: 'docs',
      publisherType: 'official'
    },
    {
      name: 'note-pack',
      version: '1.0.0',
      description: '笔记模板包',
      source: { source: 'directory', path: './note-pack' },
      category: 'docs',
      publisherType: 'community'
    },
    {
      name: 'design-pro',
      version: '1.0.0',
      description: '设计组件包',
      source: { source: 'directory', path: './design-pro' },
      category: 'design',
      publisherType: 'community'
    }
  ]
}

const PERSONAL_MANIFEST = {
  name: 'personal-mkt',
  plugins: [
    {
      name: 'my-pack',
      version: '0.2.0',
      description: '个人发布包',
      source: { source: 'directory', path: './my-pack' },
      category: 'apps'
    }
  ]
}

interface MemPack {
  id: string
  name: string
  marketplace: string
  version: string
  installPath: string
  installedAt: string
  updatedAt: string
  enabled: boolean
  builtin?: boolean
}

function makeMemory() {
  const mem: {
    marketplaces: any[]
    catalogs: Record<string, { manifest: any }>
    installed: MemPack[]
    updates: Record<string, 'none' | 'update-available'>
    publishCalls: any[]
  } = {
    marketplaces: [
      {
        id: 'nexus-bundled',
        source: { source: 'directory', path: '/res/bundled' },
        name: 'nexus-bundled',
        addedAt: '2026-01-01',
        pluginCount: 3,
        builtin: true
      }
    ],
    catalogs: { 'nexus-bundled': { manifest: BUNDLED_MANIFEST } },
    installed: [],
    updates: { 'doc-template@nexus-bundled': 'update-available' },
    publishCalls: []
  }
  const isBuiltin = (marketplace: string) => !!mem.marketplaces.find((m) => m.id === marketplace)?.builtin
  // 返回新数组/新对象：与真实 IPC 的结构化克隆行为一致（同引用会让依赖引用的缓存失效）
  const api = {
    listMarketplaces: async () => [...mem.marketplaces],
    listCatalog: async (id: string) => (mem.catalogs[id] ? { ...mem.catalogs[id] } : null),
    listInstalled: async () => [...mem.installed],
    checkUpdates: async () =>
      Object.entries(mem.updates).map(([id, updateStatus]) => ({ id, updateStatus })),
    addMarketplace: async (input: { source: { source: string; path?: string } }) => {
      if (input.source.source !== 'directory' || !input.source.path) return { ok: false, error: 'bad source' }
      if (!mem.marketplaces.find((m) => m.id === 'personal-mkt')) {
        mem.marketplaces.push({
          id: 'personal-mkt',
          source: input.source,
          name: 'personal-mkt',
          addedAt: '2026-01-02',
          pluginCount: 1
        })
        mem.catalogs['personal-mkt'] = { manifest: PERSONAL_MANIFEST }
      }
      return { ok: true, value: { id: 'personal-mkt' } }
    },
    removeMarketplace: async (id: string) => {
      const i = mem.marketplaces.findIndex((m) => m.id === id)
      if (i < 0) return { ok: false, error: 'not found' }
      mem.marketplaces.splice(i, 1)
      delete mem.catalogs[id]
      return { ok: true, value: true }
    },
    refreshMarketplace: async () => ({ ok: true, value: { pluginCount: 1 } }),
    install: async (packRef: string) => {
      const at = packRef.lastIndexOf('@')
      const name = packRef.slice(0, at)
      const marketplace = packRef.slice(at + 1)
      const entry = mem.catalogs[marketplace]?.manifest.plugins.find((p: any) => p.name === name)
      if (!entry) return { ok: false, error: 'unknown pack' }
      const pack: MemPack = {
        id: packRef,
        name,
        marketplace,
        version: entry.version ?? '0.1.0',
        installPath: `/cache/${name}`,
        installedAt: '2026-01-01',
        updatedAt: '2026-01-01',
        enabled: true,
        builtin: isBuiltin(marketplace)
      }
      const existing = mem.installed.findIndex((p) => p.id === packRef)
      if (existing >= 0) mem.installed[existing] = pack
      else mem.installed.push(pack)
      return { ok: true, value: pack }
    },
    uninstall: async (id: string) => {
      const i = mem.installed.findIndex((p) => p.id === id)
      if (i < 0) return { ok: false, error: 'not installed' }
      if (mem.installed[i].builtin) return { ok: false, error: 'builtin 不可卸载' }
      mem.installed.splice(i, 1)
      return { ok: true, value: true }
    },
    setEnabled: async (id: string, enabled: boolean) => {
      const p = mem.installed.find((x) => x.id === id)
      if (!p) return { ok: false, error: 'not installed' }
      p.enabled = enabled
      return { ok: true, value: p }
    },
    readPackArtifacts: async (_id: string) => ({
      ok: true,
      value: [
        { identifier: 'hello', title: 'Hello Doc', type: 'text/markdown', language: 'markdown', content: '# hello' }
      ]
    }),
    publish: async (input: any) => {
      mem.publishCalls.push(input)
      return { ok: true, value: { packDir: `${input.marketplaceDir}/${input.pack.name}` } }
    }
  }
  return { mem, api }
}

function resetStores() {
  useMarketStore.setState({ ready: false, marketplaces: [], catalogs: {}, installed: [], updates: {}, busy: {} })
  useArtifactStore.setState({ artifacts: {}, activeArtifactId: null, isOpen: false })
}

beforeEach(() => {
  resetStores()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Artifacts 画廊市场视图（DOM 契约）', () => {
  it('市场 tab：公开源分组渲染（精选置顶 + 分类分组 + 安装按钮）', async () => {
    const { api } = makeMemory()
    ;(window as any).electronAPI = { artifactsMarket: api }
    const view = render(<ArtifactsGalleryView />)
    await waitFor(() => expect(useMarketStore.getState().ready).toBe(true))
    fireEvent.click(view.getByRole('button', { name: '市场' }))
    // 分组：featured 置顶 + category 分组折叠头
    expect(view.getByText('精选')).toBeTruthy()
    expect(view.getByText('文档')).toBeTruthy()
    expect(view.getByText('设计')).toBeTruthy()
    // 行卡：名称 + 版本 + 安装按钮（未安装态，3 个包）
    expect(view.getByText('doc-template')).toBeTruthy()
    expect(view.getAllByText('v1.0.0').length).toBe(3)
    expect(view.getAllByRole('button', { name: '安装' }).length).toBe(3)
  })

  it('安装状态机：安装 → 安装中… → 启停 toggle；builtin 无卸载入口；update-available 显示更新', async () => {
    const { mem, api } = makeMemory()
    ;(window as any).electronAPI = { artifactsMarket: api }
    const view = render(<ArtifactsGalleryView />)
    await waitFor(() => expect(useMarketStore.getState().ready).toBe(true))
    fireEvent.click(view.getByRole('button', { name: '市场' }))

    // 安装中：install 挂起时按钮进入 busy 态
    let release!: (v: unknown) => void
    const gate = new Promise((resolve) => (release = resolve))
    const realInstall = api.install
    api.install = async (packRef: string) => {
      await gate
      return realInstall(packRef)
    }
    fireEvent.click(view.getAllByRole('button', { name: '安装' })[0])
    await waitFor(() => expect(view.getByText('安装中…')).toBeTruthy())
    release(undefined)
    // 安装完成：toggle 出现且启用；该包有 update-available → 更新按钮出现
    const sw = await waitFor(() => view.getByRole('switch', { name: /doc-template@nexus-bundled/ }))
    expect(sw.getAttribute('aria-checked')).toBe('true')
    expect(view.getByRole('button', { name: '更新' })).toBeTruthy()
    // 停用 → aria-checked 翻转
    fireEvent.click(view.getByRole('switch', { name: /doc-template@nexus-bundled/ }))
    await waitFor(() =>
      expect(view.getByRole('switch', { name: /doc-template@nexus-bundled/ }).getAttribute('aria-checked')).toBe('false')
    )
    // builtin 播种包：UI 不提供卸载入口（与主进程拒卸双重保险）
    expect(view.queryByTitle('卸载')).toBeNull()
  })

  it('搜索过滤与空结果', async () => {
    const { api } = makeMemory()
    ;(window as any).electronAPI = { artifactsMarket: api }
    const view = render(<ArtifactsGalleryView />)
    await waitFor(() => expect(useMarketStore.getState().ready).toBe(true))
    fireEvent.click(view.getByRole('button', { name: '市场' }))
    fireEvent.click(view.getByTitle('搜索'))
    const input = view.getByPlaceholderText('搜索内容包') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'design' } })
    await waitFor(() => expect(view.queryByText('doc-template')).toBeNull())
    expect(view.getByText('design-pro')).toBeTruthy()
    fireEvent.change(input, { target: { value: 'zzz-no-hit' } })
    await waitFor(() => expect(view.getByText('没有匹配的内容包')).toBeTruthy())
  })

  it('个人源：空态 → 添加市场（pickFolder→directory 源）→ 安装 → 卸载 → 移除市场', async () => {
    const { mem, api } = makeMemory()
    const pickFolder = vi.fn(async () => 'D:/tmp/my-market')
    ;(window as any).electronAPI = { pickFolder, artifactsMarket: api }
    const view = render(<ArtifactsGalleryView />)
    await waitFor(() => expect(useMarketStore.getState().ready).toBe(true))
    fireEvent.click(view.getByRole('button', { name: '市场' }))
    fireEvent.click(view.getByRole('button', { name: '个人' }))
    expect(view.getByText(/个人来源还没有内容包/)).toBeTruthy()

    // pickFolder 返回 null：不触发添加
    ;(pickFolder as any).mockResolvedValueOnce(null)
    fireEvent.click(view.getByRole('button', { name: '添加市场' }))
    await waitFor(() => expect(pickFolder).toHaveBeenCalledTimes(1))
    expect(mem.marketplaces.length).toBe(1)

    fireEvent.click(view.getByRole('button', { name: '添加市场' }))
    await waitFor(() => expect(mem.marketplaces.find((m) => m.id === 'personal-mkt')).toBeTruthy())
    expect(mem.marketplaces[1].source).toEqual({ source: 'directory', path: 'D:/tmp/my-market' })
    await waitFor(() => expect(view.getByText('my-pack')).toBeTruthy())

    // 个人包安装 → 非 builtin 提供卸载 → 卸载后回到未安装态
    fireEvent.click(view.getByRole('button', { name: '安装' }))
    await waitFor(() => expect(view.getByRole('switch', { name: /my-pack@personal-mkt/ })).toBeTruthy())
    fireEvent.click(view.getByTitle('卸载'))
    await waitFor(() => expect(mem.installed.length).toBe(0))
    await waitFor(() => expect(view.getByRole('button', { name: '安装' })).toBeTruthy())

    // 移除市场：confirm 通过 → 市场消失回到空态
    fireEvent.click(view.getByTitle('移除市场'))
    await waitFor(() => expect(mem.marketplaces.length).toBe(1))
    await waitFor(() => expect(view.getByText(/个人来源还没有内容包/)).toBeTruthy())
  })

  it('全部 tab：已安装启用包虚拟卡，点击读包注水 artifactStore 并打开', async () => {
    const { mem, api } = makeMemory()
    mem.installed.push({
      id: 'doc-template@nexus-bundled',
      name: 'doc-template',
      marketplace: 'nexus-bundled',
      version: '1.0.0',
      installPath: '/cache/doc-template',
      installedAt: '',
      updatedAt: '',
      enabled: true,
      builtin: true
    })
    ;(window as any).electronAPI = { artifactsMarket: api }
    const onOpenArtifact = vi.fn()
    const view = render(<ArtifactsGalleryView onOpenArtifact={onOpenArtifact} />)
    await waitFor(() => expect(useMarketStore.getState().ready).toBe(true))
    // 默认全部 tab：虚拟卡可见（标题 + 内容包后缀）
    expect(view.getByText('doc-template')).toBeTruthy()
    expect(view.getByText(/内容包 · v1\.0\.0/)).toBeTruthy()
    fireEvent.click(view.getByText('doc-template'))
    await waitFor(() =>
      expect(useArtifactStore.getState().activeArtifactId).toBe('pack:doc-template@nexus-bundled:hello')
    )
    expect(useArtifactStore.getState().artifacts['pack:doc-template@nexus-bundled:hello']?.versions[0]).toBe(
      '# hello'
    )
    expect(onOpenArtifact).toHaveBeenCalledWith('pack:doc-template@nexus-bundled:hello')
  })

  it('画布发布流：导出菜单 → pickFolder → publish（包名 slug 化）；失败显示发布失败', async () => {
    const { mem, api } = makeMemory()
    const pickFolder = vi.fn(async () => 'D:/tmp/pub-mkt')
    ;(window as any).electronAPI = { pickFolder, artifactsMarket: api }
    const now = Date.now()
    useArtifactStore.setState({
      artifacts: {
        'Demo Doc!': {
          id: 'Demo Doc!',
          identifier: 'Demo Doc!',
          title: 'Demo Doc',
          type: 'text/markdown',
          language: 'markdown',
          versions: ['# demo'],
          activeVersionIndex: 0,
          isStreaming: false,
          createdAt: now,
          updatedAt: now
        }
      },
      activeArtifactId: 'Demo Doc!',
      isOpen: true
    })
    const view = render(<ArtifactCanvas />)
    fireEvent.click(view.getByRole('button', { name: '导出' }))
    fireEvent.click(view.getByRole('button', { name: '发布到市场' }))
    await waitFor(() => expect(mem.publishCalls.length).toBe(1))
    expect(mem.publishCalls[0].marketplaceDir).toBe('D:/tmp/pub-mkt')
    // 包名规则 ^[a-z0-9][a-z0-9._-]{0,127}$：大写/空格/感叹号折叠
    expect(mem.publishCalls[0].pack.name).toBe('demo-doc')
    expect(mem.publishCalls[0].pack.artifacts[0].content).toBe('# demo')
    // 成功反馈：✓ + title 提示
    await waitFor(() =>
      expect(view.getByTitle('已发布到市场目录，可在「市场」页添加该目录后安装')).toBeTruthy()
    )

    // 失败路径：同一菜单内再发布，服务端报错 → 红字发布失败
    api.publish = async (input: any) => {
      mem.publishCalls.push(input)
      return { ok: false, error: '磁盘已满' }
    }
    fireEvent.click(view.getByTitle('已发布到市场目录，可在「市场」页添加该目录后安装'))
    await waitFor(() => expect(mem.publishCalls.length).toBe(2))
    await waitFor(() => expect(view.getByText('发布失败')).toBeTruthy())
  })
})
