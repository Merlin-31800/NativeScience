import { useLayoutEffect, useRef, useState } from 'react'
import { Globe, Maximize2, Minimize2, PanelRight, Plus, X } from 'lucide-react'
import { BrowserPane } from '../workspace/pane-content/BrowserPane'
import { useDesktopText } from '../i18n/desktop'

interface Props {
  open: boolean
  expanded: boolean
  onExpand: () => void
  onHide: () => void
}

export function BrowserDock({ open, expanded, onExpand, onHide }: Props) {
  const t = useDesktopText()
  const dock = useRef<HTMLElement>(null)
  const serial = useRef(1)
  const [tabs, setTabs] = useState([{ id: 1, title: '' }])
  const [active, setActive] = useState(1)
  const [width, setWidth] = useState<number>()
  const [resizing, setResizing] = useState(false)

  const activeTab = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const tab = activeTab.current
    if (!open || !tab?.parentElement) return
    const reveal = () => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(tab.parentElement)
    return () => observer.disconnect()
  }, [active, open])

  function add() {
    const id = ++serial.current
    setTabs(prev => [...prev, { id, title: '' }])
    setActive(id)
  }
  function close(index: number) {
    if (tabs.length === 1) {
      const id = ++serial.current
      setTabs([{ id, title: '' }])
      setActive(id)
      onHide()
      return
    }
    if (tabs[index].id === active) setActive((tabs[index + 1] ?? tabs[index - 1]).id)
    setTabs(prev => prev.filter(tab => tab.id !== tabs[index].id))
  }

  return (
    <aside ref={dock} hidden={!open} data-testid="browser-dock" className="ns-dock"
      data-expanded={expanded} data-resizing={resizing} style={{ width }}>
      {!expanded && <div className="ns-divider" role="separator" aria-orientation="vertical"
        title={t('Drag to resize, double-click to reset')}
        onDoubleClick={() => setWidth(undefined)}
        onPointerDown={e => {
          if (e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          setResizing(true)
        }}
        onPointerMove={e => {
          if (e.currentTarget.hasPointerCapture(e.pointerId) && dock.current) {
            const area = dock.current.parentElement!.getBoundingClientRect()
            setWidth(Math.min(Math.max(area.right - e.clientX, 290), Math.max(290, area.width - 320)))
          }
        }}
        onLostPointerCapture={() => setResizing(false)}
      />}
      <div className="ns-browser-head">
        <div className="ns-tabs">
          {tabs.map(({ id, title }, i) => (
            <div key={id} ref={active === id ? activeTab : null} className="ns-browser-tab" data-active={active === id}>
              <button className="min-w-0 flex-1" onClick={() => setActive(id)} title={title || t('New tab')}>
                <Globe size={14} /><span className="truncate">{title || t('New tab')}</span>
              </button>
              <button data-testid="dock-close-tab" title={t('Close tab')} onClick={() => close(i)}><X size={12} /></button>
            </div>
          ))}
        </div>
        <button className="ns-icon" data-testid="dock-new" title={t('New tab')} onClick={add}><Plus /></button>
        <button className="ns-icon ml-auto" data-testid="dock-zoom" title={t(expanded ? 'Restore size' : 'Expand browser')} onClick={onExpand}>
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </button>
        <button className="ns-icon" data-testid="dock-hide" title={t('Hide browser')} onClick={onHide}><PanelRight /></button>
      </div>
      {tabs.map(({ id }) => (
        <div key={id} className="ns-browser-body" hidden={id !== active}>
          <BrowserPane target={{ kind: 'browser' }} active={id === active && open}
            onTitle={title => setTabs(prev => prev.map(tab => tab.id === id ? { ...tab, title } : tab))} />
        </div>
      ))}
    </aside>
  )
}
