/**
 * 资料库 IPC 注册:全部走 `library:*` 通道 + {ok,result}/{ok,error{status,message}} 信封
 * (对齐 memory:* 的包装方式,preload 用 encodeLibraryApiError 还原 status)。
 * renderer 只接触相对路径;导入/导出涉及的系统对话框与绝对路径都留在主进程。
 */
import { dialog, ipcMain, shell, BrowserWindow } from 'electron'
import { LibraryApiError, LibraryService } from './LibraryService'

type Params = Record<string, unknown> | undefined

export function registerLibraryIpc(getMainWindow: () => BrowserWindow | null, service: LibraryService) {
  const handle = (method: string, fn: (params: Params) => Promise<unknown>) => {
    ipcMain.handle(`library:${method}`, async (_, params: Params) => {
      try {
        return { ok: true, result: await fn(params) }
      } catch (error) {
        const e = error as Error & { status?: number }
        if (e instanceof LibraryApiError || e.status !== undefined) {
          return { ok: false, error: { status: e.status ?? 500, message: e.message } }
        }
        // 原生异常(errno 消息常含绝对路径)不透给 renderer:归一文案,细节留主进程日志
        console.error(`[libraryIpc] ${method} failed:`, error)
        return { ok: false, error: { status: 500, message: '操作失败,请查看主进程日志' } }
      }
    })
  }

  handle('list', p => service.list(typeof p?.dir === 'string' ? p.dir : ''))
  handle('create-folder', p => service.createFolder(String(p?.dir ?? ''), String(p?.name ?? '')))
  handle('create-file', p => service.createFile(String(p?.dir ?? ''), String(p?.name ?? ''), p?.kind as never))
  handle('read', p => service.read(String(p?.path ?? '')))
  handle('write', p => service.write(p as never))
  handle('rename', p => service.rename(String(p?.path ?? ''), String(p?.newName ?? '')))
  handle('move', p => service.move(String(p?.path ?? ''), String(p?.toDir ?? '')))
  handle('abs-path', p => service.absolutePath(String(p?.path ?? '')))

  // 删除:优先进系统回收站(可恢复)。回收站不可用(网络盘/权限)时不静默回落
  // 永久删除——抛 503 让 renderer 二次确认后以 { permanent: true } 显式重试,
  // 与确认文案"可在回收站找回"的承诺保持一致。
  handle('delete', async p => {
    const rel = String(p?.path ?? '')
    const abs = await service.absolutePath(rel)
    if (p?.permanent === true) {
      await service.deleteEntry(rel)
      return { deleted: true, permanent: true }
    }
    try {
      await shell.trashItem(abs)
    } catch {
      throw new LibraryApiError(503, '系统回收站不可用,无法安全删除')
    }
    return { deleted: true, trashed: true }
  })

  // 导入:主进程弹多选文件框,复制进指定资料库文件夹;取消返回空结果
  handle('import', async p => {
    const dir = typeof p?.dir === 'string' ? p.dir : ''
    const win = getMainWindow()
    const opts = {
      title: '导入文件到资料库',
      properties: ['openFile' as const, 'multiSelections' as const],
      filters: [{ name: '所有文件', extensions: ['*'] }]
    }
    const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (result.canceled || result.filePaths.length === 0) return { imported: [], skipped: [] }
    return service.importFiles(dir, result.filePaths)
  })

  // 在系统文件管理器中显示
  handle('reveal', async p => {
    const abs = await service.absolutePath(String(p?.path ?? ''))
    shell.showItemInFolder(abs)
    return { revealed: true }
  })
}
