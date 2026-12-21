import { ipcRenderer } from 'electron'
import type { SourceFileApi } from '../shared/sourceFiles'

export const sourceFiles: SourceFileApi = {
  list: input => ipcRenderer.invoke('source-file:list', input),
  read: input => ipcRenderer.invoke('source-file:read', input),
  save: input => ipcRenderer.invoke('source-file:save', input),
  copy: input => ipcRenderer.invoke('source-file:copy', input),
  watch(target, onChange) {
    const id = crypto.randomUUID()
    const listener = (_event: Electron.IpcRendererEvent, changed: string) => {
      if (id === changed) onChange()
    }
    ipcRenderer.on('source-file:changed', listener)
    let stopped = false
    let fallback: ReturnType<typeof setInterval> | undefined
    ipcRenderer.invoke('source-file:watch', { id, target }).catch(() => null).then(result => {
      if (!result?.ok && !stopped) fallback = setInterval(onChange, 5000)
    })
    return () => {
      stopped = true
      clearInterval(fallback)
      ipcRenderer.removeListener('source-file:changed', listener)
      void ipcRenderer.invoke('source-file:unwatch', id).catch(() => {})
    }
  }
}
