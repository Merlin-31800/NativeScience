import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import { useMarketStore } from '../../src/renderer/src/stores/marketStore'

/**
 * 集成与接口测试（P0）：
 * ① IPC 契约：preload artifactsMarket 方法 ↔ src/main/index.ts 的 ipcMain.handle
 *    通道一一对应（对真实源码文本断言，漂移即失败）；
 * ② marketStore 注水：mock electronAPI.artifactsMarket 后 init/reload/install/setEnabled
 *    的状态形状（与 UI 消费字段一致）。
 */

const preloadSrc = fs.readFileSync(path.join(import.meta.dir, '../../src/preload/index.ts'), 'utf-8')
const mainSrc = fs.readFileSync(path.join(import.meta.dir, '../../src/main/index.ts'), 'utf-8')

const CHANNELS = [
  'listMarketplaces',
  'listCatalog',
  'addMarketplace',
  'removeMarketplace',
  'refreshMarketplace',
  'install',
  'uninstall',
  'setEnabled',
  'listInstalled',
  'checkUpdates',
  'readPackArtifacts',
  'publish'
] as const

describe('IPC 契约（preload ↔ main 一一对应）', () => {
  it('preload 每个 artifactsMarket 方法都 invoke 对应 artifacts:market:* 通道', () => {
    const apiBlock = preloadSrc.slice(
      preloadSrc.indexOf('artifactsMarket: {'),
      preloadSrc.indexOf('listSubagents:')
    )
    expect(apiBlock.length).toBeGreaterThan(0)
    for (const method of CHANNELS) {
      expect(apiBlock).toContain(`${method}: `)
    }
    expect((apiBlock.match(/ipcRenderer\.invoke\('artifacts:market:/g) ?? []).length).toBe(CHANNELS.length)
  })

  it('main 注册了全部通道的 ipcMain.handle，且无多余 artifacts:market:* 通道', () => {
    for (const method of CHANNELS) {
      expect(mainSrc).toContain(`ipcMain.handle('artifacts:market:${method}'`)
    }
    const registered = mainSrc.match(/ipcMain\.handle\('artifacts:market:([A-Za-z]+)'/g) ?? []
    expect(registered.length).toBe(CHANNELS.length)
    // 播种在 whenReady 触发（fail-open：失败仅记日志不阻塞启动）
    expect(mainSrc).toContain('seedIfNeeded')
  })
})

describe('marketStore 注水（mock electronAPI）', () => {
  const installed = [
    {
      id: 'doc-template@nexus-bundled',
      name: 'doc-template',
      marketplace: 'nexus-bundled',
      version: '1.0.0',
      installPath: 'C:\\cache\\doc-template\\1.0.0',
      installedAt: '2026-11-03T00:00:00.000Z',
      updatedAt: '2026-11-03T00:00:00.000Z',
      enabled: true,
      builtin: true
    }
  ]
  const marketplaces = [
    {
      id: 'nexus-bundled',
      name: 'nexus-bundled',
      source: { source: 'directory', path: '' } as const,
      addedAt: '2026-11-03T00:00:00.000Z',
      pluginCount: 3,
      builtin: true
    }
  ]
  const catalog = {
    manifest: {
      name: 'nexus-bundled',
      featured: ['doc-template'],
      plugins: [
        {
          name: 'doc-template',
          version: '1.0.0',
          description: '文档模板',
          source: { source: 'directory', path: './doc-template' },
          publisherType: 'official' as const
        }
      ]
    },
    sourceRoot: null
  }
  const packArtifacts = [
    { identifier: 'untitled-doc', title: '未命名文档', type: 'text/markdown', content: '# 未命名文档\n' }
  ]

  const calls: string[] = []
  const mockApi = {
    listMarketplaces: async () => {
      calls.push('listMarketplaces')
      return marketplaces
    },
    listCatalog: async () => {
      calls.push('listCatalog')
      return catalog
    },
    addMarketplace: async () => ({ ok: false as const, error: 'mock' }),
    removeMarketplace: async () => ({ ok: false as const, error: 'mock' }),
    refreshMarketplace: async () => ({ ok: true as const, value: { pluginCount: 3 } }),
    install: async () => ({ ok: true as const, value: installed[0] }),
    uninstall: async () => ({ ok: true as const, value: true }),
    setEnabled: async (_: string, enabled: boolean) => ({ ok: true as const, value: { ...installed[0], enabled } }),
    listInstalled: async () => {
      calls.push('listInstalled')
      return installed
    },
    checkUpdates: async () => [{ id: 'doc-template@nexus-bundled', updateStatus: 'update-available' as const }],
    readPackArtifacts: async () => ({ ok: true as const, value: packArtifacts })
  }

  beforeEach(() => {
    calls.length = 0
    ;(globalThis as any).window = { electronAPI: { artifactsMarket: mockApi } }
    // 重置 store 单例状态
    
    useMarketStore.setState({ ready: false, marketplaces: [], catalogs: {}, installed: [], updates: {}, busy: {} })
  })
  afterEach(() => {
    delete (globalThis as any).window
  })

  it('init 注水市场/安装/更新/目录四类状态', async () => {
    
    await useMarketStore.getState().init()
    const s = useMarketStore.getState()
    expect(s.ready).toBe(true)
    expect(s.marketplaces[0]?.id).toBe('nexus-bundled')
    expect(s.catalogs['nexus-bundled']?.manifest.featured).toContain('doc-template')
    expect(s.installed[0]?.enabled).toBe(true)
    expect(s.updates['doc-template@nexus-bundled']).toBe('update-available')
    // init 幂等：ready 后不再重复拉取
    await useMarketStore.getState().init()
    expect(calls.filter((c) => c === 'listMarketplaces').length).toBe(1)
  })

  it('install / setEnabled 走 IPC 并重载状态；无接口环境 fail-closed', async () => {
    
    await useMarketStore.getState().init()
    const r1 = await useMarketStore.getState().install('doc-template')
    expect(r1.ok).toBe(true)
    const r2 = await useMarketStore.getState().setEnabled('doc-template@nexus-bundled', false)
    expect(r2.ok).toBe(true)
    const arts = await useMarketStore.getState().readPackArtifacts('doc-template@nexus-bundled')
    expect(arts?.[0]?.title).toBe('未命名文档')
    // 接口缺失：返回失败且不抛
    ;(globalThis as any).window = {}
    const r3 = await useMarketStore.getState().install('doc-template')
    expect(r3.ok).toBe(false)
  })
})
