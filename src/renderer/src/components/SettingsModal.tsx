import React, { useState, useEffect, useCallback, useRef } from 'react'
import {
  ArrowLeft,
  Check,
  SlidersHorizontal,
  Palette,
  Box,
  Globe,
  Monitor,
  Brain,
  Bot,
  Puzzle,
  Server,
  Sparkles,
  Terminal,
  Anchor,
  Database,
  BarChart3,
  BookOpen,
  User,
  Settings
} from 'lucide-react'
import type { ProviderConfig } from '@shared/types'
import { normalizeDesktopConfig } from '@shared/modelSettings'
import { ModelProviderSection } from './ModelProviderSection'
import {
  FONT_CHOICES,
  getStoredFontChoiceId,
  applyFontChoice,
  DEFAULT_FONT_CHOICE_ID
} from '../utils/fontPreference'
import { MemorySettings } from './MemorySettings'
import { RemoteSettings } from './RemoteSettings'
import { McpSettingsPanel } from './McpSettingsPanel'
import { useDesktopText } from '../i18n/desktop'
import { useI18n, SUPPORTED_LANGUAGES } from '../i18n'
import { useArtifactStore } from '../stores/artifactStore'
import {
  DEFAULT_BROWSER_HOME,
  getBrowserHomepage,
  getBrowserModel,
  setBrowserHomepage,
  setBrowserModel,
} from '../stores/browserSettings'

interface SettingsModalProps {
  isOpen: boolean

  onClose: () => void
  onConfigUpdated?: (config: ProviderConfig) => void
  initialTab?: string
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  onConfigUpdated,
  initialTab = 'model'
}) => {
  const { lang, setLang, t } = useI18n()
  const ui = useDesktopText()
  const [activeTab, setActiveTab] = useState<string>(initialTab)
  const [config,setConfig] = useState<ProviderConfig>({ providers:[], temperature:0.2 })
  const [status,setStatus] = useState('')
  const [loaded,setLoaded]=useState(false)
  const revision = useRef(0)
  const [fontChoiceId, setFontChoiceId] = useState<string>(getStoredFontChoiceId())

  const reloadConfig = useCallback(async () => {
    const version = ++revision.current
    try {
      const saved = await window.electronAPI?.getProviderConfig?.()
      if (version !== revision.current) return
      if (saved) setConfig(normalizeDesktopConfig(saved))
      setStatus('')
    } catch { setStatus('读取配置失败') } finally { setLoaded(true) }
  }, [])
  useEffect(() => {
    if (isOpen) {
      void reloadConfig()
      setActiveTab(initialTab)
    }
  }, [isOpen, initialTab, reloadConfig])

  const persistConfig = async (next: ProviderConfig) => {
    const version = ++revision.current
    const updated = normalizeDesktopConfig(next)
    setConfig(updated)
    setStatus('正在保存…')
    try {
      if (!await window.electronAPI?.saveProviderConfig?.(updated)) throw Error()
      if (version === revision.current) {
        setStatus('')
        onConfigUpdated?.(updated)
      }
    } catch {
      if (version === revision.current) setStatus('保存失败，请重试')
    }
  }
  if (!isOpen) return null

  return (
    // non-draggable：全屏覆盖层，必须把自己从窗口顶部 36px 拖动区里挖出来，
    // 否则左上「返回工作区」按钮落在拖动带上，点击被当窗口拖动吞掉（同 ScheduledTasksView 返回键处理）
    <div data-testid="desktop-settings-panel" className="ns-settings non-draggable fixed inset-0 z-50 bg-white dark:bg-[var(--bg-base)] text-[var(--text-main)] flex font-sans select-none overflow-hidden animate-in fade-in duration-150">
      {/* 1. Left Navigation Sidebar (Light Theme 1:1 Antigravity) */}
      <div className="w-56 bg-white dark:bg-[var(--bg-sidebar)] border-r border-[#e8e2d4] dark:border-[var(--border-subtle)] flex flex-col justify-between shrink-0">
        <div className="flex flex-col">
          {/* Back to Workspace button */}
          <div className="p-3 border-b border-neutral-200/80 dark:border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={onClose}
              className="w-full flex items-center gap-2 px-3 py-2 rounded-lg bg-white dark:bg-[var(--bg-surface)] hover:bg-[var(--nn-hover-row)] border border-[var(--nn-hairline)] text-[var(--nn-ink)] text-xs font-medium shadow-2xs transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4 text-neutral-500" />
              <span>{t.backToWorkspace}</span>
            </button>
          </div>

          {/* Nav Categories */}
          <div className="px-3 py-3 space-y-4 overflow-y-auto max-h-[calc(100vh-120px)]">
            {/* 基础设置 */}
            <div>
              <div className="px-2.5 py-1 text-[11px] font-[500] uppercase tracking-[0.04em] text-[#888] dark:text-neutral-400">
                {t.settingsBasicSection}
              </div>
              <div className="space-y-0.5 mt-1">
                <button
                  type="button"
                  onClick={() => setActiveTab('general')}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                    activeTab === 'general'
                      ? 'bg-neutral-200/70 dark:bg-neutral-800 text-neutral-900 dark:text-white font-medium'
                      : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-neutral-800/50'
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5 text-neutral-500" />
                  <span>{t.settingsNavGeneral}</span>
                </button>
                <button
                  type="button"
                  data-testid="settings-appearance"
                  onClick={() => setActiveTab('appearance')}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                    activeTab === 'appearance'
                      ? 'bg-neutral-200/70 dark:bg-neutral-800 text-neutral-900 dark:text-white font-medium'
                      : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-neutral-800/50'
                  }`}
                >
                  <Palette className="w-3.5 h-3.5 text-neutral-500" />
                  <span>{t.settingsNavAppearance}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('model')}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                    activeTab === 'model'
                      ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 font-semibold'
                      : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-white hover:bg-neutral-100 dark:hover:bg-neutral-800/50'
                  }`}
                >
                  <Box className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                  <span>{t.settingsNavModel}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('browser')}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                    activeTab === 'browser'
                      ? 'bg-neutral-200/70 text-neutral-900 font-medium'
                      : 'text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100'
                  }`}
                >
                  <Globe className="w-3.5 h-3.5 text-neutral-500" />
                  <span>{t.settingsNavBrowser}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('computer')}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                    activeTab === 'computer'
                      ? 'bg-neutral-200/70 text-neutral-900 font-medium'
                      : 'text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100'
                  }`}
                >
                  <Monitor className="w-3.5 h-3.5 text-neutral-500" />
                  <span>{t.settingsNavComputer}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('artifacts')}
                  data-testid="settings-nav-artifacts"
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                    activeTab === 'artifacts'
                      ? 'bg-neutral-200/70 text-neutral-900 font-medium'
                      : 'text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 text-neutral-500" />
                  <span>{t.settingsNavArtifacts}</span>
                </button>
              </div>
            </div>

            {/* Agent 能力 */}
            <div>
              <div className="px-2.5 py-1 text-[11px] font-[500] uppercase tracking-[0.04em] text-[#888]">
                {t.settingsAgentSection}
              </div>
              <div className="space-y-0.5 mt-1">
                {[
                  { id: 'memory', label: t.settingsNavMemory, icon: Brain },
                  { id: 'remote', label: '手机与远程访问', icon: Server },
                  { id: 'subagents', label: t.settingsNavSubagents, icon: Bot },
                  { id: 'plugins', label: t.settingsNavPlugins, icon: Puzzle },
                  { id: 'mcp', label: t.settingsNavMcp, icon: Server },
                  { id: 'skills', label: t.settingsNavSkills, icon: Sparkles },
                  { id: 'commands', label: t.settingsNavCommands, icon: Terminal },
                  { id: 'hooks', label: t.settingsNavHooks, icon: Anchor }
                ].map((item) => {
                  const Icon = item.icon
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setActiveTab(item.id)}
                      className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                        activeTab === item.id
                          ? 'bg-neutral-200/70 text-neutral-900 font-medium'
                          : 'text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5 text-neutral-500" />
                      <span>{item.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* 数据与统计 */}
            <div>
              <div className="px-2.5 py-1 text-[11px] font-[500] uppercase tracking-[0.04em] text-[#888]">
                {t.settingsDataSection}
              </div>
              <div className="space-y-0.5 mt-1">
                <button
                  type="button"
                  onClick={() => setActiveTab('indexes')}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                    activeTab === 'indexes'
                      ? 'bg-neutral-200/70 text-neutral-900 font-medium'
                      : 'text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100'
                  }`}
                >
                  <Database className="w-3.5 h-3.5 text-neutral-500" />
                  <span>{t.settingsNavIndexes}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('stats')}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                    activeTab === 'stats'
                      ? 'bg-neutral-200/70 text-neutral-900 font-medium'
                      : 'text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100'
                  }`}
                >
                  <BarChart3 className="w-3.5 h-3.5 text-neutral-500" />
                  <span>{t.settingsNavStats}</span>
                </button>
              </div>
            </div>

            {/* 引导 */}
            <div>
              <button
                type="button"
                onClick={() => setActiveTab('guide')}
                className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] font-[430] transition-colors ${
                  activeTab === 'guide'
                    ? 'bg-neutral-200/70 text-neutral-900 font-medium'
                    : 'text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100'
                }`}
              >
                <BookOpen className="w-3.5 h-3.5 text-neutral-500" />
                <span>{t.settingsNavGuide}</span>
              </button>
            </div>
          </div>
        </div>

        {/* Bottom user status */}
        <div className="p-3 border-t border-neutral-200/80 flex items-center justify-between text-xs text-neutral-500">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-full bg-neutral-200 flex items-center justify-center text-neutral-700 font-medium">
              <User className="w-3.5 h-3.5" />
            </div>
            <span className="text-neutral-700 text-[11px] font-medium">连接使用</span>
          </div>
          <Settings className="w-3.5 h-3.5 text-neutral-400 hover:text-neutral-700 cursor-pointer" />
        </div>
      </div>

      {/* 2. Main Content Area */}
      <div className="flex-1 flex flex-col bg-white dark:bg-[var(--bg-base)] text-neutral-900 dark:text-[var(--text-main)] overflow-y-auto">
        {activeTab === 'model' ? (
          loaded && <ModelProviderSection config={config} status={status} reload={reloadConfig} save={persistConfig} />
        ) : activeTab === 'remote' ? (
          <RemoteSettings />
        ) : activeTab === 'mcp' ? (
          <McpSettingsPanel />
        ) : activeTab === 'memory' ? (
          <MemorySettings policy={config.memory} onPolicyChange={(memory) => void persistConfig({ ...config, memory })} />
        ) : activeTab === 'appearance' ? (
          <section className="ns-appearance">
            <h1>{t.settingsNavAppearance}</h1>
            <label>
              {ui('App font')}
              <select data-testid="app-font" value={fontChoiceId}
                onChange={event => setFontChoiceId(applyFontChoice(event.target.value).id)}>
                {FONT_CHOICES.map(choice => (
                  <option key={choice.id} value={choice.id}>{ui(choice.label)}</option>
                ))}
              </select>
            </label>
            <p>{ui('One font for menus, messages, and settings. Code keeps its monospace font.')}</p>
            <article>
              <h2>{ui('Native Science · Research notes')}</h2>
              <p>{ui('Start with a question. Compare sources, organize the evidence, and write down what you find.')}</p>
            </article>
            <button type="button" data-testid="restore-unified-font"
              onClick={() => setFontChoiceId(applyFontChoice(DEFAULT_FONT_CHOICE_ID).id)}>
              {ui('Restore default font')}
            </button>
          </section>
        ) : activeTab === 'browser' ? (
          <BrowserControlSettings />
        ) : activeTab === 'artifacts' ? (
          <ArtifactsSettingsPanel />
        ) : activeTab === 'general' ? (
          <div className="p-8 max-w-3xl w-full mx-auto flex flex-col">
            <div className="pb-6 border-b border-neutral-200/80 dark:border-neutral-800">
              <h1 className="text-xl font-bold text-neutral-900 dark:text-white tracking-tight">{t.settingsNavGeneral}</h1>
              <p className="text-xs text-neutral-500 mt-1">{t.settingsLanguageDesc}</p>
            </div>

            {/* 语言选择 (Language Setting) */}
            <div className="mt-6 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-sm font-semibold text-neutral-800 dark:text-neutral-100">{t.settingsLanguage}</span>
                  <p className="text-[11px] text-neutral-400 mt-0.5">{t.settingsLanguageDesc}</p>
                </div>
              </div>

              <div className="bg-white dark:bg-[#1a1815] border border-neutral-200/90 dark:border-neutral-800 rounded-2xl shadow-xs overflow-hidden divide-y divide-neutral-100 dark:divide-neutral-800">
                {SUPPORTED_LANGUAGES.map((item) => {
                  const isSelected = lang === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setLang(item.id)}
                      className={`w-full text-left px-4 py-3 flex items-center justify-between transition-colors cursor-pointer ${
                        isSelected ? 'bg-blue-50/50 dark:bg-blue-950/20' : 'hover:bg-neutral-50 dark:hover:bg-neutral-800/40'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <span
                          className={`w-4 h-4 rounded-full border-2 shrink-0 flex items-center justify-center ${
                            isSelected ? 'border-blue-600' : 'border-neutral-300 dark:border-neutral-700'
                          }`}
                        >
                          {isSelected && <span className="w-2 h-2 rounded-full bg-blue-600" />}
                        </span>
                        <div>
                          <div className={`text-xs ${isSelected ? 'text-blue-700 dark:text-blue-400 font-semibold' : 'text-neutral-800 dark:text-neutral-200 font-medium'}`}>
                            {item.nativeName}
                          </div>
                          <div className="text-[11px] text-neutral-400 mt-0.5">{item.label}</div>
                        </div>
                      </div>
                      {isSelected && (
                        <span className="text-xs font-medium text-blue-600 dark:text-blue-400 flex items-center gap-1">
                          <Check className="w-3.5 h-3.5" />
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        ) : (
          /* Placeholder for other tabs */
          <div className="p-8 max-w-xl mx-auto flex flex-col justify-center items-center text-center my-auto space-y-3">
            <div className="w-12 h-12 rounded-2xl bg-white border border-neutral-200 shadow-2xs flex items-center justify-center text-neutral-500">
              <Settings className="w-6 h-6" />
            </div>
            <h2 className="text-base font-semibold text-neutral-900">配置项设置</h2>
            <p className="text-xs text-neutral-500">
              当前页面功能将在后续模块中扩展。您可以前往“模型设置”配置核心 LLM 接口与模型列表。
            </p>
            <button
              type="button"
              onClick={() => setActiveTab('model')}
              className="mt-2 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-xs"
            >
              前往模型设置
            </button>
          </div>
        )}
      </div>

    </div>
  )
}

/** AI 浏览器控制：首页地址等基础设置（localStorage，pane 监听变更即时生效） */
const BrowserControlSettings: React.FC = () => {
  const [homepage, setHomepage] = useState(getBrowserHomepage())
  const [browserModel, setBrowserModelState] = useState(getBrowserModel())
  const [saved, setSaved] = useState(false)
  const [cache, setCache] = useState<{
    enabled: boolean
    entries: number
    hits: number
    misses: number
    staleHits: number
    hitRate: number
    ttlSearchMs: number
    ttlListMs: number
    ttlStaticMs: number
  } | null>(null)
  const [ttls, setTtls] = useState({ search: 5, list: 10, static: 1440 })

  useEffect(() => {
    let alive = true
    window.electronAPI?.browser
      ?.cacheState?.()
      .then((stats) => {
        if (!alive || !stats) return
        setCache(stats)
        setTtls({
          search: Math.max(0, Math.round(stats.ttlSearchMs / 60000)),
          list: Math.max(0, Math.round(stats.ttlListMs / 60000)),
          static: Math.max(0, Math.round(stats.ttlStaticMs / 60000)),
        })
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])

  const updateCache = async (patch: Record<string, unknown>) => {
    const stats = await window.electronAPI?.browser?.setCacheConfig?.(patch).catch(() => null)
    if (stats) setCache(stats)
  }
  const saveTtls = () =>
    updateCache({
      ttlSearchMs: ttls.search * 60000,
      ttlListMs: ttls.list * 60000,
      ttlStaticMs: ttls.static * 60000,
    })
  const clearCache = async () => {
    const stats = await window.electronAPI?.browser?.clearCache?.().catch(() => null)
    if (stats) setCache(stats)
  }

  const save = () => {
    setBrowserHomepage(homepage)
    setHomepage(getBrowserHomepage())
    const model = setBrowserModel(browserModel)
    setBrowserModelState(model)
    void window.electronAPI?.browser?.setModel?.(model).catch(() => undefined)
    setSaved(true)
    window.setTimeout(() => setSaved(false), 1500)
  }

  return (
    <div className="p-8 max-w-3xl w-full mx-auto flex flex-col">
      <div className="pb-6 border-b border-neutral-200/80 dark:border-neutral-800">
        <h1 className="text-xl font-bold text-neutral-900 dark:text-white tracking-tight">浏览器控制</h1>
        <p className="text-xs text-neutral-500 mt-1">配置 AI 浏览器的首页、任务模型与缓存行为。</p>
      </div>

      <div className="mt-6 space-y-4">
        <div>
          <label className="block text-sm font-semibold text-neutral-800 dark:text-neutral-100">
            AI 浏览器首页
          </label>
          <input
            data-testid="browser-homepage-input"
            value={homepage}
            onChange={(event) => setHomepage(event.target.value)}
            placeholder={DEFAULT_BROWSER_HOME}
            className="mt-2 w-full rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#1a1815] px-3 py-2 text-sm text-neutral-800 dark:text-neutral-100 outline-none focus:border-[#d97757]"
          />
          <p className="text-[11px] text-neutral-400 mt-1.5">
            支持 http(s):// 或 about:blank。打开 AI 浏览器或点击地址栏旁的主页按钮时加载此地址。
          </p>
        </div>

        <div>
          <label className="block text-sm font-semibold text-neutral-800 dark:text-neutral-100">
            浏览器任务模型（视觉）
          </label>
          <input
            data-testid="browser-model-input"
            value={browserModel}
            onChange={(event) => setBrowserModelState(event.target.value)}
            placeholder="留空 = 跟随聊天模型"
            className="mt-2 w-full rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#1a1815] px-3 py-2 text-sm text-neutral-800 dark:text-neutral-100 outline-none focus:border-[#d97757]"
          />
          <p className="text-[11px] text-neutral-400 mt-1.5">
            留空时使用当前聊天模型；填写支持图像输入的模型 ID 后，浏览器任务才能读取截图进行视觉判断。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="browser-homepage-save"
            onClick={save}
            className="px-3 py-1.5 rounded-lg bg-[#1c1917] hover:bg-[#2e2a24] text-white text-xs font-semibold transition-colors"
          >
            保存
          </button>
          <button
            type="button"
            onClick={() => setHomepage(DEFAULT_BROWSER_HOME)}
            className="px-3 py-1.5 rounded-lg border border-neutral-200 dark:border-neutral-800 text-xs font-medium text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800/60 transition-colors"
          >
            恢复默认
          </button>
          {saved ? <span className="text-xs text-emerald-600">已保存</span> : null}
        </div>

        <div className="pt-5 mt-2 border-t border-neutral-200/80 dark:border-neutral-800 space-y-3" data-testid="browser-cache-section">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="text-sm font-semibold text-neutral-800 dark:text-neutral-100">结果缓存</div>
              <p className="text-[11px] text-neutral-400 mt-1">
                只读页面（搜索/榜单/静态页）的快路径结果会缓存；再次查询直接返回，过期后后台刷新。
              </p>
            </div>
            <button
              type="button"
              data-testid="browser-cache-toggle"
              onClick={() => void updateCache({ enabled: !cache?.enabled })}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                cache?.enabled
                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-900/20 dark:border-emerald-800'
                  : 'border border-neutral-200 dark:border-neutral-800 text-neutral-500'
              }`}
            >
              {cache?.enabled ? '已开启' : '已关闭'}
            </button>
          </div>
          <div className="text-xs text-neutral-500 dark:text-neutral-400">
            已缓存 {cache?.entries ?? 0} 条 · 命中率 {cache ? Math.round(cache.hitRate * 100) : 0}%（命中{' '}
            {cache?.hits ?? 0} / 过期 {cache?.staleHits ?? 0} / 未命中 {cache?.misses ?? 0}）
          </div>
          <div className="grid grid-cols-3 gap-3">
            {(
              [
                ['search', '搜索结果', 'ttlSearchMs'],
                ['list', '榜单/列表', 'ttlListMs'],
                ['static', '静态页/Wiki', 'ttlStaticMs'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="text-[11px] text-neutral-500 dark:text-neutral-400">
                {label}（分钟）
                <input
                  type="number"
                  min={0}
                  data-testid={`browser-cache-ttl-${key}`}
                  value={ttls[key]}
                  onChange={(event) =>
                    setTtls((previous) => ({ ...previous, [key]: Math.max(0, Number(event.target.value) || 0) }))
                  }
                  className="mt-1 w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#1a1815] px-2 py-1.5 text-xs text-neutral-800 dark:text-neutral-100 outline-none focus:border-[#d97757]"
                />
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="browser-cache-save"
              onClick={() => void saveTtls()}
              className="px-3 py-1.5 rounded-lg bg-[#1c1917] hover:bg-[#2e2a24] text-white text-xs font-semibold transition-colors"
            >
              保存缓存设置
            </button>
            <button
              type="button"
              data-testid="browser-cache-clear"
              onClick={() => void clearCache()}
              className="px-3 py-1.5 rounded-lg border border-neutral-200 dark:border-neutral-800 text-xs font-medium text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800/60 transition-colors"
            >
              清空缓存
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Artifacts 能力开关（09 方案 #7）：启用总开关 + 生成后自动打开画布；localStorage 直存 */
const ArtifactsSettingsPanel: React.FC = () => {
  const { t } = useI18n()
  const enabled = useArtifactStore((s) => s.enabled)
  const autoOpen = useArtifactStore((s) => s.autoOpen)
  const setArtifactsEnabled = useArtifactStore((s) => s.setArtifactsEnabled)
  const setArtifactAutoOpen = useArtifactStore((s) => s.setArtifactAutoOpen)

  const rows: Array<{
    testid: string
    title: string
    desc: string
    value: boolean
    onChange: (v: boolean) => void
  }> = [
    {
      testid: 'artifacts-enabled-toggle',
      title: t.artifactsEnabled,
      desc: t.artifactsEnabledDesc,
      value: enabled,
      onChange: setArtifactsEnabled
    },
    {
      testid: 'artifacts-auto-open-toggle',
      title: t.artifactAutoOpen,
      desc: t.artifactAutoOpenDesc,
      value: autoOpen,
      onChange: setArtifactAutoOpen
    }
  ]

  return (
    <div className="p-8 max-w-3xl w-full mx-auto flex flex-col">
      <div className="pb-6 border-b border-neutral-200/80 dark:border-neutral-800">
        <h1 className="text-xl font-bold text-neutral-900 dark:text-white tracking-tight">{t.settingsNavArtifacts}</h1>
        <p className="text-xs text-neutral-500 mt-1">{t.artifactsSettingsDesc}</p>
      </div>

      <div className="mt-6 bg-white dark:bg-[#1a1815] border border-neutral-200/90 dark:border-neutral-800 rounded-2xl shadow-xs overflow-hidden divide-y divide-neutral-100 dark:divide-neutral-800">
        {rows.map((row) => (
          <div key={row.testid} className="px-4 py-3.5 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-neutral-800 dark:text-neutral-100">{row.title}</div>
              <p className="text-[11px] text-neutral-400 mt-0.5">{row.desc}</p>
            </div>
            <button
              type="button"
              data-testid={row.testid}
              onClick={() => row.onChange(!row.value)}
              className={`shrink-0 w-9 h-5 rounded-full p-0.5 transition-colors cursor-pointer ${
                row.value ? 'bg-emerald-500' : 'bg-neutral-300 dark:bg-neutral-700'
              }`}
            >
              <div
                className={`w-4 h-4 rounded-full bg-white shadow-xs transition-transform ${
                  row.value ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
