import { create } from 'zustand'
import {
  ArtifactSource,
  InstalledPack,
  KnownMarketplace,
  MarketplaceManifest,
  MarketResult,
  PackArtifact
} from '../../../shared/artifactMarket'

/**
 * 市场状态切片（与 artifactStore 分离：市场包与 LLM 流式生成产物不共享键空间，
 * 规避双写冲突；画廊 UI 层合并展示）。全部动作经 preload 的 artifactsMarket IPC，
 * 持久化在主进程 userData/artifacts-market。
 */

interface MarketCatalog {
  id: string
  manifest: MarketplaceManifest
  builtin: boolean
}

interface MarketStoreState {
  ready: boolean
  marketplaces: KnownMarketplace[]
  catalogs: Record<string, MarketCatalog>
  installed: InstalledPack[]
  updates: Record<string, 'none' | 'update-available'>
  /** renderer 侧进行中标记：key = packRef 或 id */
  busy: Record<string, boolean>

  init: () => Promise<void>
  reload: () => Promise<void>
  addMarketplace: (input: { source: ArtifactSource; description?: string }) => Promise<{ ok: boolean; error?: string; id?: string }>
  removeMarketplace: (id: string) => Promise<{ ok: boolean; error?: string }>
  refreshMarketplace: (id: string) => Promise<{ ok: boolean; error?: string }>
  install: (packRef: string) => Promise<{ ok: boolean; error?: string }>
  uninstall: (id: string) => Promise<{ ok: boolean; error?: string }>
  setEnabled: (id: string, enabled: boolean) => Promise<{ ok: boolean; error?: string }>
  readPackArtifacts: (id: string) => Promise<PackArtifact[] | null>
}

function api() {
  // bun:test / 旧 preload 下无该命名空间：动作直接返回失败（fail-closed，UI 可提示）
  return (typeof window !== 'undefined' ? window.electronAPI?.artifactsMarket : undefined) as
    | NonNullable<Window['electronAPI']>['artifactsMarket']
    | undefined
}

function toResult(r: MarketResult<unknown>): { ok: boolean; error?: string } {
  return r.ok ? { ok: true } : { ok: false, error: r.error }
}

export const useMarketStore = create<MarketStoreState>((set, get) => ({
  ready: false,
  marketplaces: [],
  catalogs: {},
  installed: [],
  updates: {},
  busy: {},

  init: async () => {
    if (get().ready || !api()) return
    await get().reload()
  },

  reload: async () => {
    const a = api()
    if (!a) return
    const [marketplaces, installed, updates] = await Promise.all([
      a.listMarketplaces(),
      a.listInstalled(),
      a.checkUpdates()
    ])
    const catalogs: Record<string, MarketCatalog> = {}
    for (const m of marketplaces) {
      const catalog = await a.listCatalog(m.id)
      if (catalog) catalogs[m.id] = { id: m.id, manifest: catalog.manifest, builtin: !!m.builtin }
    }
    const updateMap: Record<string, 'none' | 'update-available'> = {}
    for (const u of updates) updateMap[u.id] = u.updateStatus
    // 克隆数组：mock/旧 preload 可能返回同一引用，靠引用变化驱动的 useMemo 会失效
    set({ ready: true, marketplaces: [...marketplaces], installed: [...installed], updates: updateMap, catalogs })
  },

  addMarketplace: async (input) => {
    const a = api()
    if (!a) return { ok: false, error: '市场接口不可用' }
    const raw = await a.addMarketplace(input)
    if (!raw.ok) return { ok: false, error: raw.error }
    await get().reload()
    return { ok: true }
  },

  removeMarketplace: async (id) => {
    const a = api()
    if (!a) return { ok: false, error: '市场接口不可用' }
    const r = toResult(await a.removeMarketplace(id))
    if (r.ok) await get().reload()
    return r
  },

  refreshMarketplace: async (id) => {
    const a = api()
    if (!a) return { ok: false, error: '市场接口不可用' }
    set((s) => ({ busy: { ...s.busy, [`refresh:${id}`]: true } }))
    try {
      const r = toResult(await a.refreshMarketplace(id))
      if (r.ok) await get().reload()
      return r
    } finally {
      set((s) => ({ busy: { ...s.busy, [`refresh:${id}`]: false } }))
    }
  },

  install: async (packRef) => {
    const a = api()
    if (!a) return { ok: false, error: '市场接口不可用' }
    set((s) => ({ busy: { ...s.busy, [packRef]: true } }))
    try {
      const raw = await a.install(packRef)
      if (!raw.ok) return { ok: false, error: raw.error }
      await get().reload()
      return { ok: true }
    } finally {
      set((s) => ({ busy: { ...s.busy, [packRef]: false } }))
    }
  },

  uninstall: async (id) => {
    const a = api()
    if (!a) return { ok: false, error: '市场接口不可用' }
    const r = toResult(await a.uninstall(id))
    if (r.ok) await get().reload()
    return r
  },

  setEnabled: async (id, enabled) => {
    const a = api()
    if (!a) return { ok: false, error: '市场接口不可用' }
    // 乐观更新：toggle 即时反馈，失败回滚
    const prev = get().installed
    set({
      installed: prev.map((p) => (p.id === id ? { ...p, enabled } : p))
    })
    const raw = await a.setEnabled(id, enabled)
    if (!raw.ok) {
      set({ installed: prev })
      return { ok: false, error: raw.error }
    }
    await get().reload()
    return { ok: true }
  },

  readPackArtifacts: async (id) => {
    const a = api()
    if (!a) return null
    const r = await a.readPackArtifacts(id)
    return r.ok ? r.value : null
  }
}))

if (typeof window !== 'undefined') {
  ;(window as any).useMarketStore = useMarketStore
}
