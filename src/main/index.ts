import { normalizeDesktopConfig, modelOptions } from '../shared/modelSettings'
import { assertBrowserModelSupported, providerForSwitch } from './host/desktopProviderRoute'
import { app, shell, BrowserWindow, ipcMain, dialog, Menu, session, Tray, nativeImage, Notification } from 'electron'
import { RemoteService } from './remote/RemoteService'
import { registerRemoteIPC } from './remote/registerRemote'
declare const __NEXUS_CONTROL_ORIGIN__: string
import { basename, extname, join } from 'path'
import { randomUUID } from 'crypto'
import { homedir } from 'node:os'
import fs from 'fs/promises'
import { existsSync } from 'fs'
import { SendRateMeter } from './agent/utils/sendRateMeter'
import { installTerminalBridge, hasActiveTerminalForPath } from './terminal/shellService'
import { registerSourceFileIpc } from './workspaces/sourceFileIpc'
import { changesWorkspaceAccess, serializeWorkspaceOps } from './workspaces/routing'
import { workspaceActionSchema, type WorkspaceCatalog } from '../shared/workspaceCatalog'
import { ProviderConfig, FileTreeNode, PermissionMode, CronRun, MailerConfig, ApprovalVerdict } from '../shared/types'
import { logger } from './utils/logger'
import { registerDocxIpc, guardDocxTransition, validateWritingRequest, writingMenuState, writingRecentFiles, writingDocumentPath } from './docx/docxIpc'
import { DOCX_WRITING_CHANNELS, type WritingMenuCommand, type WritingMenuRequest, type WritingTurn } from '../shared/docxWriting'
import { registerDocxWritingModel } from './docxWritingModel'
import { installNavigationGuard } from '@genoffice/electron-utils'
import { resolveWithinWorkspace } from './utils/workspacePath'
import { LibraryService } from './library/LibraryService'
import { registerPaperIPC } from './paperReader/ipc'
import { registerLibraryIpc } from './library/libraryIpc'
import { AgentHostClient } from './host/AgentHostClient'
import { BrowserHost } from './browser/BrowserHost'
import { BrowserCache } from './browser/browserCache'
import { SidecarClient, resolveSidecarCommand } from './browser/SidecarClient'
import { loadCrons, cronScope, type CronEntry } from './agent/tools/cronTools'
import { loadRuns } from './agent/tools/cronRuns'
import { loadMailConfig, saveMailConfig, sendCronRunEmail, sendTestEmail } from './notifications/mailer'
import { loadImageAttachment } from './host/imageAttachmentUtils'
import { splitDataUrl } from './agent/providers/LLMProvider'
import { createArtifactMarketService } from './artifactMarket/marketService'
import { bundledSeed } from './artifactMarket/seed'

// ESM 主进程（package type: module）没有 __dirname；electron-vite 构建产物不注入 shim
const __dirname = import.meta.dirname

// E2E 隔离:GUI 测试传入独立 userData,避免污染真实用户数据/布局
if (process.env.NEXUS_TEST_USERDATA) {
  app.setPath('userData', process.env.NEXUS_TEST_USERDATA)
}
const background = process.argv.includes('--native-science-background')
// The process singleton is scoped to this profile. A later launch only brings
// back its window and never supplies a replacement root or remote credentials.
if (!app.requestSingleInstanceLock({ background })) app.exit(0)
app.disableHardwareAcceleration()
// Windows 通知身份：缺失时 toast 显示通用名且难以关联动作按钮
if (process.platform === 'win32') app.setAppUserModelId('ai.nexus.agent')
app.commandLine.appendSwitch('no-sandbox')
app.commandLine.appendSwitch('disable-gpu')
// 注:disable-software-rasterizer / disable-gpu-compositing 与 disable-gpu 并存是矛盾配置
// (GPU 与软件光栅同时被禁,选区高亮等绘制层在部分机器上可能不渲染),已移除

process.on('uncaughtException', (err: any) => {
  if (err?.code === 'EPIPE' || err?.message?.includes('EPIPE')) return
  try {
    console.error('[CRITICAL UNCAUGHT EXCEPTION]', err)
    logger.error('MainProcess', 'CRITICAL UNCAUGHT EXCEPTION', err)
  } catch {}
})
process.on('unhandledRejection', (reason: any) => {
  if (reason?.code === 'EPIPE' || reason?.message?.includes('EPIPE')) return
  try {
    console.error('[CRITICAL UNHANDLED REJECTION]', reason)
    logger.error('MainProcess', 'CRITICAL UNHANDLED REJECTION', reason)
  } catch {}
})
let mainWindow: BrowserWindow | null = null
let currentWorkspace: string = process.cwd()
let currentWorkspaceId: string | undefined
let fallbackWorkspace = currentWorkspace
let activationRevision = 0
let revokeWriting: (() => void) | undefined

// The window may switch away and back during the host round trip. Never
// validate against a new selection, or read a transcript just to find its owner.
async function hasWritingSession(id: string): Promise<boolean> {
  const revision = activationRevision
  const workspaceId = currentWorkspaceId
  const root = currentWorkspace
  if (!workspaceId || !id || quitting) return false
  await agentHost.ensureStarted()
  const catalog = await agentHost.call<WorkspaceCatalog>('workspace.catalog')
  if (revision !== activationRevision || workspaceId !== currentWorkspaceId ||
      root !== currentWorkspace || quitting ||
      !Object.hasOwn(catalog.sessionWorkspaces, id) ||
      catalog.sessionWorkspaces[id] !== workspaceId) return false
  const space = catalog.workspaces.find(w => w.id === workspaceId)
  return !!space && space.path === root && space.archivedAt == null &&
    catalog.projects.some(p => p.id === space.projectId && p.archivedAt == null)
}

let agentHost: AgentHostClient
let browserHost: BrowserHost | undefined
let browserHostError: string | undefined
let browserCache: BrowserCache | undefined
let browserModelOverride: string | undefined
let browserModelExplicit = false
let remoteService: RemoteService | undefined
let remoteUnavailable: string | undefined
let remoteTray: Tray | undefined
let quitting = false
let transitionPending = false

// Share a single outstanding document check across the tray, reload and quit.
// Do not tear down the hosts until the window has actually closed.
async function requestTransition(action: 'quit' | 'reload' | 'hardReload') {
  if (transitionPending || quitting) return
  const win = mainWindow
  if (!win || win.isDestroyed()) {
    if (action === 'quit') app.quit()
    return
  }
  transitionPending = true
  try {
    if (!(await guardDocxTransition(win)) || win !== mainWindow || win.isDestroyed()) return
    revokeWriting?.()
    if (action === 'quit') {
      quitting = true
      win.once('closed', () => { if (!shutdownStarted) app.quit() })
      win.close()
    } else if (action === 'hardReload') {
      win.webContents.reloadIgnoringCache()
    } else {
      win.webContents.reload()
    }
  } catch {
    quitting = false
    logger.error('MainProcess', 'Document transition failed')
  } finally {
    transitionPending = false
  }
}
let desktopReady = false
let openRequested = !background
// A per-document popup keeps the custom desktop title bar and other panes intact.
function registerWritingMenu(): void {
  let lastPopup = 0
  ipcMain.handle(DOCX_WRITING_CHANNELS.menu, (event, input: WritingMenuRequest) => {
    const win = mainWindow
    const frame = event.senderFrame
    const revision = activationRevision
    const denied = { ok: false, code: 'GRANT_DENIED' }
    if (!win || !frame || !input || !['file', 'edit'].includes(input.section) ||
        typeof input.dirty !== 'boolean' || typeof input.canSelectData !== 'boolean' ||
        (input.readOnlyRecommended !== undefined && typeof input.readOnlyRecommended !== 'boolean') ||
        !(input.doc === null || (input.doc && typeof input.doc === 'object'))) return denied
    const current = () => {
      if (quitting || transitionPending || revision !== activationRevision || win !== mainWindow ||
          win.isDestroyed() || event.sender !== win.webContents || frame !== win.webContents.mainFrame) return null
      return writingMenuState(win.webContents.id, input.doc)
    }
    const state = current()
    if (!state) return denied
    const popup = ++lastPopup
    function item(command: WritingMenuCommand, label: string, available: boolean, path?: string) {
      return {
        label, enabled: available,
        click() {
          if (!available || popup !== lastPopup) return
          ++lastPopup
          const next = current()
          if (!next || next.onDisk !== state?.onDisk || next.readOnly !== state?.readOnly) return
          if (command === 'open-path') {
            if (path && writingRecentFiles(event.sender.id).includes(path)) {
              event.sender.send('menu:command', command, path)
            }
          } else event.sender.send('menu:command', command)
        }
      }
    }
    const editable = input.doc !== null && !state.readOnly
    const movable = editable && state.onDisk && !input.dirty
    // List only authorized history. Do not probe file existence while opening a menu.
    const recent = input.section === 'file' ? writingRecentFiles(event.sender.id).slice(0, 10) : []
    const entries = input.section === 'file' ? [
      item('new', '新建', true),
      item('file-new-from-template', '根据模板新建…', true),
      item('open', '打开…', true),
      { label: '打开最近使用的文档', submenu: [
        ...(recent.length ? recent.map(path => ({
          ...item('open-path', basename(path).replaceAll('&', '&&'), true, path),
          sublabel: path, toolTip: path
        })) : [{ label: '没有最近使用的文档', enabled: false }]),
        { type: 'separator' as const },
        item('open', '更多…', true)
      ] },
      { type: 'separator' as const },
      item('file-close', '关闭', input.doc !== null),
      item('save', '保存', editable),
      item('save-as', '另存为…', editable),
      item('file-move', '移动…', movable),
      item('file-rename', '重命名…', movable),
      { ...item('file-always-read-only', '始终以只读方式打开', editable),
        type: 'checkbox' as const, checked: input.doc !== null && input.readOnlyRecommended === true },
      item('file-reduce-size', '减小文件大小…', editable),
      item('file-properties', '属性…', input.doc !== null)
    ] : [item('edit-select-data', '选择数据…', editable && input.canSelectData)]
    Menu.buildFromTemplate(entries).popup({ window: win })
    return { ok: true }
  })
}

function showDesktop(): void {
  openRequested = true
  if (!desktopReady || quitting) return
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    if (background && !browserHost) void startBrowserHostSafely()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}
app.on('second-instance', (_, _argv, _dir, data) => {
  if (!(data as {background?: boolean})?.background) showDesktop()
})
function updateRemoteTray(): void {
  const enabled = background || remoteService?.status().enabled
  if (enabled && !remoteTray) {
    const icon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==').resize({ width: 16, height: 16 })
    remoteTray = new Tray(icon)
    const t = (key:'Show Native Science'|'Quit Native Science') => app.getLocale().startsWith('zh')
      ? ({'Show Native Science':'打开 Native Science','Quit Native Science':'退出 Native Science'})[key] : key
    remoteTray.setToolTip('Native Science')
    remoteTray.setContextMenu(Menu.buildFromTemplate([{ label:t('Show Native Science'), click: showDesktop }, { label:t('Quit Native Science'), click: () => { void requestTransition('quit') } }]))
    remoteTray.on('double-click', showDesktop)
  } else if (!enabled && remoteTray) { remoteTray.destroy(); remoteTray = undefined }
}
const sendMeter = new SendRateMeter()

// Default configuration path
const configPath = join(app.getPath('userData'), 'agent-config.json')
const browserModelPath = join(app.getPath('userData'), 'browser-model.txt')

async function loadConfig(): Promise<ProviderConfig> {
  let config: ProviderConfig
  try {
    const data = await fs.readFile(configPath, 'utf-8')
    config = JSON.parse(data)
  } catch {
    config = { temperature: 0.2 }
  }
  return normalizeDesktopConfig(config)
}

async function saveConfig(config: ProviderConfig): Promise<boolean> {
  try {
    config = normalizeDesktopConfig(config)
    if (agentHost) await agentHost.call('config.validate', config)
    revokeWriting?.()
    await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8')
    if (agentHost) await agentHost.call('config.update', config)
    // Provider 失效策略(计划 §7.1):全量失效,下次 send 惰性重建,禁止 mid-run setProvider

    logger.info(
      'MainProcess',
      `Provider config saved; engines will lazily rebuild provider (model="${config.activeModelId || config.model}", provider="${config.activeProviderId || config.providerType}")`
    )
    return true
  } catch (err) {
    console.error('Failed to save config:', err)
    logger.error('MainProcess', 'Failed to save config', err)
    return false
  }
}


async function scanDirectory(dirPath: string, maxDepth = 3, currentDepth = 0): Promise<FileTreeNode[]> {
  if (currentDepth > maxDepth) return []
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    const nodes: FileTreeNode[] = []

    for (const entry of entries) {
      if (
        entry.name.startsWith('.') ||
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name === 'out'
      ) {
        continue
      }

      const fullPath = join(dirPath, entry.name)
      if (entry.isDirectory()) {
        const children = await scanDirectory(fullPath, maxDepth, currentDepth + 1)
        nodes.push({
          name: entry.name,
          path: fullPath,
          isDirectory: true,
          children
        })
      } else {
        nodes.push({
          name: entry.name,
          path: fullPath,
          isDirectory: false
        })
      }
    }

    return nodes.sort((a, b) => {
      if (a.isDirectory === b.isDirectory) return a.name.localeCompare(b.name)
      return a.isDirectory ? -1 : 1
    })
  } catch {
    return []
  }
}

function createWindow(): void {
  console.log('[DEBUG] createWindow called')
  mainWindow = new BrowserWindow({
    title: 'Native Science',
    width: 1280,
    height: 850,
    minWidth: 900,
    minHeight: 600,
    show: true,
    center: true,
        autoHideMenuBar: true,
    backgroundColor: '#faf8f5',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: '#77787a',
      height: 36
    },
    webPreferences: {
      preload: existsSync(join(__dirname, '../preload/index.mjs'))
        ? join(__dirname, '../preload/index.mjs')
        : join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  })

  mainWindow.removeMenu()
  mainWindow.on('close',event=>{
    if (!quitting && (background || remoteService?.status().enabled)) { event.preventDefault(); mainWindow?.hide() }
  })
  mainWindow.setMenu(null)
  mainWindow.setMenuBarVisibility(false)
  mainWindow.show()
  mainWindow.focus()
  mainWindow.moveTop()

  // 恢复 F12 / Ctrl+Shift+I 开发者工具与 F5 刷新快捷键（弥补 setMenu(null) 造成的默认快捷键丢失）
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return

    // F12 或 Ctrl+Shift+I / Cmd+Option+I 唤起 DevTools
    const isDevTools =
      input.key === 'F12' ||
      ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i')

    if (isDevTools) {
      event.preventDefault()
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.toggleDevTools()
      }
      return
    }

    // F5 或 Ctrl+R 刷新页面
    const isReload =
      input.key === 'F5' ||
      ((input.control || input.meta) && !input.shift && input.key.toLowerCase() === 'r')

    if (isReload) {
      event.preventDefault()
      if (mainWindow && !mainWindow.isDestroyed()) {
        void requestTransition('reload')
      }
      return
    }

    // Ctrl+Shift+R 硬刷新
    const isHardReload =
      (input.control || input.meta) && input.shift && input.key.toLowerCase() === 'r'

    if (isHardReload) {
      event.preventDefault()
      if (mainWindow && !mainWindow.isDestroyed()) {
        void requestTransition('hardReload')
      }
    }
  })

  // 右键菜单提供"检查元素"与"切换开发者工具"
  mainWindow.webContents.on('context-menu', (_event, params) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    const menu = Menu.buildFromTemplate([
      {
        label: '检查元素 (Inspect Element)',
        click: () => {
          mainWindow?.webContents.inspectElement(params.x, params.y)
          if (mainWindow && !mainWindow.webContents.isDevToolsOpened()) {
            mainWindow.webContents.openDevTools({ mode: 'detach' })
          }
        }
      },
      {
        label: '切换开发者工具 (F12)',
        click: () => {
          mainWindow?.webContents.toggleDevTools()
        }
      },
      { type: 'separator' },
      {
        label: '重新加载 (Ctrl+R / F5)',
        click: () => { void requestTransition('reload') }
      }
    ])
    menu.popup()
  })

  mainWindow.webContents.on('did-fail-load', (_, errorCode, errorDescription, validatedURL) => {
    console.error('[LOAD FAILED]', errorCode, errorDescription, validatedURL)
  })

  mainWindow.webContents.on('render-process-gone', (_, details) => {
    console.error('[RENDER PROCESS GONE]', details)
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    // scheme 白名单:只有 http/https/mailto 交给系统浏览器;其余(含 tel:/callto:/
    // docnav:// 等注册协议与 file:)一律拒绝,避免渲染内容唤起任意协议处理器
    if (/^(?:https?:|mailto:)/i.test(details.url)) void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // Load HMR URL in development or index.html in production
  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

async function createAgentHost(): Promise<AgentHostClient> {
  const client = new AgentHostClient(join(__dirname, 'agent-host.js'), {
    sessionDir: join(app.getPath('userData'), 'sessions'),
    indexDir: join(app.getPath('userData'), 'session-index'),
    composerHistoryPath: join(app.getPath('userData'), 'history.jsonl'),
    workspaceRoot: currentWorkspace,
    providerConfig: await loadConfig(),
    memoryConfigDir: process.env.NEXUS_CONFIG_DIR || (process.env.NEXUS_TEST_USERDATA ? join(app.getPath('userData'), '.nexus') : join(homedir(), '.nexus')),
  }, batch => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      sendMeter.record(performance.now())
      mainWindow.webContents.send('agent:event-batch', batch)
    }
  })
  client.onWritingReceipt = (wc, receipt) => {
    const target = mainWindow?.webContents
    if (target && !target.isDestroyed() && target.id === wc && receipt.ref.workspaceId === currentWorkspaceId)
      target.send(DOCX_WRITING_CHANNELS.receipt, receipt)
  }
  client.onCronRun = run => { void notifyCronRun(run).catch(error => logger.warn('MainProcess', 'cron notification unavailable', error)) }
  return client
}

/** 自动化 run 状态：转发渲染层实时刷新 + 邮件推送 + 窗口未聚焦时弹系统通知（点击跳转任务） */
async function notifyCronRun(run: CronRun): Promise<void> {
  const revision = activationRevision
  const catalog = await agentHost.call<WorkspaceCatalog>('workspace.catalog')
  const owner = run.workspaceId ?? catalog.sessionWorkspaces[run.sessionId]
  const root = catalog.workspaces.find(w => w.id === owner)?.path ?? currentWorkspace
  if (!run.workspaceId && !loadRuns(root, run.cronId).some(r => r.runId === run.runId)) return
  const task = loadCrons(root).find(c => c.id === run.cronId)
  if (owner && task?.workspaceId && owner !== task.workspaceId) return
  const title = task?.title || run.cronId
  // 邮件旁路（任务级 mailNotify=false 关闭；未配置则内部直接跳过），失败不抛
  if (run.status !== 'running' && task && task.mailNotify !== false &&
      cronScope(catalog, root, owner ?? task.workspaceId).membership(run.cronId, owner) === 'own') {
    void sendCronRunEmail(app.getPath('userData'), run, title, {
      outputDir: task?.outputDir,
      attachOutputs: task?.mailAttachOutputs === true
    })
  }
  if (revision !== activationRevision) return
  const scope = cronScope(catalog, currentWorkspace, currentWorkspaceId)
  if (scope.membership(run.cronId, owner ?? task?.workspaceId) !== 'own') return
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('cron:run-finished', run)
  if (run.status === 'running' || mainWindow?.isFocused()) return
  const body = run.status === 'succeeded'
    ? '执行成功'
    : run.status === 'skipped'
    ? '已跳过（上次执行尚未结束）'
    : `执行失败${run.error ? `：${run.error.slice(0, 120)}` : ''}`
  try {
    const notification = new Notification({ title: `自动化 · ${title}`, body })
    notification.on('click', () => {
      if (revision !== activationRevision) return
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
        mainWindow.webContents.send('cron:navigate', { cronId: run.cronId })
      }
    })
    notification.show()
  } catch (error) {
    logger.error('MainProcess', 'cron notification failed', error)
  }
}

async function initAgent() {
  agentHost = await createAgentHost()
  await agentHost.start()
}

/** Fail loudly, never zombie: window and IPC exist before this runs; a failure
 *  degrades the app visibly and is retried lazily on the next user action. */
async function startAgentHostSafely(): Promise<void> {
  try {
    await agentHost!.ensureStarted()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agent:host-status', { available: true })
  } catch (error) {
    console.error('[Agent Host] startup failed; will retry lazily on the next user action:', error)
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox('NEXUS Agent', `Agent 宿主启动失败:\n${message}\n\n应用将以降级模式继续运行,下次发送消息时会自动重试。`)
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agent:host-status', { available: false, message })
  }
}

function registerBrowserIpc(): void {
  ipcMain.handle('browser:start', async (_event, request) => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    return browserHost.startTask(request)
  })
  ipcMain.handle('browser:cancel', () => browserHost?.cancelTask() ?? false)
  ipcMain.handle('browser:input', (_event, event) => browserHost?.input(event))
  ipcMain.handle('browser:state', () => browserHost?.getState() ?? { status: 'idle', error: browserHostError })
  ipcMain.handle('browser:resume', () => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    return browserHost.resume()
  })
  ipcMain.handle('browser:navigate', (_event, url: string) => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    return browserHost.navigate(url)
  })
  ipcMain.handle('browser:viewport', (_event, size: { width: number; height: number; deviceScaleFactor?: number }) => {
    if (!browserHost) return
    return browserHost.setViewport(size.width, size.height, size.deviceScaleFactor)
  })
  ipcMain.handle('browser:reload', () => browserHost?.reload())
  ipcMain.handle('browser:goBack', () => browserHost?.goBack())
  ipcMain.handle('browser:goForward', () => browserHost?.goForward())
  ipcMain.handle('browser:shutdown', () => browserHost?.shutdown())
  ipcMain.handle('browser:wait', async (_event, runId: string, timeoutMs?: number) => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    return browserHost.waitForResult(runId, timeoutMs)
  })
  ipcMain.handle('browser:screenshot', () => browserHost?.screenshot())
  ipcMain.handle('browser:targets', () => browserHost?.getTargets() ?? [])
  ipcMain.handle('browser:target-switch', async (_event, id: string) => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    await browserHost.activateTarget(id)
  })
  ipcMain.handle('browser:target-close', async (_event, id: string) => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    await browserHost.closeTarget(id)
  })
  ipcMain.handle('browser:new-tab', async (_event, url?: string) => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    return browserHost.newTab(url || 'about:blank')
  })
  ipcMain.handle('browser:downloads', () => browserHost?.listDownloads() ?? [])
  ipcMain.handle('browser:upload-file', async (_event, filePath: string) => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    return browserHost.uploadFile(filePath)
  })
  ipcMain.handle('browser:pick-upload', async () => {
    if (!browserHost) throw new Error(browserHostError ?? 'browser host unavailable')
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { properties: ['openFile'] })
      : await dialog.showOpenDialog({ properties: ['openFile'] })
    if (result.canceled || !result.filePaths[0]) return null
    return browserHost.uploadFile(result.filePaths[0])
  })
  ipcMain.handle('browser:open-downloads', async () => {
    const dir = join(app.getPath('userData'), 'browser-agent', 'downloads')
    await fs.mkdir(dir, { recursive: true })
    await shell.openPath(dir)
    return dir
  })
  ipcMain.handle('browser:set-model', (_event, model: string) => {
    browserModelExplicit = true
    browserModelOverride = String(model || '').trim() || undefined
    // The renderer stores the setting in localStorage, which the main process
    // cannot read at startup; keep a small file so the first task after a
    // restart uses the chosen model.
    void fs.writeFile(browserModelPath, browserModelOverride ?? '', 'utf-8').catch(() => undefined)
    return true
  })
  ipcMain.handle('browser:cache-state', () => browserCache?.stats() ?? null)
  ipcMain.handle('browser:cache-config', (_event, patch: Record<string, unknown>) => {
    browserCache?.setConfig(patch as any)
    return browserCache?.stats() ?? null
  })
  ipcMain.handle('browser:cache-clear', async () => {
    await browserCache?.clear()
    return browserCache?.stats() ?? null
  })
}

async function startBrowserHostSafely(): Promise<void> {
  try {
    // Restore the model chosen in Settings before the first browser task runs.
    // If the renderer already pushed a choice while the window was loading, do
    // not overwrite it with the older file.
    if (!browserModelExplicit) {
      try {
        const stored = (await fs.readFile(browserModelPath, 'utf-8')).trim()
        browserModelOverride = stored || undefined
      } catch {
        browserModelOverride = undefined
      }
    }
    const sidecarRoot = app.isPackaged
      ? join(process.resourcesPath, 'sidecar')
      : join(__dirname, '..', '..', 'sidecar')
    const sidecarEnv = {
      ...process.env,
      NEXUS_BROWSER_RUNTIME_DIR: join(app.getPath('userData'), 'browser-service'),
    }
    const sidecar = new SidecarClient({ command: resolveSidecarCommand(sidecarRoot, sidecarEnv) })
    const cache = new BrowserCache(join(app.getPath('userData'), 'browser-cache'))
    await cache.init()
    browserCache = cache
    const host = new BrowserHost({
      sidecar,
      dataDir: app.getPath('userData'),
      cache,
      fastTasks: process.env.NEXUS_BROWSER_FAST_TASKS !== '0',
      onFrame: frame => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('browser:frame', frame)
      },
      onEvent: event => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('browser:event', event)
      },
      onState: state => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('browser:state', state)
      },
      modelConfig: async () => {
        const config = await loadConfig()
        assertBrowserModelSupported(config)
        const model =
          browserModelOverride || process.env.NEXUS_BROWSER_MODEL || config.model || 'deepseek-v4-pro'
        return {
          model,
          baseUrl: config.baseURL || 'https://api.deepseek.com/v1',
          apiKey: config.apiKey || '',
          temperature: config.temperature,
          reasoningEffort:
            process.env.NEXUS_BROWSER_REASONING_EFFORT ?? (model.startsWith('deepseek') ? 'none' : undefined),
        }
      },
      evidenceWriter: async (runId, result) => {
        const dir = join(app.getPath('userData'), 'browser-runs', runId)
        await fs.mkdir(dir, { recursive: true })
        await fs.writeFile(join(dir, 'result.json'), JSON.stringify(result, null, 2), 'utf-8')
      },
      startupTimeoutMs: Number(process.env.NEXUS_BROWSER_STARTUP_TIMEOUT_MS ?? 30_000),
    })
    host.on('started', payload => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('browser:started', payload)
    })
    await sidecar.start()
    browserHost = host
    browserHostError = undefined
    if (agentHost) {
      agentHost.browserBridge = {
        start: request => host.startTask(request as any),
        wait: (runId, timeoutMs) => host.waitForResult(runId, timeoutMs),
        cancel: () => host.cancelTask(),
        state: () => host.getState(),
        executePlan: (plan, approved) => host.executePlan(plan as any, approved),
      }
    }
    // 不在应用启动时预热 Chrome/CDP:预热会在 Windows 上与 Chromium localStorage
    // 的 LevelDB 落盘互相干扰,导致工作区布局后续写入全部滞留内存不落盘
    // (tests/gui/multipane.gui.mjs 持久化用例可复现)。startTask → ensureBrowser
    // 支持冷启动并自带 45s 预热等待,首次浏览器任务仅多付一次启动延迟。
  } catch (error) {
    browserHost = undefined
    browserHostError = error instanceof Error ? error.message : String(error)
    logger.error('MainProcess', 'browser host startup failed', error)
  }
}

app.whenReady().then(async () => {
  if (process.env.NEXUS_HOST_SMOKE === '1' && process.env.NEXUS_HOST_SMOKE_REPORT) {
    try {
      await initAgent()
      if (process.env.NEXUS_REMOTE_IPC_SMOKE === '1') {
        const { runRemoteIpcSmoke } = await import('./host/remoteIpcSmoke')
        const result = await runRemoteIpcSmoke(agentHost, app.getPath('userData'), join(__dirname, '../preload/index.mjs'))
        await agentHost.shutdown()
        await fs.writeFile(process.env.NEXUS_HOST_SMOKE_REPORT!, JSON.stringify(result, null, 2))
        app.exit(0)
        return
      }
      const deployedRemote = process.env.NEXUS_DEPLOYED_HOST_SMOKE === '1'
        ? await (await import('./host/deployedRemoteSmoke')).runDeployedRemoteSmoke(agentHost, app.getPath('userData'))
        : undefined
      if (deployedRemote) {
        // Fault-injection suites own separate supervisor restart budgets and
        // fixture provider config. Keep normal production crash limits intact.
        await agentHost.shutdown()
        await initAgent()
      }
      const { runHostSmoke } = await import('./host/smoke')
      const result = await runHostSmoke(agentHost, app.getPath('userData'))
      await fs.writeFile(process.env.NEXUS_HOST_SMOKE_REPORT!, JSON.stringify({ ...result, ...(deployedRemote ? { deployedRemote } : {}) }, null, 2))
      app.exit(0)
    } catch (error) {
      await fs.writeFile(process.env.NEXUS_HOST_SMOKE_REPORT!, JSON.stringify({ passed: false, error: String(error), stack: (error as Error).stack }))
      await agentHost?.shutdown().catch(() => undefined)
      app.exit(1)
    }
    return
  }
  Menu.setApplicationMenu(null)
  // Renderer 的 navigator.clipboard.write/writeText 需通过 clipboard-sanitized-write 权限 check,
  // 且 check 拒绝对写路径是终态(不转 permission request),Electron 默认拒绝会直接打断
  // 聊天代码块/表格复制;clipboard-read 一并放行以保住 Word 富文本粘贴。
  // 其余权限 check 拒绝后仍会走 permission request(Electron 默认放行),行为不变。
  session.defaultSession.setPermissionCheckHandler(
    (_wc, permission) => permission === 'clipboard-sanitized-write' || permission === 'clipboard-read'
  )
  // 全应用导航锁死(仓库既有实现此前从未被调用):渲染层是本地单页应用,
  // 任何整页导航只可能来自敌意文档或 AI 生成标记——尤其 chat 里的链接渲染。
  // 同 URL 重载放行(dev 工具用);本窗口随后自设的 setWindowOpenHandler 会
  // 覆盖 guard 的默认拒绝,保留外链走系统浏览器。
  installNavigationGuard(app)
  const writingScope = () => ({
    workspaceId: currentWorkspaceId ?? currentWorkspace,
    root: currentWorkspace
  })
  registerDocxIpc(() => mainWindow, writingScope, hasWritingSession)
  registerWritingMenu()
  registerSourceFileIpc(() => mainWindow, () => currentWorkspace, () => currentWorkspaceId)
  // 资料库:userData/library 为根的本地文档库(文件夹 + word/markdown/文本等增删改查)
  const library = new LibraryService({ rootDir: join(app.getPath('userData'), 'library') })
  registerLibraryIpc(() => mainWindow, library)
  const revokePaper = registerPaperIPC(() => mainWindow, () => JSON.stringify([currentWorkspaceId, currentWorkspace]),
    join(__dirname, '../renderer/index.html'), {
      library, worker: join(__dirname, 'paper-worker.js'),
      model: async () => {
        const { activeModelId, activeProviderId } = await configQueue(loadConfig)
        return { activeModelId, activeProviderId }
      }
    })
  const disposeTerminals = installTerminalBridge(ipcMain, () => mainWindow?.webContents, () => currentWorkspace, () => currentWorkspaceId)
  app.once('will-quit', disposeTerminals)
  // Construct the host client first so every IPC handler below is registered
  // before any window exists; actual host start happens after createWindow()
  // (fail-loud, never a windowless zombie — see startAgentHostSafely).
  agentHost = await createAgentHost()
  if (process.env.NEXUS_HOST_SMOKE === '1') (globalThis as any).__nexusHostTestClient = agentHost

  const configQueue = serializeWorkspaceOps()
  const revokeModel = registerDocxWritingModel(
    () => mainWindow, writingScope, () => configQueue(loadConfig),
    hasWritingSession, validateWritingRequest,
    (wc, input) => !quitting && !transitionPending && agentHost.claimWritingTool(wc, input)
  )
  revokeWriting = () => { agentHost.revokeWritingTools(); revokeModel() }
  // Agent execution and durable session writes belong to the UtilityProcess.
  ipcMain.handle('agent:send-message', async (event, prompt: string, workspacePath?: string, sessionId?: string, displayPrompt?: string, attachments?: unknown[], submittedWorkspaceId?: string | null, writing?: WritingTurn) => {
    // Only older callers omit a scope. A prepared turn must never inherit another
    // workspace after an asynchronous attachment read, even at the same path.
    const workspace = workspacePath?.trim() || (submittedWorkspaceId === undefined ? currentWorkspace : undefined)
    if (!workspace) throw new Error('Workspace directory unavailable')
    const workspaceId = submittedWorkspaceId === undefined ? currentWorkspaceId : submittedWorkspaceId ?? undefined
    const revision = activationRevision
    const host = agentHost
    await host.ensureStarted()
    const request = writing && { requestId: randomUUID(), ref: writing.ref, grantId: writing.grantId }
    if (writing !== undefined) {
      if (!mainWindow || mainWindow.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame ||
          !sessionId || writing?.ref?.sessionId !== sessionId || workspaceId !== currentWorkspaceId ||
          writing.ref.workspaceId !== workspaceId || workspace !== currentWorkspace || !(await hasWritingSession(sessionId)))
        throw new Error('NO_SESSION')
      const check = await validateWritingRequest(event.sender.id, request!)
      if (!check.ok) throw new Error(check.code || 'GRANT_DENIED')
    }
    const providerConfig = await configQueue(loadConfig)
    if (!providerConfig.activeModelId) throw new Error('请先在模型设置中配置并启用模型')
    const params = { prompt, displayPrompt, attachments, workspace, workspaceId, sessionId: sessionId?.trim() || randomUUID(), providerConfig }
    if (writing === undefined) return agentHost.call('send', params)
    if (revision !== activationRevision || host !== agentHost || quitting || transitionPending ||
        event.sender.isDestroyed() || event.sender !== mainWindow?.webContents) throw new Error('WRONG_DOCUMENT')
    const writingPath = writingDocumentPath(event.sender.id, request!)
    if (!writingPath) throw new Error('WRONG_DOCUMENT')
    return host.sendWritingTurn({ ...params, writingPath }, event.sender.id, writing)
  })
  ipcMain.handle('agent:abort', async (_, sessionId?: string) => {
    agentHost.revokeWritingTools(sessionId)
    await agentHost.ensureStarted()
    return agentHost.call('abort', { sessionId })
  })
  ipcMain.handle('agent:respond-approval', async (_, requestId: string, approved: boolean, reason?: string, updatedInput?: Record<string, unknown>, decision?: ApprovalVerdict['decision'], rulePrefix?: string[], sessionId?: string, expectedRunId?: string) => {
    await agentHost.ensureStarted()
    return agentHost.call('approval', { sessionId, expectedRunId, requestId, verdict: { approved, reason, updatedInput, decision, rulePrefix } })
  })
  ipcMain.handle('agent:set-permission-mode', async (_, mode: PermissionMode) => { await agentHost.ensureStarted(); return agentHost.call('permission.set', mode) })
  ipcMain.handle('agent:get-permission-mode', async () => { await agentHost.ensureStarted(); return agentHost.call('permission.get') })
  for (const method of ['projects', 'files', 'read', 'write']) {
    ipcMain.handle(`memory:${method}`, async (_, params) => {
      try {
        await agentHost.ensureStarted()
        return { ok: true, result: await agentHost.call(`memory.${method}`, params) }
      }
      catch (error) { const e = error as Error & { status?: number }; return { ok: false, error: { status: e.status ?? 500, message: e.message } } }
    })
  }

  // 性能指标(§8.3,dev):send 次数口径的 1s 窗口峰值,验收 < 60/s
  ipcMain.handle('perf:get-stats', async () => {
    return { sendPeakPerSec: sendMeter.peakRate(performance.now()) }
  })

  // IPC: Configuration
  ipcMain.handle('agent:get-config', async () => {
    return configQueue(loadConfig)
  })

  ipcMain.handle('agent:save-config', async (_, config: ProviderConfig) => {
    return configQueue(() => saveConfig(config))
  })

  ipcMain.handle('agent:codex-account', async (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
        event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('Unexpected Codex account caller')
    try {
      const host = agentHost
      await host.ensureStarted()
      return await host.call('provider.codexAccount')
    } catch {
      return { signedIn: false, models: [], defaultModel: '', error: '无法连接应用宿主，请稍后重试。' }
    }
  })
  ipcMain.handle('agent:test-provider-connectivity', (_, params) => agentHost.call('provider.test', params))

  // 模型下拉的可用性校验（列表命中即确证，未命中逐个 ping；宿主侧缓存 10 分钟）
  ipcMain.handle('agent:provider-availability', (_, params?: { force?: boolean }) =>
    agentHost.call('provider.availability', params || {})
  )

  ipcMain.handle('agent:switch-model', (_, modelId: string, providerId?: string) => configQueue(async () => {
    const config = await loadConfig()
    const provider = providerForSwitch(config, modelId, providerId)
    if (!provider) return false
    return saveConfig({...config,activeModelId:modelId,activeProviderId:provider.id})
  }))

  ipcMain.handle('agent:set-reasoning-effort', (_, effort?: string) => configQueue(async () => {
    const config = await loadConfig()
    const p = config.providers?.find(item => item.id === config.activeProviderId)
    const m = p?.models.find(item => item.id === config.activeModelId)
    if (!p || !m || (effort !== undefined && !modelOptions(p,m).levels.includes(effort))) return false
    m.reasoningEffort = effort
    return saveConfig(config)
  }))

  // IPC: Workspace Explorer
  const catalog = async () => {
    await agentHost.ensureStarted()
    return agentHost.call<WorkspaceCatalog>('workspace.catalog')
  }
  ipcMain.handle('workspace:catalog', catalog)
  // Take the grant snapshot and mutate in the same order, even for rapid moves A → B → C.
  const mutateWorkspace = serializeWorkspaceOps()
  ipcMain.handle('workspace:action', (_, input) => mutateWorkspace(async () => {
    const action = workspaceActionSchema.parse(input)
    await agentHost.ensureStarted()
    const before = remoteService || (action.type === 'workspace.archive' && action.archived) ? await catalog() : undefined
    if (action.type === 'workspace.archive' && action.archived) {
      const spaces = before!.workspaces
      const target = spaces.find(w => w.id === action.workspaceId)
      const mayClean = target && target.isolation!=='local' && !spaces.some(w=>w.id!==target.id && w.path===target.path && !w.archivedAt)
      if (target && hasActiveTerminalForPath(target.path, mayClean ? undefined : target.id)) throw new Error('Close running terminals before archiving')
    }
    const invalidateAffected = () => {
      if (action.type === 'session.move' ||
          ((action.type === 'workspace.archive' || action.type === 'project.archive') && action.archived)) {
        revokeWriting?.()
      }
      if (action.type === 'workspace.archive' && action.archived) revokePaper()
      if (remoteService && (!before || changesWorkspaceAccess(before,action,remoteService.status()))) {
        remoteService.invalidateWorkspaceGrants()
      }
    }
    invalidateAffected()
    try {
      return await agentHost.call<WorkspaceCatalog>('workspace.action', action)
    } finally {
      invalidateAffected()
    }
  }))
  ipcMain.handle('workspace:activate', async (_, id: unknown) => {
    const revision = ++activationRevision
    await agentHost.ensureStarted()
    if (id !== null && typeof id !== 'string') throw new Error('Invalid workspace selection')
    const path = id === null ? fallbackWorkspace : await agentHost.call<string>('workspace.path', { id })
    if (revision !== activationRevision) throw new Error('Workspace selection superseded')
    revokeWriting?.()
    revokePaper()
    currentWorkspace = path
    currentWorkspaceId = id ?? undefined
    agentHost.call('cron.setWorkspace', {workspace:path}).catch(error => logger.error('MainProcess','cron.setWorkspace failed',error))
    return path
  })
  ipcMain.handle('workspace:get-current', async () => {
    return currentWorkspace
  })

  ipcMain.handle('workspace:select-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory'],
      title: 'Select Project Workspace Directory'
    })
    if (!result.canceled && result.filePaths.length > 0) {
      revokeWriting?.()
      revokePaper()
      currentWorkspace = result.filePaths[0]
      fallbackWorkspace = currentWorkspace
      currentWorkspaceId = undefined
      activationRevision++
      // 调度器跟随当前工作区：host 侧重挂 cron runner，避免 UI 与调度各看一份 crons.json
      agentHost.call('cron.setWorkspace', { workspace: currentWorkspace }).catch((error) => logger.error('MainProcess', 'cron.setWorkspace failed', error))
      // 引擎 workspace 是 per-session 的:全局选择只影响之后新建的会话引擎
      return currentWorkspace
    }
    return null
  })

  // 通用目录选择（不改全局工作区）：自动化任务的产出目录等表单字段使用
  ipcMain.handle('dialog:pick-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory'],
      title: '选择目录'
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  ipcMain.handle('workspace:read-files', async (_, dirPath: string) => {
    return scanDirectory(dirPath || currentWorkspace)
  })

  // 引用跳转:把 chat 里 file_path:line_number 形式的引用定位到文件(仅 showItemInFolder,
  // 不执行文件)。相对路径按当前工作区解析;越界/不存在返回 false。
  ipcMain.handle('workspace:reveal-path', async (_, rawPath: string) => {
    try {
      // 边界判定抽到 resolveWithinWorkspace(可单测):拒 UNC / .. 穿越 / 跨盘符 / 工作区外
      const resolved = resolveWithinWorkspace(rawPath, currentWorkspace)
      if (!resolved || !existsSync(resolved)) return false
      shell.showItemInFolder(resolved)
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('session:list', async (_, workspace?: string, workspaceId?: string) => { await agentHost.ensureStarted(); return agentHost.call('session.list', { workspace, workspaceId }) })
  ipcMain.handle('session:get', async (_, id: string) => { await agentHost.ensureStarted(); return agentHost.call('session.get', { id }) })
  ipcMain.handle('session:create', async (_, title?: string, workspace?: string, workspaceId?: string) => {
    const target = workspace || currentWorkspace
    const scope = workspaceId ?? (target === currentWorkspace ? currentWorkspaceId : undefined)
    await agentHost.ensureStarted()
    return agentHost.call('session.create', { title, workspace: target, workspaceId: scope })
  })
  ipcMain.handle('session:delete', async (_, id: string) => {
    await agentHost.ensureStarted()
    revokeWriting?.()
    try { return await agentHost.call('session.delete', { id }) }
    finally { revokeWriting?.() }
  })
  // Append-only transcript write (cc-haha recordTranscript shape); used by the
  // e2e harness to seed messages. Whole-file session:save was removed with the
  // append-only contract — the transcript is never rewritten once it exists.
  ipcMain.handle('session:appendMessage', async (_, sessionId: string, message) => { await agentHost.ensureStarted(); return agentHost.call('session.append', { sessionId, message }) })
  ipcMain.handle('composer-history:get', async () => { await agentHost.ensureStarted(); return agentHost.call('composerHistory.get', {}) })
  ipcMain.handle('composer-history:metadata', async () => { await agentHost.ensureStarted(); return agentHost.call('composerHistory.metadata', {}) })
  ipcMain.handle('composer-history:lookup', async (_, logId: string, offset: number) => { await agentHost.ensureStarted(); return agentHost.call('composerHistory.lookup', { logId, offset }) })
  ipcMain.handle('composer-history:batch', async (_, cursor) => { await agentHost.ensureStarted(); return agentHost.call('composerHistory.batch', cursor) })
  ipcMain.handle('attachment:read-image', async (_, rawPath: string) => {
    if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 4096 || /[\u0000-\u001f\u007f]/.test(rawPath)) {
      return { ok: false, error: 'invalid image path' }
    }
    const mimeByExtension: Record<string, string> = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
      '.webp': 'image/webp', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
      '.avif': 'image/avif', '.svg': 'image/svg+xml'
    }
    const mimeType = mimeByExtension[extname(rawPath).toLowerCase()]
    if (!mimeType) return { ok: false, error: 'unsupported image type' }
    const image = await loadImageAttachment({
      id: 'composer-preview',
      type: 'image',
      name: basename(rawPath),
      size: 0,
      mimeType,
      path: rawPath
    }, currentWorkspace, true)
    const decoded = image ? splitDataUrl(image.dataUrl) : null
    return decoded ? { ok: true, base64: decoded.data, mime: decoded.mimeType } : { ok: false, error: 'image unavailable' }
  })
  ipcMain.handle('composer-history:append', async (_, sessionId: string, entry) => { await agentHost.ensureStarted(); return agentHost.call('composerHistory.append', { sessionId, entry }) })
  ipcMain.handle('composer-history:migrate', async (_, sessionId: string, entries) => { await agentHost.ensureStarted(); return agentHost.call('composerHistory.migrate', { sessionId, entries }) })
  ipcMain.handle('session:fork', async (_, sessionId: string, fromMessageId: string, title?: string) => { await agentHost.ensureStarted(); return agentHost.call('session.fork', { sessionId, fromMessageId, title }) })
  ipcMain.handle('session:setActiveBranch', async (_, sessionId: string, leafId: string) => { await agentHost.ensureStarted(); return agentHost.call('session.branch', { sessionId, leafId }) })
  ipcMain.handle('session:rename', async (_, sessionId: string, title: string) => { await agentHost.ensureStarted(); return agentHost.call('session.rename', { sessionId, title }) })
  ipcMain.handle('session:setTag', async (_, sessionId: string, tag: string) => { await agentHost.ensureStarted(); return agentHost.call('session.tag', { sessionId, tag }) })
  ipcMain.handle('session:search', async (_, query: string, workspace?: string, limit?: number) => { await agentHost.ensureStarted(); return agentHost.call('session.search', { query, workspace, limit }) })

  // R7 MCP 管理（renderer → main → agent host）：状态列表 / 保存 / 删除 / 热重载 / 断开
  ipcMain.handle('mcp:list', async () => { await agentHost.ensureStarted(); return agentHost.call('mcp.list', {}) })
  ipcMain.handle('mcp:save', async (_, input: { name: string; scope: 'project' | 'user'; config: Record<string, unknown> }) => { await agentHost.ensureStarted(); return agentHost.call('mcp.save', input) })
  ipcMain.handle('mcp:remove', async (_, input: { name: string; scope: 'project' | 'user' }) => { await agentHost.ensureStarted(); return agentHost.call('mcp.remove', input) })
  ipcMain.handle('mcp:reload', async (_, name: string) => { await agentHost.ensureStarted(); return agentHost.call('mcp.reload', { name }) })
  ipcMain.handle('mcp:toggle', async (_, name: string) => { await agentHost.ensureStarted(); return agentHost.call('mcp.toggle', { name }) })
  ipcMain.handle('mcp:disconnect', async (_, name: string) => { await agentHost.ensureStarted(); return agentHost.call('mcp.disconnect', { name }) })

  // R9 子代理 UI:跨会话列表 + 单代理详情(侧栏/子代理面板)
  ipcMain.handle('subagents:list', async () => { await agentHost.ensureStarted(); return agentHost.call('subagents.list', {}) })
  ipcMain.handle('subagents:detail', async (_, input: { sessionId: string; agentId: string }) => {
    await agentHost.ensureStarted()
    return agentHost.call('subagents.detail', input)
  })
  ipcMain.handle('subagents:control', async (event, input) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Subagent control requires the desktop window')
    }
    await agentHost.ensureStarted()
    await agentHost.call('subagents.control', input)
  })

  // 上下文容量（模型旁弹层：分来源用量 + 已用/窗口 + 缓存命中）
  ipcMain.handle('context:usage', async (_, input: { sessionId?: string }) => {
    await agentHost.ensureStarted()
    return agentHost.call('context.usage', input ?? {})
  })

  const cronRequest = async (method: string, workspace?: string, params: Record<string, unknown> = {}) => {
    const revision = activationRevision
    const target = { workspace: currentWorkspace, workspaceId: currentWorkspaceId }
    if (workspace && workspace !== target.workspace) throw new Error('Workspace selection changed')
    await agentHost.ensureStarted()
    if (revision !== activationRevision) throw new Error('Workspace selection changed')
    const result = await agentHost.call(method, { ...params, ...target })
    if (revision !== activationRevision) throw new Error('Workspace selection changed')
    return result
  }
  ipcMain.handle('cron:list', (_, workspace?: string) => cronRequest('cron.list', workspace))
  ipcMain.handle('cron:save', (_, task: CronEntry, workspace?: string, mode?: 'pause') =>
    cronRequest('cron.save', workspace, { task, mode }))
  ipcMain.handle('cron:delete', (_, id: string, workspace?: string) => cronRequest('cron.delete', workspace, { id }))
  ipcMain.handle('cron:runNow', async (_, id: string, workspace?: string) => {
    const revision = activationRevision
    const startedAt = Date.now()
    try {
      // host 侧完成：per-task 会话提交 + run 记录 + cron-run 推送；提交受理即返回
      return await cronRequest('cron.runNow', workspace, { id })
    } catch (e: any) {
      const message = e?.message || String(e)
      // The host publishes the durable running ledger before the supervisor's
      // crash seam can interrupt the response. Preserve the IPC contract that
      // runNow acknowledges admission; recovery/terminal state arrives via the
      // run ledger and cron-run event after the host restarts.
      if (revision === activationRevision && /Agent Host exited/i.test(message)) {
        const admitted = loadRuns(currentWorkspace, id, 20).some(run => run.trigger === 'manual' &&
          Date.parse(run.startedAt) >= startedAt && (!currentWorkspaceId || run.workspaceId === currentWorkspaceId))
        if (admitted) return { ok: true }
      }
      return { ok: false, error: message }
    }
  })
  ipcMain.handle('cron:runs', (_, cronId?: string, workspace?: string, limit?: number) =>
    cronRequest('cron.runs', workspace, { cronId, limit }))
  ipcMain.handle('cron:parse-natural', async (_, text?: string) => {
    try {
      await agentHost.ensureStarted()
      // host 侧用可信桌面配置做一次轻量 LLM 解析；失败/超时返回 {ok:false, reason} 由弹窗降级
      return await agentHost.call('cron.parseNatural', { text })
    } catch (e: any) {
      return { ok: false, reason: e?.message || String(e) }
    }
  })
  ipcMain.handle('mailer:get', () => loadMailConfig(app.getPath('userData')))
  ipcMain.handle('mailer:save', (_, config: MailerConfig) => saveMailConfig(app.getPath('userData'), config))
  ipcMain.handle('mailer:test', async () => sendTestEmail(app.getPath('userData')))

  // Artifact 市场内核（userData/artifacts-market 四件套；内置播种幂等，失败降级不阻塞启动）
  const artifactMarket = createArtifactMarketService({
    rootDir: join(app.getPath('userData'), 'artifacts-market'),
    bundledSeed
  })
  artifactMarket.seedIfNeeded().catch((error) => logger.error('MainProcess', 'artifact market seed failed', error))
  ipcMain.handle('artifacts:market:listMarketplaces', () => artifactMarket.listMarketplaces())
  ipcMain.handle('artifacts:market:listCatalog', (_, id: string) => artifactMarket.listCatalog(id))
  ipcMain.handle('artifacts:market:addMarketplace', (_, input: { source: import('../shared/artifactMarket').ArtifactSource; description?: string }) => artifactMarket.addMarketplace(input))
  ipcMain.handle('artifacts:market:removeMarketplace', (_, id: string) => artifactMarket.removeMarketplace(id))
  ipcMain.handle('artifacts:market:refreshMarketplace', (_, id: string) => artifactMarket.refreshMarketplace(id))
  ipcMain.handle('artifacts:market:install', (_, packRef: string) => artifactMarket.install(packRef))
  ipcMain.handle('artifacts:market:uninstall', (_, id: string) => artifactMarket.uninstall(id))
  ipcMain.handle('artifacts:market:setEnabled', (_, id: string, enabled: boolean) => artifactMarket.setEnabled(id, enabled))
  ipcMain.handle('artifacts:market:listInstalled', () => artifactMarket.listInstalled())
  ipcMain.handle('artifacts:market:checkUpdates', () => artifactMarket.checkUpdates())
  ipcMain.handle('artifacts:market:readPackArtifacts', (_, id: string) => artifactMarket.readPackArtifacts(id))
  ipcMain.handle('artifacts:market:publish', (_, input: { marketplaceDir: string; pack: { name: string; version: string; description?: string; category?: string; artifacts: unknown[] } }) => artifactMarket.publishToMarketplace(input as any))

  registerRemoteIPC(() => remoteService, () => remoteUnavailable, revokePaper)
  registerBrowserIpc()
  desktopReady = true
  if (background) updateRemoteTray()
  if (openRequested) showDesktop()
  // Host starts last: a failure here degrades visibly instead of leaving a
  // windowless zombie process (upstream spirit: fail loudly, no silent exit).
  if (background) {
    try { await agentHost.ensureStarted() }
    catch (error) { logger.error('MainProcess','Background host failed',error); app.exit(1); return }
  } else {
    await startAgentHostSafely()
    await startBrowserHostSafely()
  }
  const controlOrigin = process.env.NEXUS_CONTROL_ORIGIN || __NEXUS_CONTROL_ORIGIN__
  if (controlOrigin) {
    try {
      const service = new RemoteService(controlOrigin, join(app.getPath('userData'), 'remote-vault.enc'), agentHost, () => currentWorkspace, updateRemoteTray)
      await service.init(); remoteService = service; updateRemoteTray()
    } catch { remoteUnavailable = '远程服务初始化失败，请检查服务地址与系统安全存储' }
  }
  app.on('activate', () => {
    showDesktop()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !background && !remoteService?.status().enabled) {
    app.quit()
  }
})

let shutdownStarted = false
let shutdownComplete = false
app.on('before-quit', event => {
  if (shutdownComplete) return
  event.preventDefault()
  if (shutdownStarted) return
  if (mainWindow && !mainWindow.isDestroyed()) {
    void requestTransition('quit')
    return
  }
  quitting = true
  shutdownStarted = true
  revokeWriting?.()
  const deadline = setTimeout(() => { void agentHost?.forceStop().finally(() => { shutdownComplete = true; app.exit(0) }) }, 60000)
  void Promise.all([remoteService?.stop(), agentHost?.shutdown(), browserHost?.shutdown()]).catch(error => logger.error('MainProcess', 'Host shutdown failed', error)).finally(() => {
    clearTimeout(deadline); shutdownComplete = true; app.quit()
  })
})
