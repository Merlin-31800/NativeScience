// Reproduce the application's global feedback host alongside the isolated renderer.
import '@renderer/components/word/main'
import { ToastHost } from '@renderer/components/word/components/toast'
import { createRoot } from 'react-dom/client'

createRoot(document.body.appendChild(document.createElement('div'))).render(<ToastHost />)
