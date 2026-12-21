import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, PanelLeft, PanelRight } from 'lucide-react'
import { useI18n } from '../i18n'
import { useDesktopText } from '../i18n/desktop'
import { useLayoutStore } from '../workspace/layout-store'
import { collectAllPanes } from '../workspace/layout-model'

interface Props {
  expanded: boolean
  toggleSidebar: () => void
  newChat: () => void
  workspace: () => void
  settings: (tab: string) => void
  browser: () => void
  terminal: () => void
  find: () => void
  word: () => void
  showWorkspace: () => void
  catsSidebarAvailable?: boolean
  catsSidebarOpen?: boolean
  onToggleCatsSidebar?: () => void
}

export function DesktopTitlebar(props: Props) {
  const t = useDesktopText()
  const { t: labels } = useI18n()
  const [menu, setMenu] = useState<number>()
  const root = useRef<HTMLDivElement>(null)
  const layout = useLayoutStore(s => s.layout)
  const pane = collectAllPanes(layout.root).find(p => p.id === layout.focusedPaneId)
  const selected = pane?.tabs.findIndex(tab => tab.tabId === pane.focusedTabId) ?? -1
  const [dark, setDark] = useState(() => localStorage.getItem('nexus_theme') === 'dark')
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  useEffect(() => {
    if (menu === undefined) return
    const dismiss = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setMenu(undefined)
    }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(undefined) }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [menu])

  function select(index: number) {
    if (pane?.tabs[index]) {
      useLayoutStore.getState().selectTab(pane.id, pane.tabs[index].tabId)
      props.showWorkspace()
    }
  }

  const menus: [string, [string, () => void][]][] = [
    [t('File'), [[t('New chat'), props.newChat], [t('Open a workspace'), props.workspace], [labels.settings, () => props.settings('general')]]],
    [t('Edit'), [[t('Find a conversation'), props.find], [labels.modelSettings, () => props.settings('model')]]],
    [t('View'), [[labels.toggleSidebar, props.toggleSidebar], [t('Open browser'), props.browser], [labels.terminal, props.terminal],
      [t('Workspace files'), () => window.dispatchEvent(new Event('nexus-source-focus'))],
      [t('Git changes'), () => window.dispatchEvent(new CustomEvent('nexus-source-focus',{detail:{tab:'changes'}}))],
      [labels.wordDocs, props.word],
      [dark ? t('Light mode') : t('Dark mode'), () => {
        setDark(!dark)
        localStorage.setItem('nexus_theme', dark ? 'light' : 'dark')
      }]]],
    [t('Help'), [[labels.settingsNavGuide, () => props.settings('guide')]]]
  ]
  return (
    <header className="ns-titlebar draggable-area" data-testid="desktop-titlebar">
      <button className="ns-icon" data-testid="desktop-left" aria-expanded={props.expanded}
        onClick={props.toggleSidebar} title={t(props.expanded ? 'Collapse sidebar' : 'Expand sidebar') + ' (Ctrl+B)'}>
        <PanelLeft />
      </button>
      <button className="ns-icon" disabled={selected < 1} title={t('Previous tab')} onClick={() => select(selected - 1)}><ChevronLeft /></button>
      <button className="ns-icon" disabled={!pane?.tabs[selected + 1]} title={t('Next tab')} onClick={() => select(selected + 1)}><ChevronRight /></button>
      <div className="ns-menus non-draggable" ref={root}>
        {menus.map(([title, options], i) => (
          <div className="relative" key={i}>
            <button aria-expanded={menu === i} onClick={() => setMenu(menu === i ? undefined : i)}>{title}</button>
            {menu === i && <div className="ns-menu">
              {options.map(([label, run]) => <button key={label} onClick={() => { setMenu(undefined); run() }}>{label}</button>)}
            </div>}
          </div>
        ))}
      </div>
      {props.catsSidebarAvailable && props.onToggleCatsSidebar && (
        <button
          className="ns-icon ml-auto"
          data-testid="cats-sidebar-toggle"
          aria-pressed={Boolean(props.catsSidebarOpen)}
          onClick={props.onToggleCatsSidebar}
          title="切换右侧边栏 (Ctrl+L)"
          aria-label="切换右侧边栏 (Ctrl+L)"
        >
          <PanelRight />
        </button>
      )}
    </header>
  )
}
