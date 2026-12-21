import { useTabLabel } from '../tab-label'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ArrowUpRight, Copy, Globe, RotateCw } from 'lucide-react'
import type { TabContentProps } from '../tab-registry'
import type { TabTarget } from '../layout-model'
import { useDesktopText } from '../../i18n/desktop'
import { resolveBrowserAddress } from './browserAddress'
import { showToast } from '../../components/word/components/toast-bus'

type Props = TabContentProps<Extract<TabTarget, { kind: 'browser' }>> & {
  onTitle?: (title: string) => void
}

// Keep the lightweight browser separate from the AI browser's host session.
function webAddress(input: string): string | null {
  const value = input.trim()
  if (!value || value === 'about:blank') return ''
  if (/^[a-z][\w+.-]*:/i.test(value) && !/^https?:\/\//i.test(value) && !/^[\w.-]+:\d+(?:[/?#]|$)/.test(value)) return null
  if (/^(?:[/\\]|[a-z]:[/\\])/i.test(value)) return null
  try {
    const url = new URL(resolveBrowserAddress(value))
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

export function BrowserPane({ target, tabId, onTitle }: Props) {
  const label = useTabLabel(tabId)
  const t = useDesktopText()
  const initial = webAddress(target.startUrl ?? '')
  const [address, setAddress] = useState(initial ?? '')
  const [src, setSrc] = useState(address)
  const [error, setError] = useState<'invalid' | 'load' | null>(initial === null ? 'invalid' : null)
  const [navigation, setNavigation] = useState({ ready: false, back: false, forward: false })
  const view = useRef<Electron.WebviewTag | null>(null)
  const hasPage = !!src
  const titleHandler = useRef(onTitle)
  titleHandler.current = onTitle ?? label

  useEffect(() => {
    const el = view.current
    if (!el) return
    let ready = false
    function sync() {
      if (!ready || !el) return
      const url = el.getURL()
      if (url && !url.startsWith('chrome-error:')) setAddress(url)
      setNavigation({ ready: true, back: el.canGoBack(), forward: el.canGoForward() })
      titleHandler.current?.(el.getTitle() || url)
    }
    const loaded = () => { ready = true; sync() }
    const title = (e: Electron.PageTitleUpdatedEvent) => titleHandler.current?.(e.title)
    const failed = (e: Electron.DidFailLoadEvent) => {
      if (e.isMainFrame && e.errorCode !== -3) setError('load')
    }
    const started = () => setError(null)
    el.addEventListener('dom-ready', loaded)
    el.addEventListener('did-start-loading', started)
    el.addEventListener('did-navigate-in-page', sync)
    el.addEventListener('page-title-updated', title)
    el.addEventListener('did-fail-load', failed)
    return () => {
      el.removeEventListener('dom-ready', loaded)
      el.removeEventListener('did-start-loading', started)
      el.removeEventListener('did-navigate-in-page', sync)
      el.removeEventListener('page-title-updated', title)
      el.removeEventListener('did-fail-load', failed)
    }
  }, [hasPage])

  function go() {
    const next = webAddress(address)
    if (!next) {
      if (next === null) setError('invalid')
      return
    }
    setError(null)
    setAddress(next)
    if (navigation.ready && view.current) {
      void view.current.loadURL(next).catch((err: Error) => {
        if (!err.message.includes('ERR_ABORTED')) setError('load')
      })
    } else setSrc(next)
  }

  return (
    <div className="ns-web" data-testid="browser-pane">
      <div className="ns-web-tools">
        <div className="ns-pill">
          <button title={t('Back')} disabled={!navigation.back} onClick={() => view.current?.goBack()}><ArrowLeft /></button>
          <button title={t('Forward')} disabled={!navigation.forward} onClick={() => view.current?.goForward()}><ArrowRight /></button>
          <button title={t('Reload')} disabled={!navigation.ready} onClick={() => view.current?.reload()}><RotateCw /></button>
        </div>
        <form className="ns-pill" onSubmit={e => { e.preventDefault(); go() }}>
          <input value={address} placeholder={t('Search or enter an address')} spellCheck={false}
            onFocus={e => e.target.select()} onChange={e => { setAddress(e.target.value); setError(null) }} />
          <button title={t('Open browser')} disabled={!address.trim()}><ArrowUpRight /></button>
        </form>
        <button className="ns-pill" disabled={!address} title={t('Copy address')}
          onClick={() => void navigator.clipboard.writeText(address).catch(() => showToast(t('Copy failed'), 'error'))}><Copy /></button>
      </div>
      {error && <p role="alert">{t(error === 'invalid' ? 'Only HTTP and HTTPS addresses are supported.' : 'Could not open this page.')}</p>}
      {hasPage ? <webview ref={view as never} src={src} className="flex-1 min-h-0 w-full" /> :
        <div className="ns-browser-empty"><Globe size={32} strokeWidth={1.25} />{t('Start browsing')}</div>}
    </div>
  )
}
