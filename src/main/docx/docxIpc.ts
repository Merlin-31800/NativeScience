// Native Science DW-001 · 2026-12-19. DOCX ownership and guarded IPC.
import {
  app,
  dialog,
  ipcMain,
  BrowserWindow,
  nativeImage,
  clipboard,
  type IpcMainInvokeEvent,
} from 'electron'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { currentDocPasswordIntentRevision, discardDocPasswordIntents } from './docx-encryption'
import { buildBlankDocx } from '../../packages/docx-engine'
import { zipSavePayload, type ZipSavePayload } from './docs-zip-save'
import { installDocsBridge, notifyDocsSavedByEditor, notifyWordFileChanged } from './docsBridge'
import { recordRecentFile, getRecentFiles } from './docx-recent'
import { DocxStorage, storageError, type Scope } from './storage'
import {
  DOCX_WRITING_CHANNELS as channels,
  type DocRequest,
  type SaveRequest,
} from '../../shared/docxWriting'
import { key, fail } from './atomic-write'

export interface OpenFileResult {
  path: string
  name: string
  data: ArrayBuffer
  hash: string
  encrypted?: boolean
}

export interface OpenFileNeedsPassword {
  needsPassword: true
  path: string
  name: string
}

export type OpenDocxResult = OpenFileResult | OpenFileNeedsPassword | null

let store: DocxStorage
export async function validateWritingRequest(
  wcId: number,
  q: DocRequest,
): Promise<{ ok: boolean; code?: string }> {
  if (!store) return { ok: false, code: 'NO_OWNER' }
  return store.activate(wcId, { ...q, action: 'validate' })
}
export function writingRecentFiles(wc: number): string[] {
  return (
    store?.recent(
      wc,
      getRecentFiles().map((e) => e.path),
    ) ?? []
  )
}
export function writingMenuState(
  wc: number,
  q: DocRequest | null,
): { onDisk: boolean; readOnly: boolean } | null {
  return store?.menu(wc, q) ?? null
}
// Main process only. Keep the verified active lease lookup synchronous.
export function writingDocumentPath(wcId: number, q: DocRequest): string | null {
  if (!store?.menu(wcId, q)?.onDisk) return null
  const doc = store.get(wcId)
  return doc && doc.expires > Date.now() ? doc.path : null
}
const transitions = new WeakMap<BrowserWindow, Promise<boolean>>()
const tabPrompts = new WeakSet<BrowserWindow>()
const watched = new WeakSet<BrowserWindow>()
function closeRequest(win: BrowserWindow, save: boolean): Promise<unknown> {
  const nonce = randomUUID()
  const reply = save ? 'docs:close-save-result' : 'docs:close-check-result'
  const wc = win.webContents
  return new Promise((resolve) => {
    const finish = (value?: unknown) => {
      clearTimeout(timer)
      ipcMain.off(reply, listener)
      wc.off('destroyed', finish)
      resolve(value)
    }
    const listener = (e: Electron.IpcMainEvent, value: unknown, id: unknown) => {
      if (id === nonce && e.sender === wc && e.senderFrame === wc.mainFrame) finish(value)
    }
    const timer = setTimeout(() => finish(), save ? 120000 : 8000)
    ipcMain.on(reply, listener)
    wc.once('destroyed', finish)
    try {
      wc.send(save ? 'docs:close-save-request' : 'docs:close-check', nonce)
    } catch {
      finish()
    }
  })
}
async function confirmTransition(win: BrowserWindow) {
  const wc = win.webContents.id
  const doc = store?.get(wc)
  if (!doc) return true
  const valid = () => !win.isDestroyed() && store.get(wc) === doc && !store.busy(wc) && !doc.unknown
  const check = async () => (await closeRequest(win, false)) as { dirty?: boolean } | undefined
  const state = await check()
  if (typeof state?.dirty !== 'boolean' || !valid()) return false
  if (state.dirty) {
    const choice = await dialog.showMessageBox(win, {
      type: 'warning',
      message: '文档尚未保存',
      buttons: ['保存', '返回编辑', '放弃修改'],
      cancelId: 1,
      defaultId: 0,
    })
    if (!valid() || choice.response === 1) return false
    if (choice.response === 0) {
      if ((await closeRequest(win, true)) !== true || !valid() || (await check())?.dirty !== false)
        return false
    } else if (choice.response === 2) {
      const discarded = await store.recovery(wc, {
        requestId: randomUUID(),
        grantId: doc.grantId,
        ref: doc.ref,
        action: 'discard',
      })
      if (!discarded.ok) return false
    } else return false
  }
  if (!valid()) return false
  store.forget(wc)
  win.webContents.send('docs:teardown')
  return true
}
export function guardDocxTransition(win: BrowserWindow): Promise<boolean> {
  if (!win || win.isDestroyed()) return Promise.resolve(true)
  if (tabPrompts.has(win)) return Promise.resolve(false)
  const prior = transitions.get(win)
  if (prior) return prior
  const check = confirmTransition(win)
    .catch(() => false)
    .finally(() => transitions.delete(win))
  transitions.set(win, check)
  return check
}

export function registerDocxIpc(
  getMainWindow: () => BrowserWindow | null,
  getScope: () => Scope = () => ({ workspaceId: '', root: '' }),
  hasSession?: (id: string) => Promise<boolean>,
) {
  function sender(event: IpcMainInvokeEvent) {
    const win = getMainWindow()
    if (
      !win ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    )
      fail('GRANT_DENIED')
    return event.sender.id
  }
  async function pick(wc: number, name?: string) {
    const win = getMainWindow()
    if (!win || win.webContents.id !== wc) fail('GRANT_DENIED')
    const filters = [{ name: 'Word', extensions: ['docx'] }]
    if (name) {
      const res = await dialog.showSaveDialog(win, {
        title: '另存为 Word 文档',
        defaultPath: basename(name),
        filters,
      })
      return res.canceled ? null : (res.filePath ?? null)
    }
    const res = await dialog.showOpenDialog(win, {
      title: '打开 Word 文档',
      filters,
      properties: ['openFile'],
    })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  }
  store = new DocxStorage({
    scope: getScope,
    hasSession,
    library: join(app.getPath('userData'), 'library'),
    recovery: join(app.getPath('userData'), 'docx-recovery-v1'),
    directory: async (wc) => {
      const win = getMainWindow()
      if (!win || win.webContents.id !== wc) fail('GRANT_DENIED')
      const selection = await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      return selection.canceled ? null : (selection.filePaths[0] ?? null)
    },
    relocated: (oldPath, newPath) => {
      recordRecentFile(newPath)
      getMainWindow()?.webContents.send('docs:renamed', { oldPath, newPath })
    },
    owns: (wc) => getMainWindow()?.webContents.id === wc,
    pick,
    saved: (path, source) => {
      if (source === 'editor') {
        recordRecentFile(path)
        notifyDocsSavedByEditor(path)
      } else notifyWordFileChanged(path)
    },
  })
  installDocsBridge(getMainWindow, store)
  function watch(win: BrowserWindow) {
    if (watched.has(win)) return
    watched.add(win)
    const wc = win.webContents.id
    win.webContents.once('destroyed', () => store.forget(wc))
    win.webContents.on('did-start-navigation', (_e, _url, inPlace, main) => {
      if (main && !inPlace) store.forget(wc)
    })
    win.on('close', (event) => {
      if (event.defaultPrevented || win !== getMainWindow() || !store.get(wc)) return
      event.preventDefault()
      if (!transitions.has(win))
        void guardDocxTransition(win).then((ok) => {
          if (ok && !win.isDestroyed()) win.close()
        })
    })
  }
  app.on('browser-window-created', (_event, win) =>
    queueMicrotask(() => {
      if (!win.isDestroyed() && win === getMainWindow()) watch(win)
    }),
  )
  const initial = getMainWindow()
  if (initial) watch(initial)
  ipcMain.handle(channels.unlock, (e, q) => store.unlock(sender(e), q))
  ipcMain.handle(channels.bindSession, (e, q) => store.bindSession(sender(e), q))
  ipcMain.handle(channels.open, (e, q) => store.open(sender(e), q))
  ipcMain.handle(channels.relocate, (e, q) => store.relocate(sender(e), q))
  ipcMain.handle(channels.save, (e, q) => store.save(sender(e), q))
  ipcMain.handle(channels.status, (e, q) => store.status(sender(e), q))
  ipcMain.handle(channels.recovery, (e, q) => store.recovery(sender(e), q))
  // GenOffice Docs 0688a850 performDocsClose (Apache-2.0, Mainfunc).
  // A tab prompt only returns the decision. A terminal docs:teardown here
  // would disable the editor shared by the remaining tabs.
  ipcMain.handle(channels.confirmClose, async (e, q: DocRequest) => {
    const wc = sender(e)
    const win = getMainWindow()
    if (!win || !q || transitions.has(win) || tabPrompts.has(win) || !store.menu(wc, q)) return 'cancel'
    tabPrompts.add(win)
    try {
      const zh = app.getLocale().startsWith('zh')
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        message: zh ? '此文档有未保存的更改。' : 'This document has unsaved changes.',
        detail: zh ? '关闭前是否保存？' : 'Do you want to save them before closing?',
        buttons: zh ? ['保存', '不保存', '取消'] : ['Save', "Don't Save", 'Cancel'],
        cancelId: 2,
        defaultId: 0,
        noLink: true,
      })
      if (win !== getMainWindow() || win.isDestroyed() || !store.menu(wc, q)) return 'cancel'
      return response === 0 ? 'save' : response === 1 ? 'discard' : 'cancel'
    } finally {
      tabPrompts.delete(win)
    }
  })
  ipcMain.handle(channels.activate, async (e, q) => {
    const wc = sender(e)
    const result = await store.activate(wc, q)
    if (result.ok && q.action === 'activate') {
      const lease = store.get(wc)
      if (!lease || lease.grantId !== q.grantId) return { ok: false, code: 'WRONG_DOCUMENT' }
      if (lease.path && !result.rebound) recordRecentFile(lease.path)
      return { ok: true, expiresAt: lease.expires }
    }
    return result
  })
  const legacyOpen = async (wc: number, path?: string, password?: string) => {
    const r =
      password !== undefined
        ? await store.legacyPassword(wc, path ?? '', password)
        : await store.open(
            wc,
            {
              requestId: randomUUID(),
              mode: path ? 'path' : 'pick',
              workspaceId: getScope().workspaceId,
              sessionId: null,
              path,
            },
            true,
          )
    if (!r.ok) {
      const file = store.passwordPath(wc)
      if (r.code === 'NEEDS_PASSWORD' && file)
        return { needsPassword: true, path: file, name: basename(file) }
      return null
    }
    return { ...r, hash: r.ref.diskHash }
  }
  ipcMain.handle('docs:open', (e) => legacyOpen(sender(e)))
  ipcMain.handle('docs:open-path', (e, path) => legacyOpen(sender(e), path))
  ipcMain.handle('docs:pick-docx-path', async (e) => {
    const wc = sender(e),
      path = await pick(wc)
    if (path) store.allowPick(wc, path)
    return path
  })
  ipcMain.handle('docs:open-decrypt', async (e, path, pwd) => {
    const result = await legacyOpen(sender(e), path, pwd)
    return result && 'data' in result
      ? { ok: true, result }
      : { ok: false, reason: 'wrong-password' }
  })
  ipcMain.handle('docs:create-blank', async (e) => {
    sender(e)
    return Uint8Array.from(await buildBlankDocx()).buffer
  })
  ipcMain.handle('docs:zip-save', (e, p: ZipSavePayload) => {
    sender(e)
    return zipSavePayload(p)
  })
  ipcMain.handle('docs:set-password', (e, path, pwd) => store.setPassword(sender(e), path, pwd))
  ipcMain.handle('docs:password-intent-revision', (e) => {
    sender(e)
    return currentDocPasswordIntentRevision()
  })
  ipcMain.handle('docs:discard-password-intents', (e, rev) => {
    const wc = sender(e)
    if (!Number.isSafeInteger(rev) || rev < 0 || rev > currentDocPasswordIntentRevision())
      return { ok: false }
    if (!store.get(wc)) discardDocPasswordIntents(wc, rev)
    return { ok: true }
  })
  function bound(wc: number, path: string | null): DocRequest {
    const d = store.get(wc)
    if (!d || (d.path && path ? key(d.path) !== key(path) : d.path !== path)) fail('WRONG_DOCUMENT')
    return { requestId: randomUUID(), grantId: d.grantId, ref: { ...d.ref } }
  }
  ipcMain.handle('docs:write-recovery', (e, path, data) => {
    const wc = sender(e)
    return store.recovery(wc, { ...bound(wc, path), action: 'write', data })
  })
  const legacySave = async (
    wc: number,
    path: string | null,
    data: ArrayBuffer,
    mode: SaveRequest['mode'],
    name?: string,
  ) => {
    try {
      const q = bound(wc, path),
        r = q.ref
      const result = await store.save(wc, {
        ...q,
        mode,
        data,
        expectedDiskHash: r.diskHash,
        expectedRevision: r.revision,
        expectedSideRevision: r.sideRevision,
        defaultName: name ?? basename(path ?? 'Document.docx'),
      })
      return result.ok
        ? { ...result, path: result.commit.path }
        : { ...result, error: 'code' in result ? result.code : 'INCOMPLETE' }
    } catch (e) {
      return { ok: false, error: storageError(e) }
    }
  }
  ipcMain.handle('docs:save', (e, path, data, auto) =>
    legacySave(sender(e), path, data, auto ? 'auto' : 'save'),
  )
  ipcMain.handle('docs:save-as', (e, name, data, source) =>
    legacySave(sender(e), source ?? null, data, 'saveAs', name),
  )
  ipcMain.handle('docs:save-to', (e, path, data, overwrite) =>
    overwrite === true
      ? legacySave(sender(e), path, data, 'save')
      : { ok: false, error: 'TARGET_EXISTS' },
  )
  ipcMain.handle('docs:save-new', async (e, name, data) => {
    try {
      return await store.exportCopy(sender(e), name, data)
    } catch (err) {
      return { ok: false, error: storageError(err) }
    }
  })
  // 7. Pick local image
  ipcMain.handle(
    'docs:pick-image',
    async (): Promise<{ base64: string; mime: string; name: string } | null> => {
      const win = getMainWindow()
      const opts = {
        title: '插入图片',
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }],
        properties: ['openFile' as const],
      }
      const result = win
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts)
      if (result.canceled || result.filePaths.length === 0) return null
      const filePath = result.filePaths[0]
      const buf = await readFile(filePath)
      const ext = filePath.split('.').pop()?.toLowerCase() || 'png'
      const mime =
        ext === 'jpg' || ext === 'jpeg'
          ? 'image/jpeg'
          : ext === 'gif'
            ? 'image/gif'
            : ext === 'svg'
              ? 'image/svg+xml'
              : 'image/png'
      return {
        base64: buf.toString('base64'),
        mime,
        name: basename(filePath),
      }
    },
  )

  // 8. Copy image to clipboard
  ipcMain.handle(
    'docs:copy-image-to-clipboard',
    async (_event, dataUrl: unknown): Promise<boolean> => {
      if (typeof dataUrl !== 'string') return false
      try {
        if (dataUrl.startsWith('data:image/')) {
          const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
          const image = nativeImage.createFromBuffer(bytes)
          if (image.isEmpty()) return false
          clipboard.writeImage(image)
          return true
        }
        return false
      } catch {
        return false
      }
    },
  )

  // 9. Export to PDF
  const TWIPS_PER_INCH = 1440
  ipcMain.handle(
    'docs:export-pdf',
    async (
      event,
      defaultName: string,
      pageWidthTwips: number,
      pageHeightTwips: number,
      outPath?: string,
      scale?: number,
    ): Promise<{ ok: boolean; path?: string; error?: string }> => {
      const win = getMainWindow()
      let filePath = outPath ?? null
      if (!filePath) {
        const opts = {
          title: '导出为 PDF',
          defaultPath: (defaultName || 'Document.docx').replace(/\.docx$/i, '') + '.pdf',
          filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
        }
        const result = win
          ? await dialog.showSaveDialog(win, opts)
          : await dialog.showSaveDialog(opts)
        if (result.canceled || !result.filePath) return { ok: false }
        filePath = result.filePath
      }
      try {
        const data = await event.sender.printToPDF({
          printBackground: true,
          pageSize: {
            width: (pageWidthTwips || 11906) / TWIPS_PER_INCH,
            height: (pageHeightTwips || 16838) / TWIPS_PER_INCH,
          },
          margins: { marginType: 'none', top: 0, bottom: 0, left: 0, right: 0 } as any,
          scale: scale && scale > 0 ? scale : 1,
        })
        if (!/\.pdf$/i.test(filePath)) fail('GRANT_DENIED')
        await writeFile(filePath, data)
        return { ok: true, path: filePath }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err), path: filePath }
      }
    },
  )

  // 10. Export to clean HTML
  ipcMain.handle(
    'docs:export-html',
    async (
      _event,
      defaultName: string,
      html: string,
      outPath?: string,
    ): Promise<{ ok: boolean; path?: string; error?: string }> => {
      if (typeof html !== 'string' || !html) return { ok: false, error: 'empty document' }
      const win = getMainWindow()
      let filePath = outPath ?? null
      if (!filePath) {
        const opts = {
          title: '导出为 HTML',
          defaultPath: (defaultName || 'Document.docx').replace(/\.docx$/i, '') + '.html',
          filters: [{ name: 'HTML Document', extensions: ['html'] }],
        }
        const result = win
          ? await dialog.showSaveDialog(win, opts)
          : await dialog.showSaveDialog(opts)
        if (result.canceled || !result.filePath) return { ok: false }
        filePath = result.filePath
      }
      try {
        if (!/\.html?$/i.test(filePath)) fail('GRANT_DENIED')
        await writeFile(filePath, html, 'utf8')
        return { ok: true, path: filePath }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err), path: filePath }
      }
    },
  )

  // 11. Print document
  ipcMain.handle(
    'docs:print',
    async (event, scale?: number): Promise<{ ok: boolean; error?: string }> => {
      return new Promise<{ ok: boolean; error?: string }>((resolve) => {
        event.sender.print(
          {
            margins: { marginType: 'none' } as any,
            scaleFactor: scale && scale > 0 && scale !== 1 ? Math.round(scale * 100) : undefined,
          },
          (success, failureReason) => {
            resolve({
              ok: success,
              ...(failureReason && !/cancel/i.test(failureReason) ? { error: failureReason } : {}),
            })
          },
        )
      })
    },
  )

  // 12. Recent documents list
  ipcMain.handle('docs:get-recent', async (e) => {
    return writingRecentFiles(sender(e))
  })
}

export { recordRecentFile, getRecentFiles } from './docx-recent'
