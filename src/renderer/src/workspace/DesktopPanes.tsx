import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Maximize2, Minimize2, PanelRight } from 'lucide-react'
import { useLayoutStore } from './layout-store'
import { readGrid, toggleMaximize } from './desktopGrid'
import { useDesktopText } from '../i18n/desktop'
import { TabBar } from './TabBar'
import { TabContent, getTabTitle } from './tab-registry'
import { useSessionMetaStore } from './session-meta'
import { PaneDropZone, DropPreviewOverlay, useDndUI } from './WorkspaceDnd'
import { ResizeHandle } from './ResizeHandle'
import type { PaneState } from './layout-model'
import './desktop-panes.css'

function ConversationTitle({ pane }: { pane: PaneState }) {
  const t = useDesktopText()
  useSessionMetaStore((s) => s.version)
  const tab = pane.tabs.find((t) => t.tabId === pane.focusedTabId)!
  const raw = getTabTitle(tab.target)
  const title =
    tab.target.kind === 'new_tab' || /^(New Conversation|New Session|New Task)$/.test(raw) ? t('New chat') : raw
  return (
    <div className="ns-tabbar ns-main-title" data-testid="main-conversation-title">
      <div data-kind="chat" title={title}>
        <span>
          <span>{title}</span>
        </span>
      </div>
    </div>
  )
}

type Placement = { pane: PaneState; box: CSSProperties; topRight: boolean; hidden: boolean }
const pct = (value: number) => value * 100 + '%'

export function DesktopPanes({ onNewChat, onAdd }: { onNewChat: () => void; onAdd: () => void }) {
  const t = useDesktopText()
  const layout = useLayoutStore((s) => s.layout)
  const sizesByGroupId = useLayoutStore((s) => s.sizesByGroupId)
  const zoom = useLayoutStore((s) => s.maximized)
  const resize = useLayoutStore((s) => s.resizeSplit)
  const [preview, setPreview] = useState<{ id: string; sizes: number[] } | null>(null)
  const { active: dragging } = useDndUI()
  const scroll = useRef<HTMLDivElement>(null)
  const offset = useRef(0)
  const grid = readGrid({ layout, sizesByGroupId })
  const columns = grid.columns
  const main = columns[0].rows[0]
  const count = columns.reduce((n, c) => n + c.rows.length, 0)
  const widths = preview?.id === grid.id ? preview.sizes : columns.map((c) => c.width)
  const places: Placement[] = []
  const handles: React.ReactNode[] = []
  const addVisible = columns.length < 3
  let left = 0

  function handle(id: string, horizontal: boolean, sizes: number[], index: number, box: CSSProperties) {
    const pos = sizes.slice(0, index + 1).reduce((a, b) => a + b, 0)
    handles.push(
      <div
        className="ns-resize-area"
        key={id + ':' + index}
        style={{ ...box, flexDirection: horizontal ? 'row' : 'column' }}
      >
        <div style={{ flex: '0 0 ' + pct(pos) }} />
        <ResizeHandle
          minPixels={horizontal ? 220 : 155}
          direction={horizontal ? 'horizontal' : 'vertical'}
          index={index}
          sizes={sizes}
          onPreview={(s) => setPreview({ id, sizes: s })}
          onCommit={(s) => {
            resize(id, s)
            setPreview(null)
          }}
        />
      </div>
    )
  }

  columns.forEach((c, i) => {
    const width = widths[i] ?? c.width
    const height = preview?.id === c.id ? preview.sizes[0] : c.height
    const x = { left: pct(left), width: pct(width) }
    c.rows.forEach((pane, j) => {
      const top = j === 0 ? 0 : height
      const h = c.rows.length === 1 ? 1 : j === 0 ? height : 1 - height
      places.push({
        pane,
        box: zoom ? { inset: 0 } : { ...x, top: pct(top), height: pct(h) },
        topRight: !!zoom || (i === columns.length - 1 && j === 0),
        hidden: !!zoom && zoom !== pane.id
      })
    })
    if (i < columns.length - 1) handle(grid.id, true, widths, i, { inset: 0 })
    if (c.rows.length === 2) handle(c.id, false, [height, 1 - height], 0, { ...x, top: 0, bottom: 0 })
    left += width
  })
  useEffect(() => {
    if (!zoom) return
    if (!places.some((p) => p.pane.id === zoom)) useLayoutStore.setState({ maximized: null })
  }, [layout, zoom])
  useEffect(() => {
    const el = scroll.current
    if (el && !zoom) el.scrollLeft = offset.current
  }, [zoom])
  const focus = (id: string) => {
    if (!zoom && layout.focusedPaneId !== id) useLayoutStore.getState().focusPane(id)
  }
  const selected = places.find((p) => p.pane.id === layout.focusedPaneId)?.pane ?? main
  // Keep every tab at the same React depth and key even when it changes row
  // or column. Moving a live webview in the DOM can reload its guest page.
  const tabs = places.flatMap((place) => place.pane.tabs.map((tab) => ({ place, tab })))
  tabs.sort((a, b) => a.tab.createdAt - b.tab.createdAt || a.tab.tabId.localeCompare(b.tab.tabId))

  return (
    <div className="ns-grid-wrap" data-testid="split-renderer" data-zoom={!!zoom}>
      <div ref={scroll} className="ns-grid-scroll">
        <div
          className="ns-grid"
          data-dragging={!!dragging || !!preview}
          data-columns={columns.length}
          style={{ minWidth: zoom ? 0 : columns.length * 245 }}
        >
          {places.map(({ pane, box, topRight, hidden }) => (
            <div
              key={pane.id}
              className="ns-grid-frame"
              data-testid={'pane-' + pane.id}
              data-main={pane.id === main.id}
              data-current={selected.id === pane.id && count > 1}
              data-pane-tabs={pane.tabs.length}
              hidden={hidden}
              style={box}
              onPointerDownCapture={() => focus(pane.id)}
              onFocusCapture={() => focus(pane.id)}
            >
              <div
                className="ns-grid-header"
                style={{ paddingRight: topRight ? (count > 1 ? 36 : 0) + (addVisible ? 38 : 0) : 0 }}
              >
                {pane.id === main.id ? (
                  <ConversationTitle pane={pane} />
                ) : (
                  <TabBar pane={pane} side className="ns-side-tabs" />
                )}
              </div>
              {!zoom && (
                <>
                  <PaneDropZone paneId={pane.id} />
                  <DropPreviewOverlay paneId={pane.id} />
                </>
              )}
            </div>
          ))}
          {tabs.map(({ place: { pane, box, hidden }, tab }) => {
            const active = !hidden && pane.focusedTabId === tab.tabId
            return (
              <div
                key={tab.tabId}
                className="ns-grid-content"
                style={{ ...box, height: box.height ? `calc(${box.height} - 44px)` : undefined }}
                hidden={!active}
                data-content={tab.target.kind}
                data-owner={pane.id}
                onPointerDownCapture={() => focus(pane.id)}
                onFocusCapture={() => focus(pane.id)}
              >
                {pane.id === main.id && tab.target.kind === 'new_tab' ? (
                  <button type="button" className="m-auto text-sm" onClick={onNewChat}>
                    {t('New chat')}
                  </button>
                ) : (
                  <TabContent target={tab.target} active={active} tabId={tab.tabId} />
                )}
              </div>
            )
          })}
          {!zoom && handles}
        </div>
      </div>
      <div className="ns-grid-tools">
        {count > 1 && (
          <button
            type="button"
            className="ns-icon"
            data-testid="pane-zoom"
            aria-pressed={!!zoom}
            title={t(zoom ? 'Restore layout' : 'Expand current pane')}
            onClick={() => {
              if (!zoom) offset.current = scroll.current?.scrollLeft ?? 0
              toggleMaximize()
            }}
          >
            {zoom ? <Minimize2 /> : <Maximize2 />}
          </button>
        )}
        {addVisible && (
          <button
            type="button"
            className="ns-icon"
            data-testid="desktop-right"
            title={t(columns.length === 2 ? 'Add third column' : 'Open right pane')}
            style={{ visibility: zoom ? 'hidden' : 'visible' }}
            aria-expanded={columns.length === 2}
            onClick={() => {
              onAdd()
              requestAnimationFrame(() => {
                const el = scroll.current
                if (el) el.scrollLeft = el.scrollWidth
              })
            }}
          >
            <PanelRight />
          </button>
        )}
      </div>
    </div>
  )
}
