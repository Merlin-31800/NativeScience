import { useEffect, useRef, useState } from 'react'
import { FolderOpen, FilePlus2 } from 'lucide-react'
import { activeWordTab, getWordCurrentPath, ownsWordDocument, hasUnsavedWordChanges, hideWordHost, openWordPath, requestWordTabClose, type WordOpenResult } from '../wordHost'
import { useLinkageStore } from '../linkage-store'
import { closeGuards, useLayoutStore } from '../layout-store'
import { addRecentWordFile } from '../../components/word/persistence'
import { basenameOf } from './paths'
import type { TabContentProps } from '../tab-registry'
import { collectAllPanes, type TabTarget } from '../layout-model'
import { useDesktopText } from '../../i18n/desktop'
import { showToast } from '../../components/word/components/toast-bus'

/**
 * word kind 真实实现(阶段三,计划 §6.4/§8.2):
 * - 工具条:「打开…」(文件选择框)与「最近」列表——换文档的入口(用户实测反馈);
 * - 激活时把全局单实例编辑器宿主化进本 pane 并打开目标路径(直通 API + 就绪轮询);
 * - 路径→tabId 登记联动路由表(pathToTab);同路径全局唯一实例由宿主保证。
 */
export function WordPane({ target, active, tabId }: TabContentProps<Extract<TabTarget, { kind: 'word' }>>) {
  const containerRef = useRef<HTMLDivElement>(null)
  const registerWordTab = useLinkageStore((s) => s.registerWordTab)
  const unregisterWordTab = useLinkageStore((s) => s.unregisterWordTab)
  const clearUpdated = useLinkageStore((s) => s.clearUpdated)
  const retargetTab = useLayoutStore((s) => s.retargetTab)
  const layoutKey = useLayoutStore(s => s.layoutKey)
  const ownsHost = useLayoutStore(s => !!tabId && activeWordTab(s)?.tabId === tabId)
  const [status, setStatus] = useState<WordOpenResult>('cancelled')
  const t = useDesktopText()
  const pickId = useRef(0)

  useEffect(() => {
    if (!tabId) return
    const check = () => {
      if (!ownsWordDocument(tabId) || !hasUnsavedWordChanges()) return true
      // Cancel this synchronous close. The prompt retries only its original
      // tab after the editor has released the verified document.
      if (requestWordTabClose(tabId)) return false
      showToast(t('Save the open Word document before switching documents.'), 'error')
      return false
    }
    closeGuards.set(tabId, check)
    return () => {
      if (closeGuards.get(tabId) === check) closeGuards.delete(tabId)
    }
  }, [tabId, t])

  useEffect(() => {
    const el = containerRef.current
    if (!active || !ownsHost || !el) return
    let cancelled = false
    setStatus('cancelled')
    void openWordPath(target.path, el, tabId ?? target.path).then(result => {
      if (cancelled) return
      setStatus(result)
      if (result === 'ready') {
        clearUpdated(target.path)
        if (target.path && getWordCurrentPath() === target.path) addRecentWordFile(target.path)
      }
    })
    return () => {
      ++pickId.current
      cancelled = true
      hideWordHost(el)
    }
  }, [active, ownsHost, layoutKey, tabId, target.path, clearUpdated])

  // Save As / saving a blank draft changes the live document's identity.
  useEffect(() => {
    if (!active || !ownsHost || !tabId) return
    const onOpened = (event: Event) => {
      const path = (event as CustomEvent<{ filePath?: string }>).detail?.filePath
      if (!path || path === target.path || useLayoutStore.getState().layoutKey !== layoutKey) return
      if (containerRef.current?.querySelector('[data-word-host]')) retargetTab(tabId, { kind: 'word', path })
    }
    window.addEventListener('nexus-word-file-opened', onOpened)
    return () => window.removeEventListener('nexus-word-file-opened', onOpened)
  }, [active, ownsHost, tabId, target.path, layoutKey, retargetTab])

  // 路由登记:挂载登记、卸载注销
  useEffect(() => {
    const tid = tabId ?? `word:${target.path}`
    registerWordTab(tid, target.path)
    return () => unregisterWordTab(tid)
  }, [tabId, target.path, registerWordTab, unregisterWordTab])

  const switchDoc = (path: string) => {
    ++pickId.current
    if (hasUnsavedWordChanges()) {
      showToast(t('Save the open Word document before switching documents.'), 'error')
      return
    }
    // 本 tab 原位换成新文档(retarget 驱动 effect 重新打开)
    retargetTab(tabId ?? '', { kind: 'word', path })
  }

  const pickDoc = async () => {
    const request = ++pickId.current
    try {
      const path = await window.desktop?.pickDocxPath?.()
      if (request === pickId.current && path && layoutKey === useLayoutStore.getState().layoutKey && containerRef.current) switchDoc(path)
    } catch (e) {
      console.error('[WordPane] pick docx failed:', e)
    }
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white" data-testid="word-pane">
      {/* 工具条:新建 / 打开… */}
      <div className="h-9 shrink-0 flex items-center gap-1 px-2 border-b border-neutral-200 bg-neutral-50 select-none">
        <button
          type="button"
          data-testid="word-new-file"
          disabled={!ownsHost || status !== 'ready'}
          onClick={() => switchDoc('')}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-neutral-600 hover:bg-neutral-200/70"
          title="新建空白文档"
        >
          <FilePlus2 className="w-3.5 h-3.5" /> 新建
        </button>
        <button
          type="button"
          data-testid="word-open-file"
          disabled={!ownsHost || status === 'dirty'}
          onClick={() => void pickDoc()}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-neutral-600 hover:bg-neutral-200/70"
          title="从磁盘选择 Word 文档"
        >
          <FolderOpen className="w-3.5 h-3.5" /> 打开…
        </button>
        <span className="ml-auto text-[11px] text-neutral-400 truncate max-w-[40%]" title={target.path}>
          {basenameOf(target.path)}
        </span>
      </div>
      {!ownsHost && active && (
        <button
          className="m-auto text-sm"
          onClick={() => {
            const store = useLayoutStore.getState()
            const pane = collectAllPanes(store.layout.root).find(p => p.focusedTabId === tabId)
            if (pane) store.focusPane(pane.id)
          }}
        >
          {t('Open in this pane')}
        </button>
      )}
      {ownsHost && (status === 'dirty' || status === 'failed') && (
        <p role="alert" className="p-4 text-sm text-neutral-600">
          {status === 'dirty'
            ? t('Save the open Word document before switching documents.')
            : t('This Word document could not be opened.')}
        </p>
      )}
      <div ref={containerRef} className="flex-1 min-h-0" data-word-container={target.path} />
    </div>
  )
}
