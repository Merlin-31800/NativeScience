import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from 'react'
import { ArrowLeft, ArrowRight, Download, Globe, Home, Loader2, Paperclip, Plus, RotateCw, X } from 'lucide-react'
import type { TabContentProps } from '../tab-registry'
import type { TabTarget } from '../layout-model'
import type { BrowserFrame, BrowserHostState } from '@shared/browserAgent'
import { pointerToFrame } from '@shared/browserCoords'
import { getBrowserHomepage, getBrowserModel, onBrowserSettingsChanged } from '../../stores/browserSettings'
import { useLayoutStore } from '../layout-store'
import { browserSiteLabel, resolveBrowserAddress } from './browserAddress'

const STATUS_LABEL: Record<BrowserHostState['status'], string> = {
  idle: '就绪',
  starting: '正在打开',
  running: 'AI 正在操作',
  waiting_user: '等待你',
  cancelled: '已取消',
  completed: '已完成',
  partial: '部分完成',
  blocked: '已阻止',
  failed: '失败',
}

const SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'Delete',
])

function modifierMask(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

export function BrowserAgentPane({ tabId }: TabContentProps<Extract<TabTarget, { kind: 'browser_agent' }>>) {
  const [frame, setFrame] = useState<BrowserFrame | null>(null)
  const [state, setState] = useState<BrowserHostState>({ status: 'idle' })
  const [urlInput, setUrlInput] = useState('')
  const [lastEvent, setLastEvent] = useState('')
  const [targets, setTargets] = useState<Array<{ id: string; url: string; title: string; active: boolean }>>([])
  const [downloads, setDownloads] = useState<Array<{ name: string; path: string; size: number; mtime: number }>>([])
  const [downloadsOpen, setDownloadsOpen] = useState(false)
  const [uploadStatus, setUploadStatus] = useState<{ text: string; error: boolean } | null>(null)
  const [stateReady, setStateReady] = useState(false)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const homeOpened = useRef(false)
  const api = window.electronAPI?.browser

  useEffect(() => {
    if (!api) return
    const offFrame = api.onFrame(next => setFrame(next))
    const offState = api.onState(next => setState(next))
    const offEvent = api.onEvent(event => setLastEvent(String(event.message ?? event.phase ?? event.type ?? '')))
    void api
      .state()
      .then(next => {
        setState(next)
        setStateReady(true)
      })
      .catch(() => setStateReady(true))
    return () => {
      offFrame()
      offState()
      offEvent()
    }
  }, [api])

  useEffect(() => {
    setUrlInput(state.url ?? '')
  }, [state.url])

  useEffect(() => {
    if (!api) return
    void api.setModel?.(getBrowserModel()).catch(() => undefined)
  }, [api])

  useEffect(() => {
    if (!api?.targets) return
    let alive = true
    const load = () => {
      void api
        .targets?.()
        .then((next) => {
          if (alive) setTargets(next)
        })
        .catch(() => undefined)
    }
    load()
    const timer = window.setInterval(load, 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [api])

  // Tab label and icon follow the site being browsed, like a normal browser tab.
  useEffect(() => {
    if (!tabId) return
    useLayoutStore.getState().setBrowserMeta(tabId, {
      title: browserSiteLabel(state.url, state.title),
      favicon: state.favicon,
    })
  }, [tabId, state.url, state.title, state.favicon])

  // First open of an idle pane loads the user's configured home page. Wait for
  // the host state first: navigating before it arrives would replace a login
  // wall the user needs to finish after a handoff.
  useEffect(() => {
    if (!api || !stateReady) return
    const openHome = () => {
      if (homeOpened.current || state.status !== 'idle') return
      if (state.url && state.url !== 'about:blank') return
      homeOpened.current = true
      void api.navigate(getBrowserHomepage()).catch(() => {
        homeOpened.current = false
        window.setTimeout(() => {
          if (!state.url) void api.navigate(getBrowserHomepage()).catch(() => undefined)
        }, 1500)
      })
    }
    const off = onBrowserSettingsChanged(() => {
      if (!state.url) openHome()
    })
    openHome()
    return off
  }, [api, state.url, state.status, stateReady])

  // Keep the page viewport equal to the actual pane content area so the
  // screencast fills the panel instead of being letterboxed.
  useEffect(() => {
    if (!api) return
    const element = viewportRef.current
    if (!element || typeof ResizeObserver === 'undefined') return
    let timer: number | undefined
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (!rect || rect.width < 10 || rect.height < 10) return
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        void api
          .setViewport({
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            deviceScaleFactor: window.devicePixelRatio || 1,
          })
          .catch(() => undefined)
      }, 120)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      window.clearTimeout(timer)
    }
  }, [api])

  const agentActive = state.status === 'running' || state.status === 'waiting_user' || state.status === 'starting'
  // about:blank renders as a black frame in headless Chrome; show a loader until the task navigates.
  const startingBlank =
    (state.status === 'running' || state.status === 'starting') &&
    (!state.url || state.url === 'about:blank')
  const waitingBlank =
    state.status === 'waiting_user' && (!state.url || state.url === 'about:blank')
  // Manual control stays available after a task ends; only an in-flight run or
  // an approved write plan locks it.
  const interactive = state.status !== 'starting' && state.status !== 'running' && !state.planRunning
  const tone =
    state.status === 'completed'
      ? 'text-emerald-600 dark:text-emerald-400'
      : state.status === 'failed' || state.status === 'blocked'
        ? 'text-rose-600 dark:text-rose-400'
        : state.status === 'partial' || state.status === 'waiting_user'
          ? 'text-amber-600 dark:text-amber-400'
          : state.status === 'running'
            ? 'text-[var(--accent)]'
            : 'text-[var(--nn-ink-subtle)]'

  const pointFrom = (clientX: number, clientY: number) => {
    const img = imgRef.current
    if (!img) return null
    return pointerToFrame(clientX, clientY, img.getBoundingClientRect(), {
      width: img.naturalWidth || 1280,
      height: img.naturalHeight || 800,
    })
  }

  const onClick = (event: MouseEvent<HTMLImageElement>) => {
    if (!api || !interactive) return
    const point = pointFrom(event.clientX, event.clientY)
    if (point) void api.input({ type: 'click', x: point.x, y: point.y }).catch(() => undefined)
  }

  const onWheel = (event: WheelEvent<HTMLImageElement>) => {
    if (!api || !interactive) return
    const point = pointFrom(event.clientX, event.clientY)
    if (point) {
      void api.input({ type: 'wheel', x: point.x, y: point.y, deltaX: event.deltaX, deltaY: event.deltaY }).catch(() => undefined)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!api || !interactive) return
    if (SPECIAL_KEYS.has(event.key)) {
      event.preventDefault()
      void api.input({ type: 'key', key: event.key, code: event.code, modifiers: modifierMask(event) }).catch(() => undefined)
      return
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      void api.input({ type: 'text', text: event.key }).catch(() => undefined)
    }
  }

  const submitAddress = (event: FormEvent) => {
    event.preventDefault()
    if (!api) return
    void api.navigate(resolveBrowserAddress(urlInput)).catch(() => undefined)
  }

  const home = () => {
    if (!api) return
    setUrlInput(getBrowserHomepage())
    void api.navigate(getBrowserHomepage()).catch(() => undefined)
  }

  const busy = state.status === 'starting' || state.status === 'running' || Boolean(state.planRunning)

  const switchTab = (id: string) => {
    if (busy) return
    void api?.activateTarget(id).catch((error) => setUploadStatus({ text: String(error).slice(0, 120), error: true }))
  }
  const closeTab = (id: string) => {
    if (busy) return
    void api?.closeTarget(id).catch((error) => setUploadStatus({ text: String(error).slice(0, 120), error: true }))
  }
  const openNewTab = () => {
    if (busy) return
    void api?.newTab('about:blank').catch((error) => setUploadStatus({ text: String(error).slice(0, 120), error: true }))
  }
  const pickUpload = () => {
    if (!api || busy) return
    void api
      .pickUpload?.()
      .then((result) => {
        setUploadStatus({ text: result ? `已附加 ${result.name}` : '已取消上传', error: false })
        window.setTimeout(() => setUploadStatus(null), 3000)
      })
      .catch((error) => setUploadStatus({ text: String(error).slice(0, 120), error: true }))
  }
  const refreshDownloads = () => {
    void api?.listDownloads?.().then(setDownloads).catch(() => undefined)
  }
  const toggleDownloads = () => {
    const next = !downloadsOpen
    setDownloadsOpen(next)
    if (next) refreshDownloads()
  }

  return (
    <div
      className="relative flex-1 flex flex-col min-h-0 bg-white dark:bg-[#11100d]"
      data-testid="browser-agent-pane"
    >
      <div className="h-9 shrink-0 flex items-center gap-1 px-1.5 border-b border-[var(--border-subtle)] bg-white dark:bg-[#11100d]">
        <button
          type="button"
          aria-label="后退"
          title="后退"
          onClick={() => void api?.goBack().catch(() => undefined)}
          className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/5 text-neutral-500 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          aria-label="前进"
          title="前进"
          onClick={() => void api?.goForward().catch(() => undefined)}
          className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/5 text-neutral-500 transition-colors"
        >
          <ArrowRight className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          aria-label="刷新"
          title="刷新"
          onClick={() => void api?.reload().catch(() => undefined)}
          className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/5 text-neutral-500 transition-colors"
        >
          <RotateCw className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          aria-label="主页"
          title="主页"
          onClick={home}
          className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/5 text-neutral-500 transition-colors"
        >
          <Home className="w-3.5 h-3.5" />
        </button>
        <form className="flex-1 min-w-0 flex items-center gap-1.5" onSubmit={submitAddress}>
          <input
            value={urlInput}
            onChange={(event) => setUrlInput(event.target.value)}
            placeholder="输入网址或搜索，如 github"
            title={state.title || state.url || 'AI 浏览器'}
            disabled={state.status === 'running' || state.status === 'starting' || state.planRunning}
            className="flex-1 min-w-0 text-[11px] px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-white dark:bg-[#1a1815] text-[var(--text-main)] outline-none focus:border-[#d97757] disabled:opacity-60"
          />
        </form>
        <button
          type="button"
          aria-label="上传文件"
          title="上传文件到页面的文件输入"
          data-testid="browser-upload-button"
          onClick={pickUpload}
          disabled={busy || !api}
          className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/5 text-neutral-500 disabled:opacity-40 transition-colors"
        >
          <Paperclip className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          aria-label="下载"
          title="浏览器下载"
          data-testid="browser-downloads-button"
          onClick={toggleDownloads}
          className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/5 text-neutral-500 transition-colors"
        >
          <Download className="w-3.5 h-3.5" />
        </button>
        <span className={`text-[11px] px-1.5 py-0.5 rounded shrink-0 ${tone}`}>
          {state.planRunning
            ? '正在执行计划'
            : state.status === 'idle' && !state.url
              ? '未启动'
              : STATUS_LABEL[state.status] ?? state.status}
        </span>
        <button
          type="button"
          onClick={() => void api?.cancel()}
          disabled={!agentActive || !api}
          title="取消任务"
          className="text-[11px] px-2 py-0.5 rounded border border-[var(--border-subtle)] text-[var(--nn-ink-muted)] disabled:opacity-40 hover:bg-[var(--nn-surface-2)] transition-colors shrink-0"
        >
          取消
        </button>
      </div>

      {targets.length > 0 ? (
        <div
          className="h-7 shrink-0 flex items-center gap-1 px-1.5 border-b border-[var(--border-subtle)] bg-white dark:bg-[#11100d] overflow-x-auto"
          data-testid="browser-tab-strip"
        >
          {targets.map((target) => (
            <div
              key={target.id}
              data-testid={`browser-tab-${target.id}`}
              className={`group flex items-center gap-1 shrink-0 rounded px-1.5 py-0.5 text-[11px] ${
                target.active
                  ? 'bg-[var(--nn-surface-2)] text-[var(--nn-ink)]'
                  : 'text-[var(--nn-ink-muted)] hover:bg-[var(--nn-surface-2)]'
              }`}
            >
              <button
                type="button"
                onClick={() => switchTab(target.id)}
                disabled={busy}
                title={target.title || target.url}
                className="max-w-[150px] truncate disabled:opacity-50"
              >
                {target.title || target.url || '新标签页'}
              </button>
              <button
                type="button"
                aria-label="关闭标签"
                title="关闭标签"
                data-testid={`browser-tab-close-${target.id}`}
                onClick={() => closeTab(target.id)}
                disabled={busy || targets.length <= 1}
                className="opacity-60 hover:opacity-100 disabled:opacity-20"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
          <button
            type="button"
            aria-label="新建标签页"
            title="新建标签页"
            data-testid="browser-new-tab"
            onClick={openNewTab}
            disabled={busy || !api}
            className="ml-auto shrink-0 p-0.5 rounded text-neutral-500 hover:bg-black/5 dark:hover:bg-white/5 disabled:opacity-40"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>
      ) : null}

      {state.handoff ? (
        <div className="shrink-0 flex items-center gap-2 px-2 py-1 border-b border-[var(--nn-hairline)] bg-amber-50 dark:bg-amber-950/30 text-[11px] text-amber-700 dark:text-amber-300">
          <span className="truncate">{state.handoff.message}</span>
          <button
            type="button"
            onClick={() => void api?.resume()}
            className="ml-auto shrink-0 px-2 py-0.5 rounded border border-amber-300/60 hover:bg-amber-100 dark:hover:bg-amber-900/40 transition-colors"
          >
            继续
          </button>
        </div>
      ) : null}

      <div
        ref={viewportRef}
        data-testid="browser-viewport"
        className="flex-1 min-h-0 relative bg-white dark:bg-[#11100d] flex items-center justify-center outline-none"
        tabIndex={0}
        onKeyDown={onKeyDown}
      >
        {startingBlank ? (
          <div className="flex flex-col items-center gap-2 text-[var(--nn-ink-subtle)]">
            <Loader2 className="w-6 h-6 animate-spin text-[var(--accent)]" />
            <div className="text-xs">正在启动浏览器，等待页面加载…</div>
          </div>
        ) : waitingBlank ? (
          <div className="flex flex-col items-center gap-2 text-[var(--nn-ink-subtle)] px-8 text-center">
            <Globe className="w-8 h-8" />
            <div className="text-xs leading-5">
              {state.handoff?.message ?? '浏览器任务需要你完成操作，请在浏览器中处理后点“继续”。'}
            </div>
          </div>
        ) : frame ? (
          <img
            ref={imgRef}
            src={`data:image/jpeg;base64,${frame.data}`}
            alt="AI 浏览器画面"
            className="w-full h-full object-contain select-none"
            draggable={false}
            onMouseDown={() => viewportRef.current?.focus()}
            onClick={onClick}
            onWheel={onWheel}
          />
        ) : (
          <div className="flex flex-col items-center gap-2 text-[var(--nn-ink-subtle)]">
            <Globe className="w-10 h-10" />
            <div className="text-xs">
              {api ? '输入网址，或等待 AI 开始操作…' : '浏览器能力不可用'}
            </div>
            {state.error ? <div className="text-[11px] text-rose-500 max-w-[80%] text-center">{state.error}</div> : null}
          </div>
        )}
      </div>

      <div className="h-7 shrink-0 flex items-center gap-2 px-2 border-t border-[var(--border-subtle)] bg-white dark:bg-[#11100d] text-[11px] text-[var(--nn-ink-subtle)]">
        <span>
          {state.planRunning ? '正在执行已批准计划' : agentActive ? '只读 · 不会提交' : '手动浏览'}
        </span>
        {state.runId ? <span className="font-mono">{state.runId.slice(0, 8)}</span> : null}
        {uploadStatus ? (
          <span
            className={`truncate ${uploadStatus.error ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}
          >
            {uploadStatus.text}
          </span>
        ) : null}
        <span className="ml-auto truncate max-w-[60%]">{lastEvent}</span>
      </div>
      {state.result ? (
        <div className="shrink-0 max-h-40 overflow-auto border-t border-[var(--border-subtle)] bg-white dark:bg-[#11100d] px-2 py-1.5 text-[11px] text-[var(--nn-ink-muted)]">
          <div className="font-medium text-[var(--nn-ink)]">
            {state.result.summary || STATUS_LABEL[state.status]}
          </div>
          {state.result.evidence?.length ? (
            <ul className="mt-1 space-y-0.5">
              {state.result.evidence.map((item, index) => (
                <li key={`${item.url}-${index}`} className="truncate">
                  <span className="text-[var(--nn-ink-subtle)]">依据 {index + 1}：</span>
                  {item.url}
                  {item.quote ? <span className="text-[var(--nn-ink-subtle)]"> · {item.quote}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {state.result.unverified?.length ? (
            <div className="mt-1 text-amber-600 dark:text-amber-400">
              未验证：{state.result.unverified.join('；')}
            </div>
          ) : null}
        </div>
      ) : null}
      {downloadsOpen ? (
        <div
          className="absolute right-2 top-24 z-30 w-72 max-h-72 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-white dark:bg-[#1a1815] shadow-lg"
          data-testid="browser-downloads-panel"
        >
          <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-[var(--border-subtle)]">
            <span className="text-[11px] font-medium">浏览器下载</span>
            <button
              type="button"
              onClick={refreshDownloads}
              className="text-[10px] text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
            >
              刷新
            </button>
          </div>
          {downloads.length ? (
            <ul>
              {downloads.map((item) => (
                <li key={item.path} className="px-2.5 py-1.5 border-b border-[var(--border-subtle)] last:border-0">
                  <div className="text-[11px] truncate" title={item.name}>
                    {item.name}
                  </div>
                  <div className="text-[10px] text-neutral-400">
                    {formatBytes(item.size)} · {new Date(item.mtime).toLocaleString()}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="px-2.5 py-3 text-[11px] text-neutral-400">暂无下载</div>
          )}
          <button
            type="button"
            onClick={() => void api?.openDownloads?.()}
            className="w-full px-2.5 py-1.5 text-left text-[11px] text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800/60"
          >
            打开下载文件夹
          </button>
        </div>
      ) : null}

    </div>
  )
}
