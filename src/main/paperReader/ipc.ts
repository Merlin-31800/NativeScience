import { app, clipboard, ipcMain, type BrowserWindow } from 'electron'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { PaperService, type Ports } from './service'
import { hash } from './common'

export function registerPaperIPC(
  window: () => BrowserWindow | null,
  workspace: () => string,
  renderer: string,
  ports: Pick<Ports, 'library' | 'worker' | 'model'>,
) {
  const service = new PaperService({
    ...ports,
    root: join(app.getPath('userData'), 'private-paper-v1'),
    write: (text) => clipboard.writeText(text),
  })
  const dev =
    !app.isPackaged && process.env.ELECTRON_RENDERER_URL ? new URL(process.env.ELECTRON_RENDERER_URL) : undefined
  const allowed =
    dev && ['localhost', '127.0.0.1', '[::1]'].includes(dev.hostname) && ['http:', 'https:'].includes(dev.protocol)
      ? dev
      : pathToFileURL(renderer)
  const revoke = () => service.revoke()
  const timer = setInterval(() => service.sweep(), 30000)
  timer.unref()
  app.once('before-quit', () => {
    clearInterval(timer)
    revoke()
  })
  const bound = new WeakSet<Electron.WebContents>()
  ipcMain.handle('paper:v1', async (event, input) => {
    const sender = event.sender
    const context = () => {
      const win = window()
      if (
        !win ||
        win.isDestroyed() ||
        sender.isDestroyed() ||
        sender !== win.webContents ||
        event.senderFrame !== sender.mainFrame
      )
        return
      const url = new URL(sender.mainFrame.url)
      url.hash = ''
      if (url.href !== allowed.href) return
      return hash(workspace()) + ':' + sender.id
    }
    if (context() && !bound.has(sender)) {
      bound.add(sender)
      sender.on('did-start-navigation', (_event, _url, inPlace, main) => {
        if (main && !inPlace) revoke()
      })
      sender.on('render-process-gone', revoke)
      sender.once('destroyed', revoke)
      window()?.on('close', revoke)
    }
    return service.invoke(input, context, (p) => {
      if (context()) sender.send('paper:v1:progress', p)
    })
  })
  return revoke
}
