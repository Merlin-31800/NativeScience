// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
// Docs uses three persistent densities. Other editors retain their own ribbon hook.
import { useEffect, useRef, useState, type MouseEvent } from 'react'

type Density = 'full' | 'compact' | 'collapsed'
type Labels = { compact: string; expand: string; collapse: string }
const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
const collapseKeys = isMac ? '⌥⌘R' : 'Ctrl+F1'
const compactKeys = isMac ? '⌥⌘K' : 'Ctrl+Alt+K'

function readDensity(key: string): Density {
  try {
    const value = localStorage.getItem(key)
    if (value === '1' || value === 'collapsed') return 'collapsed'
    if (value === 'compact') return 'compact'
  } catch {
    // Storage may be disabled.
  }
  return 'full'
}

export function useRibbonDensity(storageKey: string, labels: Labels) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [density, setDensity] = useState(() => readDensity(storageKey))
  const history = useRef<Density[]>([])
  const collapsed = density === 'collapsed'

  function set(next: Density) {
    setDensity(next)
    try {
      localStorage.setItem(storageKey, next)
    } catch {
      // Keep the session setting even if the preference cannot be written.
    }
  }

  const toggle = () => set(collapsed ? 'full' : 'collapsed')
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing) return
      const host = rootRef.current?.closest('[data-word-host]')
      if (host && (!(e.target instanceof Node) || !host.contains(e.target))) return
      const altChord = e.altKey && !e.shiftKey && (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)
      if (
        (e.key === 'F1' && e.ctrlKey && !e.metaKey && !e.altKey) ||
        (isMac && altChord && e.code === 'KeyR')
      ) {
        e.preventDefault()
        toggle()
      } else if (altChord && e.code === 'KeyK') {
        e.preventDefault()
        set(density === 'compact' ? 'full' : 'compact')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [density, storageKey])

  function onTabPress(active: boolean) {
    history.current = [...history.current.slice(-1), density]
    if (collapsed || active) toggle()
  }

  // Two clicks have already fired. Toggle once relative to the first click.
  function onTabsDoubleClick(e: MouseEvent) {
    if (!(e.target instanceof Element) || !e.target.closest('.ribbon-tab[data-tab]')) return
    const before = history.current[0] ?? density
    history.current = []
    if (before === density) toggle()
  }

  function tabTip(active: boolean) {
    if (collapsed) return `${labels.expand} (${collapseKeys})`
    if (!active) return undefined
    return density === 'compact'
      ? `${labels.expand} (${compactKeys})`
      : `${labels.collapse} (${collapseKeys}) · ${labels.compact} (${compactKeys})`
  }

  return {
    rootRef,
    rootClass: 'ribbon-collapsible' + (density === 'full' ? '' : ' ribbon-' + density),
    tabClass: (active: boolean) => (active && !collapsed ? 'active' : ''),
    tabTip,
    onTabPress,
    onTabsDoubleClick,
  }
}
