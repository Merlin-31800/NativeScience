import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, FolderOpen, FilePlus2 } from 'lucide-react'
import {
  hideWordHost,
  getWordCurrentPath,
  openWordPath,
  hasUnsavedWordChanges,
} from '../workspace/wordHost'
import { addRecentWordFile } from './word/persistence'
import { useDesktopText } from '../i18n/desktop'
import { useLayoutStore } from '../workspace/layout-store'
import { showToast } from './word/components/toast-bus'

/**
 * Word 全幅主视图(侧栏「Word 文档」入口):
 * 与 WordPane 同一宿主语义——激活时把全局单例编辑器 acquire 进本视图容器,
 * 离开时 hide(不销毁,保活);与 workspace pane 之间由宿主自动搬移,互不冲突。
 * 工具条:返回对话 / 新建 / 打开…,右侧显示当前文档名。
 */
export function WordWorkbenchView({ onBackToChat }: { onBackToChat: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [currentPath, setCurrentPath] = useState<string | null>(() => getWordCurrentPath())
  const layoutKey = useLayoutStore(s => s.layoutKey)
  const t = useDesktopText()
  const pickId = useRef(0)

  const open = async (path: string, el: HTMLElement) => {
    const result = await openWordPath(path, el, 'workbench')
    if (result === 'ready' && containerRef.current === el) {
      const current = getWordCurrentPath()
      setCurrentPath(current)
      if (current && current === path) addRecentWordFile(current)
    }
    if (result === 'dirty') showToast(t('Save the open Word document before switching documents.'), 'error')
    if (result === 'failed') showToast(t('This Word document could not be opened.'), 'error')
  }

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    setCurrentPath(getWordCurrentPath())
    void open(getWordCurrentPath() ?? '', el)
    const onOpened = (e: Event) => {
      const detail = (e as CustomEvent<{ filePath?: string }>).detail
      if (detail?.filePath) setCurrentPath(detail.filePath)
    }
    window.addEventListener('nexus-word-file-opened', onOpened)
    return () => {
      window.removeEventListener('nexus-word-file-opened', onOpened)
      ++pickId.current
      hideWordHost(el)
    }
  }, [layoutKey])

  const pickDoc = async () => {
    const request = ++pickId.current
    try {
      const path = await window.desktop?.pickDocxPath?.()
      if (request === pickId.current && path && containerRef.current && useLayoutStore.getState().layoutKey === layoutKey) {
        await open(path, containerRef.current)
      }
    } catch (e) {
      console.error('[WordWorkbenchView] pick docx failed:', e)
    }
  }

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const closed = () => { ++pickId.current; setCurrentPath(null); onBackToChat() }
    el.addEventListener('word-owner-closed', closed)
    return () => el.removeEventListener('word-owner-closed', closed)
  }, [onBackToChat])

  const basename = currentPath ? currentPath.replace(/\\/g, '/').split('/').pop() : null

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white" data-testid="word-workbench-view">
      <div className="h-9 shrink-0 flex items-center gap-1 px-2 border-b border-neutral-200 bg-neutral-50 select-none">
        <button
          type="button"
          data-testid="word-workbench-back"
          onClick={onBackToChat}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-neutral-600 hover:bg-neutral-200/70"
          title="返回对话"
        >
          <ArrowLeft className="w-3.5 h-3.5" /> 返回
        </button>
        <button
          type="button"
          data-testid="word-workbench-new-file"
          onClick={() => {
            ++pickId.current
            if (hasUnsavedWordChanges()) showToast(t('Save the open Word document before switching documents.'), 'error')
            else if (containerRef.current) void open('', containerRef.current)
          }}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-neutral-600 hover:bg-neutral-200/70"
          title="新建空白文档"
        >
          <FilePlus2 className="w-3.5 h-3.5" /> 新建
        </button>
        <button
          type="button"
          data-testid="word-workbench-open-file"
          onClick={() => void pickDoc()}
          className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-neutral-600 hover:bg-neutral-200/70"
          title="从磁盘选择 Word 文档"
        >
          <FolderOpen className="w-3.5 h-3.5" /> 打开…
        </button>
        <span
          className="ml-auto text-[11px] text-neutral-400 truncate max-w-[40%]"
          title={currentPath ?? undefined}
        >
          {basename ?? ''}
        </span>
      </div>
      <div ref={containerRef} className="flex-1 min-h-0" data-word-container="workbench" />
    </div>
  )
}

export default WordWorkbenchView
