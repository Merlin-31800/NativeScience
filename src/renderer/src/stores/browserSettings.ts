export const BROWSER_HOME_KEY = 'nexus_browser_homepage'
export const BROWSER_MODEL_KEY = 'nexus_browser_model'
export const DEFAULT_BROWSER_HOME = 'https://www.bing.com'
const CHANGE_EVENT = 'nexus-browser-settings-changed'

export function normalizeBrowserHome(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return DEFAULT_BROWSER_HOME
  if (/^(https?:\/\/|about:)/i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

export function getBrowserHomepage(): string {
  try {
    const stored = localStorage.getItem(BROWSER_HOME_KEY)
    return stored ? normalizeBrowserHome(stored) : DEFAULT_BROWSER_HOME
  } catch {
    return DEFAULT_BROWSER_HOME
  }
}

export function setBrowserHomepage(raw: string): string {
  const value = normalizeBrowserHome(raw)
  try {
    localStorage.setItem(BROWSER_HOME_KEY, value)
  } catch {
    // storage may be unavailable; the in-memory event still updates open panes
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { homepage: value } }))
  return value
}

export function onBrowserSettingsChanged(callback: (homepage: string) => void): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ homepage?: string }>).detail
    callback(detail?.homepage ?? getBrowserHomepage())
  }
  window.addEventListener(CHANGE_EVENT, handler)
  return () => window.removeEventListener(CHANGE_EVENT, handler)
}

/** Empty means "follow the chat model". Use a vision-capable model id to read screenshots. */
export function getBrowserModel(): string {
  try {
    return (localStorage.getItem(BROWSER_MODEL_KEY) || '').trim()
  } catch {
    return ''
  }
}

export function setBrowserModel(raw: string): string {
  const value = raw.trim()
  try {
    localStorage.setItem(BROWSER_MODEL_KEY, value)
  } catch {
    // storage may be unavailable; the in-memory event still applies
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { model: value } }))
  return value
}
