import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { initFontChoice } from './utils/fontPreference'
import { useArtifactStore } from './stores/artifactStore'
import './index.css'
import './desktop.css'
import '@xterm/xterm/css/xterm.css'

if (typeof window !== 'undefined') {
  ;(window as any).useArtifactStore = useArtifactStore
}

initFontChoice()


if (typeof document !== 'undefined') {
  document.fonts.ready.then(() => {
    const list: string[] = []
    document.fonts.forEach((f) => list.push(`${f.family} [${f.status}, w:${f.weight}]`))
    console.log('[FONT_DEBUG] Loaded fonts count:', document.fonts.size, 'Fonts:', list.join(', '))
    console.log('[FONT_DEBUG] --font-sans:', getComputedStyle(document.documentElement).getPropertyValue('--font-sans'))
  })
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
