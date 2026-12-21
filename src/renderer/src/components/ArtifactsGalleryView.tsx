import React, { useState, useMemo, useEffect } from 'react'
import {
  Search,
  SlidersHorizontal,
  List,
  FileText,
  Lock,
  Star,
  MoreVertical,
  Atom,
  Globe,
  Palette,
  Code,
  Trash2,
  Copy,
  ExternalLink,
  Package,
  Plus,
  RefreshCw,
  ChevronDown
} from 'lucide-react'
import { useArtifactStore, ArtifactData } from '../stores/artifactStore'
import { useMarketStore } from '../stores/marketStore'
import { InstalledPack, MarketplaceEntry, MarketplaceManifest } from '../../../shared/artifactMarket'
import { useI18n } from '../i18n'

// 官方 1:1 参考预置卡片（对齐用户截图中的「类 Artifacts 功能开发计划」）
const DEFAULT_SAMPLE_ARTIFACT: ArtifactData = {
  id: 'artifact-dev-plan-sample',
  identifier: 'artifact-dev-plan',
  title: '类 Artifacts 功能开发计划',
  type: 'text/markdown',
  language: 'markdown',
  versions: [
    `# 类 Artifacts 功能开发计划
本节：实现一个交互式实时生成预览与协作共享的原型系统，类似主流大模型平台的 Artifacts 协议。

## 1. 目标与范围
**核心目标**
• 用户在聊天中提出需求，模型输出一段非阻塞的 HTML（含 React / SVG / Markdown）交付件
• 支持独立画板渲染、多版本回溯与代码查看
• 与对话主流程解耦，支持侧边分屏与全屏沉浸式体验`
  ],
  activeVersionIndex: 0,
  isStreaming: false,
  createdAt: Date.now() - 16 * 3600 * 1000,
  updatedAt: Date.now() - 16 * 3600 * 1000
}

interface ArtifactsGalleryViewProps {
  onBackToChat?: () => void
  onOpenArtifact?: (identifier: string) => void
}

export const ArtifactsGalleryView: React.FC<ArtifactsGalleryViewProps> = ({
  onBackToChat: _onBackToChat,
  onOpenArtifact
}) => {
  const { t } = useI18n()
  const { artifacts, openArtifact, deleteArtifact, upsertArtifact, openGallery } = useArtifactStore()
  const market = useMarketStore()

  const [activeTab, setActiveTab] = useState<'all' | 'mine' | 'market'>('all')
  const [marketSource, setMarketSource] = useState<'public' | 'personal'>('public')
  const [searchQuery, setSearchQuery] = useState('')
  const [isSearchOpen, setIsSearchOpen] = useState(false)
  const [favorites, setFavorites] = useState<Record<string, boolean>>({
    'artifact-dev-plan': false
  })
  const [activeMenuId, setActiveMenuId] = useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [marketNotice, setMarketNotice] = useState<string | null>(null)

  useEffect(() => {
    void market.init()
    // zustand 动作引用稳定，仅挂载时注水一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 聚合当前所有产物列表，若尚无产物则带入初始默认样本
  const allArtifacts = useMemo(() => {
    const list = Object.values(artifacts)
    const hasSample = list.some((a) => a.identifier === DEFAULT_SAMPLE_ARTIFACT.identifier)
    const combined = hasSample ? list : [DEFAULT_SAMPLE_ARTIFACT, ...list]
    combined.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))

    if (!searchQuery.trim()) return combined
    const q = searchQuery.toLowerCase()
    return combined.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.identifier.toLowerCase().includes(q) ||
        a.type.toLowerCase().includes(q)
    )
  }, [artifacts, searchQuery])

  const installedByKey = useMemo(() => {
    const map: Record<string, InstalledPack> = {}
    for (const p of market.installed) map[p.id] = p
    return map
  }, [market.installed])

  // 「全部」tab 的已安装启用包虚拟卡
  const enabledPacks = useMemo(() => market.installed.filter((p) => p.enabled), [market.installed])

  const publicMarket = market.marketplaces.find((m) => m.builtin)
  const personalMarkets = market.marketplaces.filter((m) => !m.builtin)

  const categoryLabel = (c?: string) =>
    c === 'docs'
      ? t.marketCategoryDocs
      : c === 'design'
        ? t.marketCategoryDesign
        : c === 'apps'
          ? t.marketCategoryApps
          : c === 'templates'
            ? t.marketCategoryTemplates
            : t.marketCategoryOther

  // 精选置顶 + category 分组 + 客户端子串搜索（name/description）
  const groupEntries = (manifest: MarketplaceManifest) => {
    const q = searchQuery.trim().toLowerCase()
    const match = (e: MarketplaceEntry) =>
      !q || e.name.toLowerCase().includes(q) || (e.description ?? '').toLowerCase().includes(q)
    const featuredNames = new Set(manifest.featured ?? [])
    const featured = manifest.plugins.filter((e) => featuredNames.has(e.name) && match(e))
    const byCat = new Map<string, MarketplaceEntry[]>()
    for (const e of manifest.plugins) {
      if (featuredNames.has(e.name) || !match(e)) continue
      const label = categoryLabel(e.category)
      if (!byCat.has(label)) byCat.set(label, [])
      byCat.get(label)!.push(e)
    }
    const groups: Array<{ key: string; label: string; entries: MarketplaceEntry[] }> = []
    if (featured.length) groups.push({ key: 'featured', label: t.marketFeatured, entries: featured })
    for (const [label, entries] of byCat) groups.push({ key: label, label, entries })
    return groups
  }

  const toggleFavorite = (e: React.MouseEvent, id: string) => {
    e.stopPropagation()
    setFavorites((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  const handleOpenArtifact = (identifier: string) => {
    if (identifier === DEFAULT_SAMPLE_ARTIFACT.identifier && !artifacts[identifier]) {
      // 首次点击时将样本注入 store
      upsertArtifact({
        identifier: DEFAULT_SAMPLE_ARTIFACT.identifier,
        title: DEFAULT_SAMPLE_ARTIFACT.title,
        type: DEFAULT_SAMPLE_ARTIFACT.type,
        language: DEFAULT_SAMPLE_ARTIFACT.language,
        content: DEFAULT_SAMPLE_ARTIFACT.versions[0],
        isStreaming: false
      })
    }
    openArtifact(identifier)
    onOpenArtifact?.(identifier)
  }

  // 已安装包虚拟卡：内容不进画廊 store 直至点击，点击时读包注水并打开首个 artifact
  const handleOpenPack = async (p: InstalledPack) => {
    const arts = await market.readPackArtifacts(p.id)
    if (!arts?.length) return
    for (const a of arts) {
      upsertArtifact({
        identifier: `pack:${p.id}:${a.identifier}`,
        title: a.title,
        type: a.type,
        language: a.language,
        content: a.content,
        isStreaming: false
      })
    }
    const first = `pack:${p.id}:${arts[0].identifier}`
    openArtifact(first)
    onOpenArtifact?.(first)
  }

  const handleInstall = async (packRef: string) => {
    const r = await market.install(packRef)
    if (!r.ok) setMarketNotice(r.error ?? t.publishFail)
  }

  const handleAddMarket = async () => {
    const dir = await window.electronAPI?.pickFolder?.()
    if (!dir) return
    const r = await market.addMarketplace({ source: { source: 'directory', path: dir } })
    if (r.ok) {
      setMarketNotice(null)
      setMarketSource('personal')
    } else {
      setMarketNotice(r.error ?? t.publishFail)
    }
  }

  const handleRemoveMarket = async (id: string) => {
    if (!window.confirm(t.marketRemoveConfirm)) return
    const r = await market.removeMarketplace(id)
    if (!r.ok) setMarketNotice(r.error ?? t.publishFail)
  }

  const handleCreateTemplate = (kind: 'doc' | 'slide' | 'design') => {
    const now = Date.now()
    if (kind === 'doc') {
      const id = `doc-${now.toString(36)}`
      upsertArtifact({
        identifier: id,
        title: t.untitledDoc,
        type: 'text/markdown',
        language: 'markdown',
        content: `# ${t.untitledDoc}\n\n`,
        isStreaming: false
      })
      handleOpenArtifact(id)
    } else if (kind === 'slide') {
      const id = `slide-${now.toString(36)}`
      upsertArtifact({
        identifier: id,
        title: t.slideTitle,
        type: 'text/html',
        language: 'html',
        content: `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-amber-50/40 text-stone-900 flex items-center justify-center min-h-screen p-8">
  <div class="max-w-2xl w-full bg-white rounded-2xl shadow-xl p-12 border border-stone-200 text-center">
    <span class="text-xs uppercase tracking-widest text-[#d97757] font-semibold">${t.templateSlide}</span>
    <h1 class="text-4xl font-serif font-bold text-stone-900 mt-3">${t.slideTitle}</h1>
  </div>
</body>
</html>`,
        isStreaming: false
      })
      handleOpenArtifact(id)
    } else {
      const id = `design-${now.toString(36)}`
      upsertArtifact({
        identifier: id,
        title: t.uiPrototypeTitle,
        type: 'application/vnd.ant.react',
        language: 'typescript',
        content: `import React, { useState } from 'react';
import { Smartphone, Bell, Heart, Share2, Sparkles } from 'lucide-react';

export default function MobilePrototype() {
  const [likes, setLikes] = useState(42);
  const [liked, setLiked] = useState(false);

  return (
    <div className="flex items-center justify-center min-h-screen bg-neutral-100 p-6">
      <div className="w-[340px] bg-white rounded-[40px] shadow-2xl border-[6px] border-neutral-900 overflow-hidden flex flex-col h-[640px]">
        {/* Dynamic Island */}
        <div className="pt-3 flex justify-center bg-white shrink-0">
          <div className="w-24 h-4 bg-neutral-900 rounded-full" />
        </div>
        {/* Header */}
        <div className="p-5 flex items-center justify-between border-b border-neutral-100">
          <div className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-purple-600" />
            <span className="font-semibold text-sm">Design Prototype</span>
          </div>
          <Bell className="w-4 h-4 text-neutral-400" />
        </div>
        {/* Body */}
        <div className="p-5 flex-1 flex flex-col justify-center items-center text-center">
          <div className="w-20 h-20 rounded-2xl bg-purple-100 flex items-center justify-center text-purple-600 mb-4 shadow-sm">
            <Smartphone className="w-10 h-10" />
          </div>
          <h2 className="text-xl font-bold text-neutral-900">交互原型体验</h2>
          <p className="text-xs text-neutral-500 mt-2 px-4 leading-relaxed">
            支持实时 React 状态渲染、Tailwind 响应式布局与 Lucide 矢量图标集成。
          </p>
          <button
            onClick={() => {
              setLiked(!liked);
              setLikes(l => liked ? l - 1 : l + 1);
            }}
            className="mt-6 flex items-center gap-2 px-5 py-2.5 rounded-full bg-neutral-900 text-white text-xs font-medium hover:bg-neutral-800 transition-transform active:scale-95"
          >
            <Heart className={\`w-4 h-4 \${liked ? 'fill-red-500 text-red-500' : ''}\`} />
            <span>点赞 ({likes})</span>
          </button>
        </div>
      </div>
    </div>
  );
}`,
        isStreaming: false
      })
      handleOpenArtifact(id)
    }
  }

  const getTypeMeta = (type: string) => {
    switch (type) {
      case 'application/vnd.ant.react':
        return {
          icon: <Atom className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400" />,
          bg: 'bg-cyan-50 dark:bg-cyan-950/40 text-cyan-700',
          badgeText: 'React'
        }
      case 'text/html':
        return {
          icon: <Globe className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />,
          bg: 'bg-amber-50 dark:bg-amber-950/40 text-amber-700',
          badgeText: 'HTML'
        }
      case 'image/svg+xml':
        return {
          icon: <Palette className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" />,
          bg: 'bg-purple-50 dark:bg-purple-950/40 text-purple-700',
          badgeText: 'SVG'
        }
      case 'text/markdown':
        return {
          icon: <FileText className="w-3.5 h-3.5 text-[#2b7de9]" />,
          bg: 'bg-[#eef4fe] text-[#2b7de9]',
          badgeText: '文档'
        }
      default:
        return {
          icon: <Code className="w-3.5 h-3.5 text-stone-600 dark:text-stone-300" />,
          bg: 'bg-stone-100 dark:bg-stone-800 text-stone-700',
          badgeText: '代码'
        }
    }
  }

  const formatRelativeTime = (timestamp?: number) => {
    if (!timestamp) return t.justNow
    const diffHours = Math.floor((Date.now() - timestamp) / (1000 * 3600))
    if (diffHours < 1) return t.justNow
    if (diffHours < 24) return t.editedHoursAgo(diffHours)
    const diffDays = Math.floor(diffHours / 24)
    return t.editedDaysAgo(diffDays)
  }

  // 市场卡片行（对齐 ZCode 两列行卡：图标 + 名称/描述 + 安装/开关）
  const renderPackRow = (entry: MarketplaceEntry, marketId: string) => {
    const packRef = `${entry.name}@${marketId}`
    const inst = installedByKey[packRef]
    const busy = !!market.busy[packRef]
    const hasUpdate = market.updates[packRef] === 'update-available'
    return (
      <div key={packRef} className="flex items-center gap-3 py-3" data-pack-ref={packRef}>
        <div className="w-9 h-9 rounded-lg bg-gradient-to-b from-[#e8f1fc] to-[#f4f8fe] dark:from-[#1b2533] dark:to-[#161c24] border border-[#e2dad0]/60 dark:border-[#2d2922] flex items-center justify-center shrink-0">
          <Package className="w-4 h-4 text-[#2b7de9] dark:text-[#5b9cf0]" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[13px] font-medium text-[#1c1c1c] dark:text-[#f4f2ee] truncate">
              {entry.name}
            </span>
            {entry.version && (
              <span className="text-[10px] text-[#8c8a84] dark:text-[#88857f] shrink-0">v{entry.version}</span>
            )}
          </div>
          <div className="text-[11.5px] text-[#6f6e6c] dark:text-[#9e9b94] truncate">
            {entry.description}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {!inst ? (
            <button
              type="button"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation()
                void handleInstall(packRef)
              }}
              className="px-3 py-1 rounded-full bg-[#141413] hover:bg-[#2b2a26] disabled:opacity-60 text-white text-xs font-medium cursor-pointer transition-colors"
            >
              {busy ? t.marketInstalling : t.marketInstall}
            </button>
          ) : hasUpdate ? (
            <button
              type="button"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation()
                void handleInstall(packRef)
              }}
              className="px-3 py-1 rounded-full border border-[#d97757] text-[#d97757] hover:bg-[#d97757]/10 disabled:opacity-60 text-xs font-medium cursor-pointer transition-colors"
            >
              {busy ? t.marketInstalling : t.marketUpdate}
            </button>
          ) : null}
          {inst && (
            <button
              type="button"
              role="switch"
              aria-checked={inst.enabled}
              aria-label={`${inst.enabled ? t.marketDisable : t.marketEnable}: ${packRef}`}
              title={inst.enabled ? t.marketDisable : t.marketEnable}
              onClick={(e) => {
                e.stopPropagation()
                void market.setEnabled(inst.id, !inst.enabled)
              }}
              className={`w-8 h-[18px] rounded-full p-0.5 transition-colors cursor-pointer ${
                inst.enabled ? 'bg-[#141413] dark:bg-[#d97757]' : 'bg-neutral-300 dark:bg-neutral-700'
              }`}
            >
              <span
                className={`block w-3.5 h-3.5 rounded-full bg-white shadow-xs transition-transform ${
                  inst.enabled ? 'translate-x-3.5' : ''
                }`}
              />
            </button>
          )}
          {inst && !inst.builtin && (
            <button
              type="button"
              title={t.marketUninstall}
              onClick={(e) => {
                e.stopPropagation()
                void market.uninstall(inst.id)
              }}
              className="p-1 rounded-lg text-neutral-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
    )
  }

  const renderGroups = (marketId: string, manifest: MarketplaceManifest) => {
    const groups = groupEntries(manifest)
    if (!groups.length) {
      return (
        <div className="py-8 text-center text-sm text-[#7a7874] dark:text-[#9e9b94]">
          {t.marketEmptySearch}
        </div>
      )
    }
    return (
      <div>
        {groups.map((g) => {
          const key = `${marketId}:${g.key}`
          const isCollapsed = !!collapsedGroups[key]
          return (
            <div key={key} className="py-3" data-market-group={g.key}>
              <button
                type="button"
                onClick={() => setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }))}
                className="flex items-center gap-1 text-[14px] font-semibold text-[#1c1c1c] dark:text-[#f4f2ee] mb-1 cursor-pointer"
              >
                <ChevronDown
                  className={`w-3.5 h-3.5 text-neutral-400 transition-transform ${isCollapsed ? '-rotate-90' : ''}`}
                />
                <span>{g.label}</span>
                <span className="text-xs font-normal text-neutral-400 ml-0.5">{g.entries.length}</span>
              </button>
              {!isCollapsed && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-x-10">
                  {g.entries.map((e) => renderPackRow(e, marketId))}
                </div>
              )}
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div
      className="flex-1 flex flex-col h-full overflow-y-auto bg-white dark:bg-[#11100d] select-none text-[#141413] dark:text-[#f4f2ee]"
      onClick={() => setActiveMenuId(null)}
    >
      {/* 顶部标题与筛选控制区 (对齐 Claude 官方 Artifacts 顶栏) */}
      <div className="w-full max-w-5xl mx-auto px-8 pt-10 pb-6 shrink-0">
        <h1 className="font-serif text-[32px] font-normal leading-tight text-[#0b0b0b] dark:text-[#f5f3ee] tracking-tight mb-4">
          Artifacts
        </h1>

        {/* 控制条：左侧全部/我的/市场胶囊，右侧检索/视图/排序 */}
        <div className="flex items-center justify-between gap-4">
          {/* 左侧 3 态 Segmented Tabs */}
          <div className="inline-flex items-center p-1 bg-[#ede8df] dark:bg-[#201d18] rounded-xl text-[13px] font-medium text-[#6f6e6c] dark:text-[#9e9b94]">
            <button
              type="button"
              onClick={() => setActiveTab('all')}
              className={`px-3 py-1 rounded-lg transition-all cursor-pointer ${
                activeTab === 'all'
                  ? 'bg-white dark:bg-[#2d2922] text-[#0b0b0b] dark:text-white shadow-xs font-semibold'
                  : 'hover:text-[#0b0b0b] dark:hover:text-white'
              }`}
            >
              {t.tabAll}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('mine')}
              className={`px-3 py-1 rounded-lg transition-all cursor-pointer ${
                activeTab === 'mine'
                  ? 'bg-white dark:bg-[#2d2922] text-[#0b0b0b] dark:text-white shadow-xs font-semibold'
                  : 'hover:text-[#0b0b0b] dark:hover:text-white'
              }`}
            >
              {t.tabMine}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('market')}
              className={`px-3 py-1 rounded-lg transition-all cursor-pointer ${
                activeTab === 'market'
                  ? 'bg-white dark:bg-[#2d2922] text-[#0b0b0b] dark:text-white shadow-xs font-semibold'
                  : 'hover:text-[#0b0b0b] dark:hover:text-white'
              }`}
            >
              {t.tabMarket}
            </button>
          </div>

          {/* 右侧工具栏：搜索、视图切换、筛选 */}
          <div className="flex items-center gap-1 text-[#6f6e6c] dark:text-[#9e9b94]">
            {isSearchOpen ? (
              <div className="relative flex items-center animate-in fade-in duration-150">
                <Search className="w-3.5 h-3.5 absolute left-2.5 text-neutral-400 pointer-events-none" />
                <input
                  type="text"
                  placeholder={activeTab === 'market' ? t.marketSearchPlaceholder : t.searchArtifactsPlaceholder}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  autoFocus
                  onBlur={() => {
                    if (!searchQuery) setIsSearchOpen(false)
                  }}
                  className="w-44 pl-8 pr-2.5 py-1 text-xs bg-white dark:bg-[#1a1815] border border-[#e2dad0] dark:border-[#2d2922] rounded-lg focus:outline-none focus:border-[#d97757] text-[#0b0b0b] dark:text-white shadow-xs"
                />
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setIsSearchOpen(true)}
                className="p-1.5 rounded-lg hover:bg-[#ede8df] dark:hover:bg-[#24201a] hover:text-[#0b0b0b] dark:hover:text-white transition-colors cursor-pointer"
                title={t.search}
              >
                <Search className="w-4 h-4" />
              </button>
            )}

            {activeTab !== 'market' && (
              <>
                <button
                  type="button"
                  onClick={openGallery}
                  className="p-1.5 rounded-lg hover:bg-[#ede8df] dark:hover:bg-[#24201a] hover:text-[#0b0b0b] dark:hover:text-white transition-colors cursor-pointer"
                  title={t.artifactOpenList}
                >
                  <List className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  className="p-1.5 rounded-lg hover:bg-[#ede8df] dark:hover:bg-[#24201a] hover:text-[#0b0b0b] dark:hover:text-white transition-colors cursor-pointer"
                  title={t.filter}
                >
                  <SlidersHorizontal className="w-4 h-4" />
                </button>
              </>
            )}
          </div>
        </div>

        {activeTab === 'market' ? (
          /* ===== 市场视图（对标 ZCode 插件市场：源胶囊 + 添加 + 分组行卡） ===== */
          <div className="mt-5">
            <div className="flex items-center justify-between gap-4">
              <div className="inline-flex items-center p-1 bg-[#ede8df] dark:bg-[#201d18] rounded-xl text-[13px] font-medium text-[#6f6e6c] dark:text-[#9e9b94]">
                <button
                  type="button"
                  onClick={() => setMarketSource('public')}
                  className={`px-3 py-1 rounded-lg transition-all cursor-pointer ${
                    marketSource === 'public'
                      ? 'bg-white dark:bg-[#2d2922] text-[#0b0b0b] dark:text-white shadow-xs font-semibold'
                      : 'hover:text-[#0b0b0b] dark:hover:text-white'
                  }`}
                >
                  {t.marketSourcePublic}
                </button>
                <button
                  type="button"
                  onClick={() => setMarketSource('personal')}
                  className={`px-3 py-1 rounded-lg transition-all cursor-pointer ${
                    marketSource === 'personal'
                      ? 'bg-white dark:bg-[#2d2922] text-[#0b0b0b] dark:text-white shadow-xs font-semibold'
                      : 'hover:text-[#0b0b0b] dark:hover:text-white'
                  }`}
                >
                  {t.marketSourcePersonal}
                </button>
              </div>
              <button
                type="button"
                onClick={() => void handleAddMarket()}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#141413] hover:bg-[#2b2a26] text-white text-xs font-medium cursor-pointer transition-colors"
                title={t.marketPickFolderHint}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t.marketAdd}</span>
              </button>
            </div>

            {marketNotice && (
              <div className="mt-2 text-xs text-red-600 dark:text-red-400">{marketNotice}</div>
            )}

            {marketSource === 'public' ? (
              publicMarket ? (
                <div className="mt-2">
                  {renderGroups(
                    publicMarket.id,
                    (market.catalogs[publicMarket.id]?.manifest ?? {
                      name: publicMarket.id,
                      plugins: []
                    }) as MarketplaceManifest
                  )}
                </div>
              ) : (
                <div className="py-10 text-center text-sm text-[#7a7874] dark:text-[#9e9b94]">
                  {t.noArtifactsFound}
                </div>
              )
            ) : personalMarkets.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-14 text-center text-[#7a7874] dark:text-[#9e9b94]">
                <Package className="w-10 h-10 text-neutral-300 dark:text-neutral-700 stroke-1 mb-3" />
                <p className="text-sm max-w-md leading-relaxed">{t.marketEmptyPersonal}</p>
              </div>
            ) : (
              personalMarkets.map((m) => (
                <div key={m.id} className="mt-5">
                  <div className="flex items-center gap-2 pt-2">
                    <span className="text-[15px] font-semibold text-[#1c1c1c] dark:text-[#f4f2ee]">
                      {m.name}
                    </span>
                    <button
                      type="button"
                      title={t.marketRefresh}
                      onClick={(e) => {
                        e.stopPropagation()
                        void market.refreshMarketplace(m.id)
                      }}
                      className="p-1 rounded-lg text-neutral-400 hover:text-[#0b0b0b] dark:hover:text-white hover:bg-[#ede8df] dark:hover:bg-[#24201a] transition-colors cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${market.busy[`refresh:${m.id}`] ? 'animate-spin' : ''}`} />
                    </button>
                    <button
                      type="button"
                      title={t.marketRemove}
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleRemoveMarket(m.id)
                      }}
                      className="p-1 rounded-lg text-neutral-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {market.catalogs[m.id] ? (
                    renderGroups(m.id, market.catalogs[m.id].manifest)
                  ) : (
                    <div className="py-6 text-sm text-[#7a7874] dark:text-[#9e9b94]">{t.noArtifactsFound}</div>
                  )}
                </div>
              ))
            )}
          </div>
        ) : (
          <>
            {/* Section 1: 创建新内容 (3 张模版胶囊卡片，1:1 复刻 Claude) */}
            <div className="mt-7">
              <div className="text-[13px] font-medium text-[#7a7874] dark:text-[#9e9b94] mb-3">
                {t.createNew}
              </div>
              <div className="flex items-center gap-4">
                {/* 1. 文档卡片 */}
                <div
                  onClick={() => handleCreateTemplate('doc')}
                  className="group flex flex-col items-start cursor-pointer"
                >
                  <div className="w-[136px] h-[88px] rounded-2xl border border-[#e5decb]/60 dark:border-[#2d2922] bg-gradient-to-b from-[#e8f1fc] to-[#f4f8fe] dark:from-[#1b2533] dark:to-[#161c24] flex items-center justify-center shadow-2xs group-hover:shadow-md group-hover:scale-[1.02] transition-all duration-200">
                    {/* 纸张白底微插图 */}
                    <div className="w-[46px] h-[56px] bg-white dark:bg-[#222c3a] rounded-sm shadow-xs border border-blue-100/70 dark:border-blue-900/40 p-1.5 flex flex-col gap-1">
                      <div className="w-5 h-1 bg-[#2b7de9] rounded-xs" />
                      <div className="text-[12px] font-serif text-[#2b7de9] leading-none font-bold mt-0.5">A</div>
                      <div className="w-8 h-0.5 bg-blue-100 dark:bg-blue-800 rounded-xs" />
                      <div className="w-6 h-0.5 bg-blue-100 dark:bg-blue-800 rounded-xs" />
                      <div className="w-7 h-0.5 bg-blue-100 dark:bg-blue-800 rounded-xs" />
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 mt-2">
                    <span className="text-[13px] font-medium text-[#1c1c1c] dark:text-[#f4f2ee]">{t.templateDoc}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[#e8f0fe] dark:bg-blue-950/60 text-[#1967d2] dark:text-blue-400 font-medium leading-none">
                      {t.newBadge}
                    </span>
                  </div>
                </div>

                {/* 2. 幻灯片卡片 */}
                <div
                  onClick={() => handleCreateTemplate('slide')}
                  className="group flex flex-col items-start cursor-pointer"
                >
                  <div className="w-[136px] h-[88px] rounded-2xl border border-[#e5decb]/60 dark:border-[#2d2922] bg-gradient-to-b from-[#faede1] to-[#fcf7f2] dark:from-[#2e2319] dark:to-[#1c1813] flex items-center justify-center shadow-2xs group-hover:shadow-md group-hover:scale-[1.02] transition-all duration-200">
                    {/* 幻灯片横版插图 */}
                    <div className="w-[64px] h-[42px] bg-white dark:bg-[#2b221a] rounded-sm shadow-xs border border-amber-100/70 dark:border-amber-900/40 p-1.5 flex flex-col justify-between">
                      <div className="w-9 h-1.5 bg-[#d97757] rounded-xs" />
                      <div className="flex items-center gap-1.5">
                        <div className="flex-1 space-y-1">
                          <div className="w-6 h-0.5 bg-amber-100 dark:bg-amber-800 rounded-xs" />
                          <div className="w-4 h-0.5 bg-amber-100 dark:bg-amber-800 rounded-xs" />
                        </div>
                        <div className="w-4 h-4 rounded-xs bg-[#f2dfce] dark:bg-amber-900/50" />
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 mt-2">
                    <span className="text-[13px] font-medium text-[#1c1c1c] dark:text-[#f4f2ee]">{t.templateSlide}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[#e8f0fe] dark:bg-blue-950/60 text-[#1967d2] dark:text-blue-400 font-medium leading-none">
                      {t.newBadge}
                    </span>
                  </div>
                </div>

                {/* 3. 设计卡片 */}
                <div
                  onClick={() => handleCreateTemplate('design')}
                  className="group flex flex-col items-start cursor-pointer"
                >
                  <div className="w-[136px] h-[88px] rounded-2xl border border-[#e5decb]/60 dark:border-[#2d2922] bg-gradient-to-b from-[#f0ebf8] to-[#f8f6fc] dark:from-[#251d30] dark:to-[#17141f] flex items-center justify-center shadow-2xs group-hover:shadow-md group-hover:scale-[1.02] transition-all duration-200">
                    {/* 手机界面原型插图 */}
                    <div className="w-[36px] h-[54px] bg-white dark:bg-[#251f30] rounded-md shadow-xs border border-purple-100/70 dark:border-purple-900/40 p-1 flex flex-col gap-1 items-center">
                      <div className="w-4 h-0.5 bg-purple-200 dark:bg-purple-800 rounded-full" />
                      <div className="flex items-center gap-1 w-full mt-1">
                        <div className="w-1.5 h-1.5 rounded-full bg-purple-400" />
                        <div className="w-4 h-0.5 bg-purple-100 dark:bg-purple-800 rounded-xs" />
                      </div>
                      <div className="flex items-center gap-1 w-full">
                        <div className="w-1.5 h-1.5 rounded-full bg-purple-400" />
                        <div className="w-3 h-0.5 bg-purple-100 dark:bg-purple-800 rounded-xs" />
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 mt-2">
                    <span className="text-[13px] font-medium text-[#1c1c1c] dark:text-[#f4f2ee]">{t.templateDesign}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[#e8f0fe] dark:bg-blue-950/60 text-[#1967d2] dark:text-blue-400 font-medium leading-none">
                      {t.newBadge}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Section 2: 产物列表 / 瀑布流网格（全部 tab 追加已安装启用包虚拟卡） */}
            <div className="mt-9">
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-5">
                {activeTab === 'all' &&
                  enabledPacks.map((p) => (
                    <div
                      key={p.id}
                      onClick={() => void handleOpenPack(p)}
                      data-pack-card={p.id}
                      className="group relative rounded-2xl border border-[#e2dad0] dark:border-[#2d2922] bg-white dark:bg-[#1a1815] shadow-2xs hover:shadow-md transition-all duration-200 cursor-pointer overflow-hidden flex flex-col text-left"
                    >
                      <div className="h-[156px] bg-gradient-to-b from-[#e8f1fc] to-[#f4f8fe] dark:from-[#1b2533] dark:to-[#161c24] flex items-center justify-center border-b border-[#f0ece5] dark:border-[#24201a]">
                        <Package className="w-10 h-10 text-[#2b7de9]/70 dark:text-[#5b9cf0]/70" strokeWidth={1.25} />
                      </div>
                      <div className="relative -mt-3.5 ml-4 flex">
                        <div className="w-7 h-7 rounded-lg bg-[#eef4fe] text-[#2b7de9] shadow-xs border-2 border-white dark:border-[#1a1815] flex items-center justify-center shrink-0">
                          <Package className="w-3.5 h-3.5" />
                        </div>
                      </div>
                      <div className="p-3.5 pt-2 flex flex-col justify-between flex-1">
                        <div className="font-semibold text-[13.5px] text-[#141413] dark:text-[#f5f3ee] truncate" title={p.name}>
                          {p.name}
                        </div>
                        <div className="flex items-center justify-between text-xs text-[#8c8a84] dark:text-[#88857f] mt-2">
                          <span className="text-[11.5px] truncate">
                            {t.marketPackSuffix} · v{p.version}
                          </span>
                          <Lock className="w-3 h-3 text-[#8c8a84] shrink-0" />
                        </div>
                      </div>
                    </div>
                  ))}
                {allArtifacts.map((artifact) => {
                  const meta = getTypeMeta(artifact.type)
                  const isFav = !!favorites[artifact.identifier]
                  const content = artifact.versions[artifact.activeVersionIndex] || ''

                  return (
                    <div
                      key={artifact.identifier}
                      onClick={() => handleOpenArtifact(artifact.identifier)}
                      className="group relative rounded-2xl border border-[#e2dad0] dark:border-[#2d2922] bg-white dark:bg-[#1a1815] shadow-2xs hover:shadow-md transition-all duration-200 cursor-pointer overflow-hidden flex flex-col text-left"
                    >
                      {/* 上半部：高保真微缩内容预览区 (1:1 复刻 Claude 文档卡片预览，纯白纸面与精密段落) */}
                      <div className="h-[156px] bg-white dark:bg-[#151412] p-4 relative border-b border-[#f0ece5] dark:border-[#24201a] overflow-hidden select-none">
                        {/* 微缩文档排版 */}
                        <div className="w-full h-full flex flex-col justify-start pointer-events-none">
                          <div className="font-serif text-[12px] font-bold text-[#0b0b0b] dark:text-[#f5f3ee] line-clamp-1 tracking-tight">
                            {artifact.title}
                          </div>
                          <div className="text-[8px] text-[#6f6e6c] dark:text-[#8e8c86] leading-tight line-clamp-2 mt-1">
                            本节：实现一个交互式实时生成预览与协作共享的原型系统，类似主流大模型平台的 Artifacts 协议。
                          </div>
                          <div className="text-[8.5px] font-semibold text-[#1c1c1c] dark:text-[#e5e2db] mt-2 leading-none">
                            1. 目标与范围
                          </div>
                          <div className="text-[7.5px] font-medium text-[#4a4947] dark:text-[#9e9b94] mt-1 leading-none">
                            核心目标
                          </div>
                          {/* 微缩列表点排版 */}
                          <div className="mt-1 space-y-0.5">
                            <div className="flex items-start gap-1 text-[7.5px] text-[#4a4947] dark:text-[#9e9b94] leading-tight">
                              <span className="text-[8px] leading-none shrink-0">•</span>
                              <span className="line-clamp-1">用户在聊天中提出需求，模型输出一段非阻塞 HTML（后续扩展 React / SVG / Markdown）</span>
                            </div>
                            <div className="flex items-start gap-1 text-[7.5px] text-[#4a4947] dark:text-[#9e9b94] leading-tight">
                              <span className="text-[8px] leading-none shrink-0">•</span>
                              <span className="line-clamp-1">支持独立画板渲染、多版本回溯与代码查看</span>
                            </div>
                          </div>
                        </div>

                        {/* 右上角操作悬浮菜单 */}
                        <div className="absolute top-2.5 right-2.5 z-10">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setActiveMenuId(activeMenuId === artifact.identifier ? null : artifact.identifier)
                            }}
                            className="p-1 rounded-lg text-neutral-400 hover:text-neutral-700 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
                            title="更多操作"
                          >
                            <MoreVertical className="w-3.5 h-3.5" />
                          </button>

                          {/* 下拉菜单 */}
                          {activeMenuId === artifact.identifier && (
                            <div
                              className="absolute right-0 mt-1 w-36 bg-white dark:bg-[#201d19] border border-[#e2dad0] dark:border-[#2d2922] rounded-xl shadow-lg py-1 text-xs text-[#2c2b29] dark:text-[#f4f2ee] z-30 animate-in fade-in zoom-in-95 duration-100"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  handleOpenArtifact(artifact.identifier)
                                  setActiveMenuId(null)
                                }}
                                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-[#ede8df] dark:hover:bg-[#2d2922] cursor-pointer"
                              >
                                <ExternalLink className="w-3.5 h-3.5 text-neutral-500" />
                                <span>{t.openInCanvas}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  navigator.clipboard.writeText(content)
                                  setActiveMenuId(null)
                                }}
                                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-[#ede8df] dark:hover:bg-[#2d2922] cursor-pointer"
                              >
                                <Copy className="w-3.5 h-3.5 text-neutral-500" />
                                <span>{t.copyContent}</span>
                              </button>
                              <div className="my-1 border-t border-[#f0ece5] dark:border-[#2d2922]" />
                              <button
                                type="button"
                                onClick={() => {
                                  deleteArtifact(artifact.identifier)
                                  setActiveMenuId(null)
                                }}
                                className="w-full px-3 py-1.5 flex items-center gap-2 hover:bg-red-50 dark:hover:bg-red-950/40 text-red-600 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>{t.deleteArtifact}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* 悬浮语义分类徽章 (贴合在预览卡下方，1:1 复刻 Claude) */}
                      <div className="relative -mt-3.5 ml-4 flex">
                        <div className={`w-7 h-7 rounded-lg ${meta.bg} shadow-xs border-2 border-white dark:border-[#1a1815] flex items-center justify-center shrink-0`}>
                          {meta.icon}
                        </div>
                      </div>

                      {/* 下半部：卡片标题与元数据 */}
                      <div className="p-3.5 pt-2 flex flex-col justify-between flex-1">
                        <div className="font-semibold text-[13.5px] text-[#141413] dark:text-[#f5f3ee] truncate" title={artifact.title}>
                          {artifact.title}
                        </div>

                        <div className="flex items-center justify-between text-xs text-[#8c8a84] dark:text-[#88857f] mt-2">
                          <div className="flex items-center gap-1.5">
                            <Lock className="w-3 h-3 text-[#8c8a84] shrink-0" />
                            <span>·</span>
                            <span className="text-[11.5px]">{formatRelativeTime(artifact.updatedAt)}</span>
                          </div>

                          <button
                            type="button"
                            onClick={(e) => toggleFavorite(e, artifact.identifier)}
                            className={`p-1 rounded transition-colors cursor-pointer ${
                              isFav ? 'text-amber-500' : 'text-[#a8a6a0] hover:text-[#565553]'
                            }`}
                            title={isFav ? t.unfavorite : t.favorite}
                          >
                            <Star className={`w-3.5 h-3.5 ${isFav ? 'fill-amber-400 text-amber-500' : ''}`} />
                          </button>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* 若检索无结果提示 */}
              {allArtifacts.length === 0 && (
                <div className="flex flex-col items-center justify-center py-16 text-center text-[#7a7874]">
                  <FileText className="w-10 h-10 text-neutral-300 dark:text-neutral-700 stroke-1 mb-3" />
                  <div className="text-sm font-medium">{t.noArtifactsFound}</div>
                  <p className="text-xs text-neutral-400 mt-1">{t.noArtifactsHint}</p>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
