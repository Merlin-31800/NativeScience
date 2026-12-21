import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SourceCopy, SourceSave, SourceTarget } from '../../shared/sourceFiles'
import type { RemoteFileListInput } from '../../shared/remoteFiles'
import { SourceFileService, sourceError } from './sourceFileService'
import { z } from 'zod'
import { gitDiffSchema, gitStatusSchema } from '../../shared/remoteGit'
import { WorkspaceGitService } from '../remote/WorkspaceGitService'
import { gitMutationSchema } from '../../shared/gitMutation'
import { GitMutationService } from './gitMutationService'

const comparison = {
  workspaceId:z.string().min(1).max(200).optional(),
  mode:z.enum(['uncommitted','base','all']),
  base:z.string().max(250).optional()
}
const statusSchema = gitStatusSchema.extend(comparison)
const diffSchema = gitDiffSchema.extend(comparison)

/** Main-window IPC only. These methods are deliberately absent from Host RPC and RemoteClient. */
export function registerSourceFileIpc(main: () => BrowserWindow | null, active: () => string, activeId: () => string | undefined = () => undefined) {
  const files = new SourceFileService(active)
  const trusted = (event: IpcMainInvokeEvent) => {
    const owner = main()
    if (!owner || owner.isDestroyed() || event.sender !== owner.webContents ||
        !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false
    const expected = process.env.ELECTRON_RENDERER_URL || pathToFileURL(join(import.meta.dirname, '../renderer/index.html')).href
    const url = new URL(event.senderFrame.url)
    return url.protocol === 'file:'
      ? url.href.split(/[?#]/)[0] === expected
      : !!process.env.ELECTRON_RENDERER_URL && url.origin === new URL(expected).origin
  }
  const handle = <T>(name: string, fn: (input: T, event: IpcMainInvokeEvent) => Promise<unknown>) => {
    ipcMain.handle('source-file:' + name, async (event, input: T) => {
      try {
        if (!trusted(event)) return { ok: false, error: 'FORBIDDEN' }
        const value = await fn(input, event)
        return { ok: true, value }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (name.startsWith('git-') && code && /^(?:NOT_REPOSITORY|GIT_[A-Z_]+|INVALID_BASE|NO_BASE|BASE_NOT_FOUND)$/.test(code)) {
          return { ok: false, error: code }
        }
        return { ok: false, error: sourceError(error) }
      }
    })
  }
  handle('list', (input: RemoteFileListInput) => files.list(input))
  handle('read', (input: SourceTarget) => files.read(input))
  handle('save', (input: SourceSave) => files.save(input))
  handle('copy', (input: SourceCopy) => files.copy(input))

  const git = new WorkspaceGitService()
  const writer = new GitMutationService()
  handle('git-mutate', async (input, event) => {
    const scope = gitMutationSchema.parse(input)
    const verify = () => {
      if (!trusted(event) || scope.workspace !== active() || scope.workspaceId !== activeId()) {
        throw Object.assign(new Error('Workspace selection changed'), {code:'FORBIDDEN'})
      }
    }
    verify()
    return writer.mutate(scope, verify)
  })
  const scopedQuery = async (scope: {workspace:string; workspaceId?:string}, query:()=>Promise<unknown>) => {
    const check = () => {
      if (scope.workspace !== active() || scope.workspaceId !== activeId()) {
        throw Object.assign(new Error('Workspace selection changed'), {code:'FORBIDDEN'})
      }
    }
    check()
    const result = await query()
    check()
    return result
  }
  handle('git-status', async input => {
    const scope = statusSchema.parse(input)
    const {workspace,mode,base} = scope
    return scopedQuery(scope,()=>git.desktopStatus({workspace},mode,base))
  })
  handle('git-diff', async input => {
    const scope = diffSchema.parse(input)
    const {workspace,path,area,version,mode,base} = scope
    return scopedQuery(scope,()=>git.desktopDiff({workspace,path,area,version},mode,base))
  })

  let current: { id: string; close(): void } | undefined
  handle('unwatch', async (id: string) => {
    if (current?.id === id) current.close()
  })
  handle('watch', async ({ id, target }: { id: string; target: SourceTarget }, event) => {
    current?.close()
    let watcher: FSWatcher | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const sender = event.sender
    const onNavigate = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) close()
    }
    const close = () => {
      if (current?.close === close) current = undefined
      sender.removeListener('destroyed', close)
      sender.removeListener('did-start-navigation', onNavigate)
      sender.removeListener('render-process-gone', close)
      clearTimeout(timer)
      watcher?.close()
    }
    current = { id, close }
    sender.once('destroyed', close)
    sender.on('did-start-navigation', onNavigate)
    sender.once('render-process-gone', close)
    try {
      const directory = await files.directory(target)
      if (current?.close !== close) return
      const notify = () => {
        if (active() !== target.workspace || sender.isDestroyed()) return close()
        sender.send('source-file:changed', id)
      }
      watcher = watch(directory, { persistent: false }, () => {
        clearTimeout(timer)
        timer = setTimeout(notify, 160)
      })
      watcher.on('error', () => { notify(); close() })
    } catch (error) {
      close()
      throw error
    }
  })
}
