import { app, shell, BrowserWindow, ipcMain, dialog, Menu, session, Tray, nativeImage, Notification } from 'electron'
import { RemoteService, resolveRemoteActsFor } from './remote/RemoteService'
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
import { deriveProviderType } from '../shared/providerType'
import { logger } from './utils/logger'
import { registerDocxIpc } from './docx/docxIpc'
import { installNavigationGuard } from '@genoffice/electron-utils'
import { resolveWithinWorkspace } from './utils/workspacePath'
import { LibraryService } from './library/LibraryService'
import { registerLibraryIpc } from './library/libraryIpc'
import { AgentHostClient, listSessionsGuarded } from './host/AgentHostClient'
import { BrowserHost } from './browser/BrowserHost'
import { BrowserCache } from './browser/browserCache'
import { SidecarClient, resolveSidecarCommand } from './browser/SidecarClient'
import { CatsSidecarManager } from './cats/CatsSidecarManager'
import { createCatsIpcGateRejection, evaluateCatsIpcRequest } from './cats/catsIpcRequestGate'
import { CatsItemsService, registerCatsItemsIpc } from './cats/CatsItemsService'
import { CatsItemsError } from './cats/CatsItemsService'
import { resolveEffectivePermission } from './cats/CatsPermissionResolver'
import type {
  AddItemInput,
  CancelItemInput,
  CommentItemInput,
  DecideItemInput,
  DoneItemInput,
  ItemListQuery,
  ItemShowPage,
  LinkItemInput,
  ReassignItemInput,
  ReopenItemInput,
  SetItemInput,
  SnoozeItemInput,
  UnlinkItemInput,
  UnsnoozeItemInput,
} from '../shared/catsItems'
import { decideRpcAccess, getRpcMeta, type RpcAccessDecision, type RpcCaller } from '../shared/rpcAudience'
import { isPermissionChoice, type PermissionChoice } from '../shared/permissionModes'
import { redactClientError } from '../shared/clientErrorRedaction'
import { resolveCatsRuntimePaths } from './cats/catsRuntimePaths'
import { CatsTidyDraftForwarder } from './cats/catsTidyDraftForwarder'
import { shouldStartCatsHeadlessly } from './cats/catsStartupPolicy'
import { CatsHostMetaStore } from './cats/CatsHostMetaStore'
import { CatsGroupRelayService } from './cats/CatsGroupRelayService'
import { FeishuWsService, type FeishuWsAppConfig } from './cats/FeishuWsService'
import { CatsAutomationRunner } from './cats/CatsAutomationRunner'
import { CatsApprovalBridge } from './cats/CatsApprovalBridge'
import { CatsAgentHostRunner } from './cats/CatsAgentHostRunner'
import { CatsWorktreeBridge } from './cats/CatsWorktreeBridge'
import type { CatsApprovalDecideInput, CatsApprovalHistoryItem } from '../shared/catsApproval'
import type { CatsAutomationRunFilter } from '../shared/catsAutomation'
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
// Wave 5B B-INDEX (P4_RELAY): no relay traffic / startup recovery may start
// unless this process actually owns the single-instance lock.
const hasSingleInstanceLock = app.requestSingleInstanceLock({ background })
if (!hasSingleInstanceLock) app.exit(0)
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

let agentHost: AgentHostClient
let browserHost: BrowserHost | undefined
let browserHostError: string | undefined
let browserCache: BrowserCache | undefined
let browserModelOverride: string | undefined
let browserModelExplicit = false
let remoteService: RemoteService | undefined
let catsSidecar: CatsSidecarManager | undefined
let catsHostMeta: CatsHostMetaStore | undefined
let catsGroupRelay: CatsGroupRelayService | undefined
let feishuWsService: FeishuWsService | undefined
let syncFeishuWsConnections: (() => Promise<void>) | undefined
let catsAutomationRunner: CatsAutomationRunner | undefined
let catsApprovalBridge: CatsApprovalBridge | undefined
let catsAgentHostRunner: CatsAgentHostRunner | undefined
let remoteUnavailable: string | undefined
let remoteTray: Tray | undefined
let quitting = false
let desktopReady = false
let openRequested = !background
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
    remoteTray.setContextMenu(Menu.buildFromTemplate([{ label:t('Show Native Science'), click: showDesktop }, { label:t('Quit Native Science'), click: () => { quitting = true; app.quit() } }]))
    remoteTray.on('double-click', showDesktop)
  } else if (!enabled && remoteTray) { remoteTray.destroy(); remoteTray = undefined }
}
const sendMeter = new SendRateMeter()

// ============================================================================
// Wave 5B B-INDEX: final host wiring helpers.
// Assembly helpers kept in index.ts (no new writers): Items connector dispatch,
// read-only automation gate, RPC_META IPC gate + redaction, tidy-up / memory
// IPC passthrough, and five-tier permission validation.
// ============================================================================

/** The 14 Orca Items tool actions routed through the AgentHost connector bridge. */
const CATS_ITEMS_CONNECTOR_ACTIONS = [
  'items_list',
  'items_show',
  'items_add',
  'items_set',
  'items_comment',
  'items_done',
  'items_cancel',
  'items_link',
  'items_unlink',
  'items_reassign',
  'items_snooze',
  'items_unsnooze',
  'items_decide',
  'items_reopen',
] as const
type CatsItemsConnectorAction = (typeof CATS_ITEMS_CONNECTOR_ACTIONS)[number]
const CATS_ITEMS_CONNECTOR_ACTION_SET: ReadonlySet<string> = new Set(CATS_ITEMS_CONNECTOR_ACTIONS)

function isCatsItemsConnectorAction(action: string): action is CatsItemsConnectorAction {
  return CATS_ITEMS_CONNECTOR_ACTION_SET.has(action)
}

function requireCatsItemsInput(payload: Record<string, unknown>): Record<string, unknown> {
  const input = payload.input
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new CatsItemsError('invalid_request', 400, 'input must be an object for items_* actions')
  }
  return input as Record<string, unknown>
}

function requireCatsItemsUid(payload: Record<string, unknown>): string {
  const uid = typeof payload.item_uid === 'string' ? payload.item_uid.trim() : ''
  if (!uid) {
    throw new CatsItemsError('invalid_request', 400, 'item_uid is required for items_* actions')
  }
  return uid
}

/**
 * P4_ITEMS_UI P1: the 14 `items_*` connector actions must run through the canonical
 * main-process Items provider (`CatsItemsService.forCat(catId, runId)`), never through
 * the legacy sidecar connector endpoint. A missing provider / missing cat identity
 * fails loudly with a CatsItemsError code instead of silently falling back.
 */
async function dispatchCatsItemsConnectorAction(
  provider: Pick<CatsItemsService, 'forCat'> | null | undefined,
  action: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  if (!provider || typeof provider.forCat !== 'function') {
    throw new CatsItemsError('items_unavailable', 503, 'Cats Items provider unavailable')
  }
  const catId = typeof payload.cat_id === 'string' ? payload.cat_id.trim() : ''
  if (!catId) {
    throw new CatsItemsError('invalid_request', 400, 'cat_id is required for items_* actions')
  }
  const runId =
    typeof payload.run_id === 'string' && payload.run_id.trim() ? payload.run_id.trim() : undefined
  const service = provider.forCat(catId, runId)
  switch (action) {
    case 'items_list':
      return service.list((payload.query ?? {}) as ItemListQuery)
    case 'items_show':
      return service.show(requireCatsItemsUid(payload), (payload.page ?? undefined) as ItemShowPage | undefined)
    case 'items_add': {
      const idempotencyKey =
        typeof payload.idempotency_key === 'string' && payload.idempotency_key.trim()
          ? payload.idempotency_key
          : undefined
      return service.add(requireCatsItemsInput(payload) as unknown as AddItemInput, idempotencyKey)
    }
    case 'items_set':
      return service.set(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as SetItemInput)
    case 'items_comment':
      return service.comment(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as CommentItemInput)
    case 'items_done':
      return service.done(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as DoneItemInput)
    case 'items_cancel':
      return service.cancel(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as CancelItemInput)
    case 'items_link':
      return service.link(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as LinkItemInput)
    case 'items_unlink':
      return service.unlink(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as UnlinkItemInput)
    case 'items_reassign':
      return service.reassign(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as ReassignItemInput)
    case 'items_snooze':
      return service.snooze(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as SnoozeItemInput)
    case 'items_unsnooze':
      return service.unsnooze(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as UnsnoozeItemInput)
    case 'items_decide':
      return service.decide(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as DecideItemInput)
    case 'items_reopen':
      return service.reopen(requireCatsItemsUid(payload), requireCatsItemsInput(payload) as unknown as ReopenItemInput)
    default:
      throw new CatsItemsError('invalid_request', 400, `unsupported items action: ${action}`)
  }
}

/** Host-meta read-only state; unknown/failed reads fail closed (treated as read-only). */
function isCatsHostMetaReadOnly(): boolean {
  try {
    return catsHostMeta?.isReadOnly() === true
  } catch (error) {
    logger.warn('MainProcess', 'Failed to read Cats host meta read-only state', error)
    return true
  }
}

/** P3_RUNNER R3: never start automation scheduling on a read-only host meta store. */
function startCatsAutomationIfAllowed(): boolean {
  if (!catsAutomationRunner) return false
  if (isCatsHostMetaReadOnly()) {
    logger.warn(
      'MainProcess',
      'Cats automation scheduling disabled: host_meta.db is read-only (schema/write-floor newer than this build)'
    )
    return false
  }
  try {
    if (catsAutomationRunner.isRunning()) return true
    catsAutomationRunner.start()
    return true
  } catch (error) {
    logger.error('MainProcess', 'Cats automation runner failed to start', error)
    return false
  }
}

interface CatsHostStatusPayload {
  readOnly: boolean
  schemaVersion: number | null
}

/** Read-only / schema degraded status for the renderer. */
function getCatsHostStatusPayload(): CatsHostStatusPayload {
  try {
    if (!catsHostMeta) return { readOnly: false, schemaVersion: null }
    return { readOnly: catsHostMeta.isReadOnly(), schemaVersion: catsHostMeta.getSchemaVersion() }
  } catch {
    return { readOnly: true, schemaVersion: null }
  }
}

function sendCatsHostStatusToWindow(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send('cats-host:status-changed', getCatsHostStatusPayload())
  } catch {
    // window may be tearing down; status is also queryable via 'cats-host:status'
  }
}

function broadcastCatsHostStatus(): CatsHostStatusPayload {
  const payload = getCatsHostStatusPayload()
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.webContents.send('cats-host:status-changed', payload)
    } catch {
      // best-effort broadcast
    }
  }
  return payload
}

/** IPC callers are the local renderer, treated as the owner session on the ipc gateway. */
const IPC_OWNER_CALLER: RpcCaller = Object.freeze({
  gateway: 'ipc',
  actsFor: 'owner',
  deviceTrusted: true,
})

type CodedIpcError = Error & { code?: string; status?: number; rpcReason?: string }

function codedIpcError(code: string, message: string, status?: number): CodedIpcError {
  const error = new Error(message) as CodedIpcError
  error.code = code
  if (status !== undefined) error.status = status
  return error
}

/** RPC_META-driven gate: undeclared methods and refused verdicts throw before the handler runs. */
function guardDeclaredIpcRpc(method: string, caller: RpcCaller = IPC_OWNER_CALLER): RpcAccessDecision {
  const meta = getRpcMeta(method)
  const decision = decideRpcAccess(meta ?? method, caller)
  if (!decision.allowed) {
    const error = codedIpcError(
      decision.reason === 'rpc_not_declared' ? 'rpc_not_declared' : 'rpc_refused',
      `RPC refused: ${method} (${decision.reason})`,
      403
    )
    error.rpcReason = decision.reason
    throw error
  }
  return decision
}

/** Uniform redaction for every IPC failure produced by the gated handlers. */
function toRedactedIpcError(error: unknown): CodedIpcError {
  const source = error as { code?: unknown; status?: unknown } | null
  const redacted = new Error(redactClientError(error)) as CodedIpcError
  redacted.code = typeof source?.code === 'string' && source.code ? source.code : 'IPC_ERROR'
  if (typeof source?.status === 'number') redacted.status = source.status
  return redacted
}

interface GatedIpcFailure {
  ok: false
  status: number
  error: { code: string; message: string }
}

/**
 * B-INDEX-W6-FOLLOWUP: Electron's ipcMain.handle only serializes
 * `error.message` across the bridge — custom `code`/`status` fields on a thrown
 * Error are dropped. Gated handlers therefore resolve with a structured failure
 * envelope mirroring the sidecar passthrough shape; the message stays redacted
 * while the real code/status survive to the renderer.
 */
function toGatedIpcFailure(error: unknown): GatedIpcFailure {
  const redacted = toRedactedIpcError(error)
  const status =
    typeof redacted.status === 'number' && Number.isFinite(redacted.status) ? redacted.status : 500
  return {
    ok: false,
    status,
    error: { code: redacted.code || 'IPC_ERROR', message: redacted.message },
  }
}

function registerGatedIpcHandler(
  channel: string,
  rpcMethod: string,
  handler: (event: unknown, ...args: any[]) => unknown
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      guardDeclaredIpcRpc(rpcMethod)
      return await handler(event, ...args)
    } catch (error) {
      return toGatedIpcFailure(error)
    }
  })
}

/**
 * Permission value validation. Accepts the five-tier choices, the legacy three-tier
 * Cats values (mapped through the resolver) and the renderer's legacy runtime
 * PermissionMode strings (ask/plan/bypass/guarded). Anything else — including legacy
 * `read_only`, which cannot be represented losslessly in the five-tier store column —
 * is rejected before any store write happens.
 */
function validatePermissionChoiceInput(
  raw: unknown
): { ok: true; choice: PermissionChoice } | { ok: false; reason: string } {
  if (isPermissionChoice(raw)) return { ok: true, choice: raw }
  if (raw === 'controlled' || raw === 'workspace_write') {
    const resolved = resolveEffectivePermission({ agent: 'cats', legacyCatsPermissionMode: raw })
    if (resolved.reason === 'invalid_requested_mode' || resolved.readOnly) {
      return { ok: false, reason: 'invalid_requested_mode' }
    }
    return { ok: true, choice: resolved.effective }
  }
  switch (raw) {
    case 'ask':
    case 'plan':
      return { ok: true, choice: 'ask' }
    case 'guarded':
      return { ok: true, choice: 'auto' }
    case 'bypass':
      return { ok: true, choice: 'full-access' }
    default:
      return { ok: false, reason: 'invalid_requested_mode' }
  }
}

interface CatsPassthroughEnvelope<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: { code: string; message: string }
}

const CATS_IPC_ID_RE = /^[^\u0000-\u001f\u007f/\\]{1,200}$/

/** Validate + URL-encode a cat id for the sidecar HTTP passthrough (no traversal). */
function encodeCatsIpcCatId(raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!id || !CATS_IPC_ID_RE.test(id) || id === '.' || id === '..') {
    throw codedIpcError('invalid_request', 'invalid cat_id', 400)
  }
  return encodeURIComponent(id)
}

function clampCatsIpcLimit(raw: unknown): number {
  const numeric = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : 20
  return Math.max(1, Math.min(100, numeric))
}

function optionalCatsIpcBody(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw codedIpcError('invalid_request', 'request body must be a JSON object', 400)
  }
  return { ...(raw as Record<string, unknown>) }
}

/**
 * Minimal sidecar HTTP adapter used by cats-tidy:* / cats-memory:* IPC routes.
 * Main only forwards; the sidecar owns files/DB and enforces the owner/scoped
 * audience. Error codes are passed through with the message redacted.
 */
async function requestCatsSidecarPassthrough(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>
): Promise<CatsPassthroughEnvelope> {
  const manager = catsSidecar
  if (!manager) {
    return {
      ok: false,
      status: 503,
      error: { code: 'cats_unavailable', message: 'Cats sidecar is not initialized' },
    }
  }
  try {
    const response =
      body !== undefined ? await manager.request({ method, path, body }) : await manager.request({ method, path })
    const status = typeof response.status === 'number' ? response.status : response.ok ? 200 : 500
    if (response.ok) {
      return { ok: true, status, ...(response.data !== undefined ? { data: response.data } : {}) }
    }
    const code =
      response.error && typeof response.error.code === 'string' && response.error.code
        ? response.error.code
        : `http_${status}`
    const message = redactClientError(
      response.error && typeof response.error.message === 'string' && response.error.message
        ? response.error.message
        : `Cats request failed with status ${status}`
    )
    return {
      ok: false,
      status,
      ...(response.data !== undefined ? { data: response.data } : {}),
      error: { code, message },
    }
  } catch (error) {
    return { ok: false, status: 503, error: { code: 'cats_unavailable', message: redactClientError(error) } }
  }
}

// Default configuration path
const configPath = join(app.getPath('userData'), 'agent-config.json')
const browserModelPath = join(app.getPath('userData'), 'browser-model.txt')

async function loadConfig(): Promise<ProviderConfig> {
  let config: ProviderConfig
  try {
    const data = await fs.readFile(configPath, 'utf-8')
    config = JSON.parse(data)
  } catch {
    config = {
      model: 'deepseek-chat',
      temperature: 0.2
    }
  }

  // Auto migration / initialization of providers
  if (!config.providers || !Array.isArray(config.providers) || config.providers.length === 0) {
    const { createDefaultProviders } = await import('../shared/models')
    config.providers = createDefaultProviders(config)
  }

  const { findActiveModelAndProvider } = await import('../shared/models')
  let active = findActiveModelAndProvider(
    config.providers,
    config.activeModelId || config.model,
    config.activeProviderId
  )

  if (!active) {
    active = findActiveModelAndProvider(config.providers)
  }

  if (active) {
    config.activeModelId = active.model.id
    config.activeProviderId = active.provider.id
    config.model = active.model.id
    config.baseURL = active.provider.baseURL
    config.apiKey = active.provider.apiKey
    config.providerType = deriveProviderType(active.provider)
  }

  return config
}

async function saveConfig(config: ProviderConfig): Promise<boolean> {
  try {
    // Keep legacy fields in sync for backward compatibility
    if (config.providers && config.providers.length > 0) {
      const { findActiveModelAndProvider } = await import('../shared/models')
      const active = findActiveModelAndProvider(
        config.providers,
        config.activeModelId || config.model,
        config.activeProviderId
      )
      if (active) {
        config.baseURL = active.provider.baseURL
        config.apiKey = active.provider.apiKey
        config.model = active.model.id
        config.activeModelId = active.model.id
        config.activeProviderId = active.provider.id
        config.providerType = deriveProviderType(active.provider)
      }
    }

    if (agentHost) await agentHost.call('config.validate', config)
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

let catsPrewarmScheduled = false
// Warm the Cats sidecar in the background only after the main window is visible:
// never awaited on the startup/render path, failures are logged only (no dialog),
// and CATS_DISABLE_PREWARM=1 restores lazy on-demand startup.
function scheduleCatsPrewarm(): void {
  if (catsPrewarmScheduled) return
  if (process.env.CATS_DISABLE_PREWARM === '1') {
    logger.info('MainProcess', 'cats prewarm disabled by CATS_DISABLE_PREWARM=1')
    return
  }
  const manager = catsSidecar
  if (!manager) return
  catsPrewarmScheduled = true
  const startedAt = Date.now()
  setImmediate(() => {
    if (quitting) return
    try {
      void manager.ensureStarted()
        .then(status => {
          if (status.state === 'ready') {
            startCatsAutomationIfAllowed()
            logger.info('MainProcess', `cats prewarm ready in ${Date.now() - startedAt}ms`)
          } else if (status.state === 'error') {
            logger.warn('MainProcess', `cats prewarm failed: ${status.error || 'unknown error'}`)
          }
        })
        .catch(error => logger.error('MainProcess', 'cats prewarm failed', error))
    } catch (error) {
      logger.error('MainProcess', 'cats prewarm failed', error)
    }
  })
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
  scheduleCatsPrewarm()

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
        mainWindow.webContents.reload()
      }
      return
    }

    // Ctrl+Shift+R 硬刷新
    const isHardReload =
      (input.control || input.meta) && input.shift && input.key.toLowerCase() === 'r'

    if (isHardReload) {
      event.preventDefault()
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.reloadIgnoringCache()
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
        click: () => mainWindow?.webContents.reload()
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

  mainWindow.webContents.on('did-finish-load', () => {
    sendCatsHostStatusToWindow(mainWindow)
  })

  // Load HMR URL in development or index.html in production
  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/**
 * Wave 6A B-INDEX-W6 (C1): `tidy-draft` HostMessages bypass the agent event
 * stream and are compiled here through the owner-scoped sidecar tidy-up draft
 * endpoint. catId comes from the host-owned acts_for binding, never the renderer.
 */
const catsTidyDraftForwarder = new CatsTidyDraftForwarder({
  resolveCatId: sessionId => {
    try {
      return catsHostMeta?.getActsFor(sessionId)?.catId ?? null
    } catch {
      return null
    }
  },
  requestSidecar: (method, path, body) => requestCatsSidecarPassthrough(method, path, body),
  emitResult: payload => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('cats-tidy:result', payload)
  },
  warn: message => logger.warn('MainProcess', message),
})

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
  client.onCronRun = run => { void notifyCronRun(run).catch(error => logger.warn('MainProcess', 'cron notification unavailable', error)) }
  // Wave 6A B-INDEX-W6 (C1): tidy-draft goes only to the dedicated forwarder — it is
  // never folded into the agent:event-batch callback passed to AgentHostClient.
  client.onTidyDraft = message => { void catsTidyDraftForwarder.handle(message) }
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
  // B-INDEX (P4_RELAY): relay traffic, sidecar and automation start only when this
  // process owns the single-instance lock; a second launch never wires up the host.
  if (!hasSingleInstanceLock) return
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
  registerDocxIpc(() => mainWindow)
  registerSourceFileIpc(() => mainWindow, () => currentWorkspace, () => currentWorkspaceId)
  // 资料库:userData/library 为根的本地文档库(文件夹 + word/markdown/文本等增删改查)
  registerLibraryIpc(() => mainWindow, new LibraryService({ rootDir: join(app.getPath('userData'), 'library') }))
  const disposeTerminals = installTerminalBridge(ipcMain, () => mainWindow?.webContents, () => currentWorkspace, () => currentWorkspaceId)
  app.once('before-quit', disposeTerminals)
  // Construct the host client first so every IPC handler below is registered
  // before any window exists; actual host start happens after createWindow()
  // (fail-loud, never a windowless zombie — see startAgentHostSafely).
  agentHost = await createAgentHost()
  if (process.env.NEXUS_HOST_SMOKE === '1') (globalThis as any).__nexusHostTestClient = agentHost

  // Agent execution and durable session writes belong to the UtilityProcess.
  ipcMain.handle('agent:send-message', async (_, prompt: string, workspacePath?: string, sessionId?: string, displayPrompt?: string, attachments?: unknown[], submittedWorkspaceId?: string | null) => {
    // Only older callers omit a scope. A prepared turn must never inherit another
    // workspace after an asynchronous attachment read, even at the same path.
    const workspace = workspacePath?.trim() || (submittedWorkspaceId === undefined ? currentWorkspace : undefined)
    if (!workspace) throw new Error('Workspace directory unavailable')
    const workspaceId = submittedWorkspaceId === undefined ? currentWorkspaceId : submittedWorkspaceId ?? undefined
    await agentHost.ensureStarted()
    return agentHost.call('send', { prompt, displayPrompt, attachments, workspace, workspaceId, sessionId: sessionId?.trim() || randomUUID(), providerConfig: await loadConfig() })
  })
  ipcMain.handle('agent:abort', async (_, sessionId?: string) => { await agentHost.ensureStarted(); return agentHost.call('abort', { sessionId }) })
  ipcMain.handle('agent:respond-approval', async (_, requestId: string, approved: boolean, reason?: string, updatedInput?: Record<string, unknown>, decision?: ApprovalVerdict['decision'], rulePrefix?: string[], sessionId?: string, expectedRunId?: string) => {
    await agentHost.ensureStarted()
    return agentHost.call('approval', { sessionId, expectedRunId, requestId, verdict: { approved, reason, updatedInput, decision, rulePrefix } })
  })
  // B-INDEX (P0D WP3): RPC_META-driven gate + five-tier/legacy validation + redaction.
  // The validated choice is persisted to the host-meta settings store (single writer)
  // before the host runtime default is updated, so a rejected value never lands.
  registerGatedIpcHandler('agent:set-permission-mode', 'permission.set', async (_event, mode: PermissionMode) => {
    const validated = validatePermissionChoiceInput(mode)
    if (!validated.ok) {
      throw codedIpcError('invalid_permission_mode', `invalid permission mode: ${validated.reason}`, 400)
    }
    if (!catsHostMeta) {
      throw codedIpcError('cats_host_meta_unavailable', 'Cats host meta store is not initialized', 503)
    }
    catsHostMeta.setPermissionSettings({ agentPermissionDefault: validated.choice })
    await agentHost.ensureStarted()
    return agentHost.call('permission.set', mode)
  })
  registerGatedIpcHandler('agent:get-permission-mode', 'permission.get', async () => {
    await agentHost.ensureStarted()
    return agentHost.call('permission.get')
  })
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
    return loadConfig()
  })

  ipcMain.handle('agent:save-config', async (_, config: ProviderConfig) => {
    return saveConfig(config)
  })

  ipcMain.handle('agent:test-provider-connectivity', (_, params) => agentHost.call('provider.test', params))

  // 模型下拉的可用性校验（列表命中即确证，未命中逐个 ping；宿主侧缓存 10 分钟）
  ipcMain.handle('agent:provider-availability', (_, params?: { force?: boolean }) =>
    agentHost.call('provider.availability', params || {})
  )

  ipcMain.handle('agent:switch-model', async (_, modelId: string, providerId?: string) => {
    logger.info('IPC', `agent:switch-model requested: modelId="${modelId}", providerId="${providerId}"`)
    const config = await loadConfig()
    const { findActiveModelAndProvider } = await import('../shared/models')
    const active = findActiveModelAndProvider(config.providers, modelId, providerId)

    if (active) {
      config.activeModelId = active.model.id
      config.activeProviderId = active.provider.id
      config.model = active.model.id
      config.baseURL = active.provider.baseURL
      config.apiKey = active.provider.apiKey
      config.providerType = deriveProviderType(active.provider)
    } else {
      const { getModelDef } = await import('../shared/models')
      const modelDef = getModelDef(modelId)
      if (!modelDef) return false
      config.model = modelId
      config.activeModelId = modelId
      // ModelDef carries no apiFormat: map the 'anthropic' provider tag to Anthropic Messages so it
      // stays 'anthropic' under the shared rule; 'gemini' collapses to 'openai' (legacy fallback only).
      config.providerType = deriveProviderType({
        id: modelDef.provider,
        apiFormat: modelDef.provider === 'anthropic' ? 'anthropic_messages' : undefined
      })
    }

    await saveConfig(config)
    return true
  })

  // 思考强度持久化:聊天链路经 loadConfig() → providerConfig → LLMProvider 自动携带 reasoning_effort
  ipcMain.handle('agent:set-reasoning-effort', async (_, effort?: 'low' | 'medium' | 'high') => {
    const config = await loadConfig()
    if (effort) config.reasoningEffort = effort
    else delete config.reasoningEffort
    await saveConfig(config)
    return true
  })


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

  ipcMain.handle('session:list', async (_, workspace?: string, workspaceId?: string) => listSessionsGuarded(agentHost, workspace, workspaceId))
  ipcMain.handle('session:get', async (_, id: string) => { await agentHost.ensureStarted(); return agentHost.call('session.get', { id }) })
  ipcMain.handle('session:create', async (_, title?: string, workspace?: string, workspaceId?: string) => {
    const target = workspace || currentWorkspace
    const scope = workspaceId ?? (target === currentWorkspace ? currentWorkspaceId : undefined)
    await agentHost.ensureStarted()
    return agentHost.call('session.create', { title, workspace: target, workspaceId: scope })
  })
  ipcMain.handle('session:delete', async (_, id: string) => { await agentHost.ensureStarted(); return agentHost.call('session.delete', { id }) })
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

  registerRemoteIPC(() => remoteService, () => remoteUnavailable)
  registerBrowserIpc()
  // Cats sidecar bridge (Batch 1, Slice A): credentials and the Python process
  // stay in the main process; renderer only sees sanitized IPC results.
  catsApprovalBridge = new CatsApprovalBridge({
    onUpdated: payload => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('cats-approval:updated', payload)
        }
      }
    },
  })
  catsAgentHostRunner = new CatsAgentHostRunner({
    agentHost,
    approvalBridge: catsApprovalBridge,
    getProviderConfig: loadConfig,
  })
  // J2Y/NEW-01: production runs exclusively through agentHostRunner. Do NOT
  // wire the legacy CatsToolBroker / mcp.catsCall tool-RPC bridge into the
  // sidecar here: agentHost mode must not expose a second tool execution stack
  // that bypasses AgentHost PermissionEngine/allowlist/approval.
  // P2-C (B-ITEMS-HOST): shared owner-scoped Items service. Also the provider for
  // the 14 `items_*` connector actions routed through `agentHost.catsConnectorBridge`.
  let catsItemsOwnerService: CatsItemsService | undefined
  const getCatsItemsOwnerService = (): CatsItemsService | null => {
    if (!catsSidecar) return null
    if (!catsItemsOwnerService) catsItemsOwnerService = new CatsItemsService(catsSidecar)
    return catsItemsOwnerService
  }
  // B-INDEX-W6-FOLLOWUP (B-PACKAGE): resolve the runtime once and pass all
  // three paths explicitly. Packaged builds use <resources>/cats-runtime
  // (cats source + staged python + site-packages); dev keeps the legacy
  // .venv / CATS_REPO_PATH / CATS_PYTHON layout.
  const catsRuntimePaths = resolveCatsRuntimePaths({
    env: process.env,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  })
  catsSidecar = new CatsSidecarManager({
    dataDir: join(app.getPath('userData'), 'cats'),
    configPath: join(app.getPath('userData'), 'agent-config.json'),
    scriptPath: catsRuntimePaths.scriptPath,
    catsRepoPath: catsRuntimePaths.catsRepoPath,
    pythonPath: catsRuntimePaths.pythonPath,
    agentHostRunner: catsAgentHostRunner,
    onReady: () => {
      startCatsAutomationIfAllowed()
      void syncFeishuWsConnections?.()
    },
  })
  agentHost.catsMailBridge = {
    call: async (action, payload) => {
      const result = await catsSidecar!.callMail(action, payload, {
        catId: typeof payload.cat_id === 'string' ? payload.cat_id : undefined,
        runId: typeof payload.run_id === 'string' ? payload.run_id : undefined,
      })
      if (!result.ok) {
        const code = result.error?.code || `http_${result.status}`
        const message = result.error?.message || 'Cat Mail request failed'
        throw new Error(`${code}: ${message}`)
      }
      return result.data
    },
  }
  agentHost.catsConnectorBridge = {
    call: async (action, payload) => {
      const record = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {}
      // B-INDEX (P4_ITEMS_UI P1): the 14 Orca Items actions are dispatched to the
      // canonical main-process Items provider (CatsItemsService.forCat). They never
      // fall through to the legacy sidecar connector endpoint; a missing provider
      // throws CatsItemsError('items_unavailable').
      if (isCatsItemsConnectorAction(action)) {
        return dispatchCatsItemsConnectorAction(getCatsItemsOwnerService(), action, record)
      }
      const result = await catsSidecar!.callConnectorTool(action, payload, {
        catId: typeof payload.cat_id === 'string' ? payload.cat_id : undefined,
        runId: typeof payload.run_id === 'string' ? payload.run_id : undefined,
      })
      if (!result.ok) {
        const code = result.error?.code || `http_${result.status}`
        const message = result.error?.message || 'Cat connector request failed'
        throw new Error(`${code}: ${message}`)
      }
      return result.data
    },
  }
  // D1: `catsHostMeta` must exist before `CatsAutomationRunner` is constructed.
  // The full P0B host store (`CatsAutomationHostStore`) is injected via `runStore`;
  // the legacy `runtimeStore` projection below is kept only for compatibility.
  // Initialise the store first, then hand it to the runner as `runStore`.
  catsHostMeta = new CatsHostMetaStore({ dataDir: join(app.getPath('userData'), 'cats') })
  catsHostMeta.init()
  // B-INDEX (P3_RUNNER R3 / P0D): a read-only host_meta (newer schema/write floor)
  // disables automation scheduling and relay recovery instead of failing per write.
  if (isCatsHostMetaReadOnly()) {
    logger.warn(
      'MainProcess',
      `Cats host_meta.db is read-only (schema=${getCatsHostStatusPayload().schemaVersion ?? 'unknown'}): automation scheduling and relay recovery are disabled`
    )
  }
  try {
    const recoveredInterruptedTurns = catsHostMeta.recoverInterruptedGroupTurns()
    if (recoveredInterruptedTurns > 0) {
      logger.warn(
        'MainProcess',
        `Recovered ${recoveredInterruptedTurns} interrupted group turn(s) on startup`
      )
    }
  } catch (error) {
    logger.warn('MainProcess', 'Failed to recover interrupted group turns', error)
  }
  catsAutomationRunner = new CatsAutomationRunner({
    apiClient: {
      request: <T = unknown>(req: Parameters<CatsSidecarManager['request']>[0]) =>
        catsSidecar!.request(req) as Promise<{
          ok: boolean
          status: number
          data?: T
          error?: { code: string; message: string }
        }>,
    },
    // G-13: keep automation failure backoff/pause state across restarts.
    runtimeStore: {
      loadAll: () => catsHostMeta?.listAutomationRuntime() ?? [],
      save: state => catsHostMeta?.saveAutomationRuntime(state),
    },
    // C3 ledger wired into production (initialised above): every automation run records a
    // `running` row and its terminal patch into `automation_runs`.
    runStore: catsHostMeta,
  })
  ipcMain.handle('cats-approval:list-pending', (_event, catId?: string) =>
    catsApprovalBridge!.listPending(catId)
  )
  // C2 (B4b): read-only approval/ask history for renderer visibility of unanswered/expired asks.
  // Bridge.list() semantics stay untouched; filtering/sorting/limit happen here at the IPC boundary.
  ipcMain.handle('cats-approval:list-history', (_event, catId?: string) => {
    const filterCatId = typeof catId === 'string' && catId.trim() ? catId.trim() : null
    const entries = catsApprovalBridge?.list() ?? []
    const history: CatsApprovalHistoryItem[] = []
    for (const entry of entries) {
      if (filterCatId && entry.cat_id !== filterCatId) continue
      history.push({
        approval_id: entry.approval_id,
        run_id: entry.run_id,
        cat_id: entry.cat_id,
        tool_call_id: entry.tool_call_id,
        tool_name: entry.tool_name,
        normalized_args_hash: entry.normalized_args_hash,
        workspace_path: entry.workspace_path,
        permission_mode: entry.permission_mode,
        args_preview: entry.args_preview,
        ...(entry.tool_args !== undefined ? { tool_args: entry.tool_args } : {}),
        ...(entry.updated_input !== undefined ? { updated_input: entry.updated_input } : {}),
        created_at: entry.created_at,
        expires_at: entry.expires_at,
        status: entry.status,
        ...(entry.resolved_at !== undefined ? { resolved_at: entry.resolved_at } : {}),
        ...(entry.resolved_by !== undefined ? { resolved_by: entry.resolved_by } : {}),
        ...(entry.expired_reason !== undefined ? { expired_reason: entry.expired_reason } : {}),
        ...(entry.cancel_reason !== undefined ? { cancel_reason: entry.cancel_reason } : {}),
        ...(entry.consumed_at !== undefined ? { consumed_at: entry.consumed_at } : {}),
      })
    }
    history.sort((a, b) => {
      if (b.created_at !== a.created_at) return b.created_at - a.created_at
      return (b.resolved_at ?? 0) - (a.resolved_at ?? 0)
    })
    return history.slice(0, 50)
  })
  ipcMain.handle('cats-approval:decide', (_event, input: CatsApprovalDecideInput) =>
    catsApprovalBridge!.decideApproval(input)
  )
  // F2: 用户主动取消一条 pending 的审批/提问；只允许 pending→cancelled，终态幂等返回当前状态。
  // 失败/非法入参不抛 IPC 错误，返回 { ok:false } 供渲染层轻提示降级；不改 list-history 只读边界。
  ipcMain.handle('cats-approval:cancel', (_event, approvalId: unknown) => {
    try {
      if (typeof approvalId !== 'string' || !approvalId.trim()) {
        return { ok: false, error: 'invalid_approval_id' }
      }
      if (!catsApprovalBridge) {
        return { ok: false, error: 'approval_bridge_unavailable' }
      }
      const record = catsApprovalBridge.cancelApproval(approvalId.trim(), 'user')
      if (!record) {
        return { ok: false, error: 'approval_not_found' }
      }
      return {
        ok: record.status === 'cancelled',
        status: record.status,
        ...(record.cancel_reason !== undefined ? { cancel_reason: record.cancel_reason } : {}),
        ...(record.resolved_by !== undefined ? { resolved_by: record.resolved_by } : {}),
      }
    } catch {
      return { ok: false, error: 'approval_cancel_failed' }
    }
  })
  ipcMain.handle('cats:status', () => catsSidecar!.getStatus())
  ipcMain.handle('cats:ensure-started', async () => {
    const status = await catsSidecar!.ensureStarted()
    if (status.state === 'ready') {
      startCatsAutomationIfAllowed()
      void syncFeishuWsConnections?.()
    }
    return status
  })
  ipcMain.handle('cats:request', async (_event, req: Parameters<CatsSidecarManager['request']>[0]) => {
    // B-IPC-GATE (Wave 7A): explicit method+pathname allowlist BEFORE any sidecar contact.
    // Rejected/malformed requests return a CatsBridgeResponse-compatible failure envelope
    // directly and never reach catsSidecar.request, automation, WS sync or resume side effects.
    const gateDecision = evaluateCatsIpcRequest(req)
    if (!gateDecision.allowed) {
      return createCatsIpcGateRejection(gateDecision)
    }
    const response = await catsSidecar!.request(req)
    if (catsSidecar!.getStatus().state === 'ready') {
      startCatsAutomationIfAllowed()
      // Batch REL-2: connector create/update/delete should reconcile WS clients.
      const reqPath = typeof req?.path === 'string' ? req.path : ''
      const reqMethod = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET'
      if (reqMethod !== 'GET' && reqPath.includes('/connectors')) {
        void syncFeishuWsConnections?.()
      }
      // CATS-010: re-enabling a failure-paused automation clears its backoff/pause.
      if (response.ok && reqMethod === 'PATCH') {
        const automationMatch = /\/automations\/([^/]+)$/.exec(reqPath)
        const body =
          req && typeof req.body === 'object' && req.body !== null
            ? (req.body as Record<string, unknown>)
            : null
        if (automationMatch && body && body.enabled === true) {
          try {
            catsAutomationRunner?.resumeAutomation(decodeURIComponent(automationMatch[1]))
          } catch {
            // ignore malformed automation ids in best-effort resume
          }
        }
      }
    }
    return response
  })
  // P2-C (B-ITEMS-HOST): typed Orca Items IPC (18 `cats-items:*` channels).
  // The shared owner-scoped service injects identity headers from main context
  // only; `cats-items:mail-sent` is restricted to the owner/internal service
  // path (no cat-scoped service, no renderer-supplied headers).
  registerCatsItemsIpc(ipcMain, {
    getService: getCatsItemsOwnerService,
    getMailSentService: getCatsItemsOwnerService,
  })
  ipcMain.handle('cats:sse-open', (event, params: { subId?: string; catId?: string; lastEventId?: string }) =>
    catsSidecar!.openSse(params?.subId ?? '', params ?? {}, event.sender)
  )
  ipcMain.handle('cats:sse-close', (_event, subId: string) => catsSidecar!.closeSse(subId))
  const catsWorktreeBridge = new CatsWorktreeBridge(app.getPath('userData'))
  ipcMain.handle('cats:worktree:prepare', (_event, input) => catsWorktreeBridge.prepare(input))
  ipcMain.handle('cats:worktree:archive', (_event, input) => catsWorktreeBridge.archive(input))
  ipcMain.handle('cats:worktree:status', (_event, input) => catsWorktreeBridge.status(input))
  ipcMain.handle('cats:worktree:merge', (_event, input) => catsWorktreeBridge.mergeWorktree(input))
  ipcMain.handle('cats-meta:list-templates', () => catsHostMeta!.listTemplates())
  ipcMain.handle('cats-meta:save-custom-template', (_event, input) => catsHostMeta!.saveCustomTemplate(input))
  ipcMain.handle('cats-meta:delete-custom-template', (_event, templateId: string) => catsHostMeta!.deleteCustomTemplate(templateId))
  ipcMain.handle('cats-meta:list-cat-meta', () => catsHostMeta!.listCatMeta())
  ipcMain.handle('cats-meta:get-cat-meta', (_event, catId: string) => catsHostMeta!.getCatMeta(catId))
  ipcMain.handle('cats-meta:upsert-cat-meta', (_event, input) => catsHostMeta!.upsertCatMeta(input))
  ipcMain.handle('cats-meta:upload-avatar', (_event, input) => catsHostMeta!.uploadAvatar(input))
  ipcMain.handle('cats-meta:upload-avatar-bytes', (_event, input) => catsHostMeta!.uploadAvatarBytes(input))
  ipcMain.handle('cats-meta:get-avatar-data-url', (_event, hash: string) => catsHostMeta!.getAvatarDataUrl(hash))
  ipcMain.handle('cats-meta:delete-cat-meta', (_event, catId: string) => catsHostMeta!.deleteCatMeta(catId))
  ipcMain.handle('cats-meta:reconcile-orphans', (_event, liveCatIds: string[]) => catsHostMeta!.reconcileOrphans(liveCatIds))
  ipcMain.handle('cats-meta:list-group-meta', () => catsHostMeta!.listGroupMeta())
  ipcMain.handle('cats-meta:upsert-group-meta', (_event, input) => catsHostMeta!.upsertGroupMeta(input))
  ipcMain.handle('cats-meta:delete-group-meta', (_event, groupId: string) => catsHostMeta!.deleteGroupMeta(groupId))
  ipcMain.handle('cats-meta:get-cat-preferences', (_event, catId: string) => catsHostMeta!.getCatPreferences(catId))
  ipcMain.handle('cats-meta:update-cat-preferences', (_event, input) => catsHostMeta!.updateCatPreferences(input))
  ipcMain.handle('cats-meta:mark-group-user-message', (_event, groupId: string, messageId: string) => {
    catsHostMeta!.markGroupUserMessage(groupId, messageId)
  })
  ipcMain.handle('cats-meta:list-group-user-messages', (_event, groupId: string) => catsHostMeta!.listGroupUserMessages(groupId))
  ipcMain.handle('cats-meta:list-group-message-durations', (_event, groupId: string) =>
    catsHostMeta!.listGroupMessageDurations(groupId)
  )
  ipcMain.handle('cats-meta:list-group-message-runs', (_event, groupId: string) =>
    catsHostMeta!.listGroupMessageRuns(groupId)
  )
  // B-INDEX (Wave5B #4/#5/#6): RPC_META-gated IPC for cat-level permission settings,
  // tidy-up / memory passthrough and host read-only status. Every route is owner-scoped
  // on the ipc gateway; undeclared methods are refused; rejects are redacted with codes kept.
  registerGatedIpcHandler('cats-meta:set-cat-permission-mode', 'permission.set', (_event, catId: unknown, permissionMode: unknown) => {
    if (!catsHostMeta) {
      throw codedIpcError('cats_host_meta_unavailable', 'Cats host meta store is not initialized', 503)
    }
    const id = typeof catId === 'string' ? catId.trim() : ''
    if (!id) throw codedIpcError('invalid_request', 'cat_id is required', 400)
    let value: PermissionChoice | null = null
    if (permissionMode !== null) {
      const validated = validatePermissionChoiceInput(permissionMode)
      if (!validated.ok) {
        throw codedIpcError('invalid_permission_mode', `invalid permission mode: ${validated.reason}`, 400)
      }
      value = validated.choice
    }
    const updated = catsHostMeta.setCatPermissionMode(id, value)
    if (!updated) {
      throw codedIpcError('cat_not_found', `cat not found: ${id}`, 404)
    }
    return { ok: true, cat_id: id, permission_mode: value }
  })
  registerGatedIpcHandler('cats-tidy:get', 'cats.tidy.get', async (_event, catId: unknown, limit?: unknown) => {
    const id = encodeCatsIpcCatId(catId)
    return requestCatsSidecarPassthrough('GET', `/api/cats/${id}/tidy-up?limit=${clampCatsIpcLimit(limit)}`)
  })
  registerGatedIpcHandler('cats-tidy:runs', 'cats.tidy.get', async (_event, catId: unknown, limit?: unknown) => {
    const id = encodeCatsIpcCatId(catId)
    return requestCatsSidecarPassthrough('GET', `/api/cats/${id}/tidy-up/runs?limit=${clampCatsIpcLimit(limit)}`)
  })
  registerGatedIpcHandler('cats-tidy:now', 'cats.tidy.now', async (_event, catId: unknown, payload?: unknown) => {
    const id = encodeCatsIpcCatId(catId)
    return requestCatsSidecarPassthrough('POST', `/api/cats/${id}/tidy-up/now`, optionalCatsIpcBody(payload))
  })
  registerGatedIpcHandler('cats-tidy:undo', 'cats.tidy.undo', async (_event, catId: unknown, payload?: unknown) => {
    const id = encodeCatsIpcCatId(catId)
    const body = optionalCatsIpcBody(payload)
    if (body.run_id !== undefined && body.run_id !== null) {
      if (typeof body.run_id !== 'string' || !body.run_id.trim()) {
        throw codedIpcError('invalid_request', 'run_id must be a non-empty string', 400)
      }
      body.run_id = body.run_id.trim()
    } else {
      delete body.run_id
    }
    return requestCatsSidecarPassthrough('POST', `/api/cats/${id}/tidy-up/undo`, body)
  })
  registerGatedIpcHandler('cats-memory:history', 'cats.memory.history', async (_event, catId: unknown, limit?: unknown) => {
    const id = encodeCatsIpcCatId(catId)
    return requestCatsSidecarPassthrough('GET', `/api/cats/${id}/memory/history?limit=${clampCatsIpcLimit(limit)}`)
  })
  registerGatedIpcHandler('cats-memory:undo', 'cats.memory.undo', async (_event, catId: unknown, payload?: unknown) => {
    const id = encodeCatsIpcCatId(catId)
    const body = optionalCatsIpcBody(payload)
    const rowId = body.row_id
    if (typeof rowId !== 'string' || !rowId.trim()) {
      throw codedIpcError('invalid_request', 'row_id is required', 400)
    }
    return requestCatsSidecarPassthrough('POST', `/api/cats/${id}/memory/undo`, { row_id: rowId.trim() })
  })
  registerGatedIpcHandler('cats-host:status', 'host.runtime.status', () => getCatsHostStatusPayload())
  // D1: read-only automation_runs ledger query for the renderer history view.
  // Never writes, retries or deletes; bad filters are ignored and limit is clamped to 100.
  ipcMain.handle('cats-automation:list-runs', (_event, filter?: CatsAutomationRunFilter) => {
    try {
      const raw = filter && typeof filter === 'object' ? filter : undefined
      const safeFilter: CatsAutomationRunFilter | undefined = raw
        ? {
            ...(typeof raw.catId === 'string' ? { catId: raw.catId } : {}),
            ...(typeof raw.automationId === 'string' ? { automationId: raw.automationId } : {}),
            ...(typeof raw.limit === 'number' && Number.isFinite(raw.limit)
              ? { limit: Math.min(100, Math.max(1, Math.floor(raw.limit))) }
              : {}),
          }
        : undefined
      const runs = catsHostMeta?.listAutomationRuns(safeFilter) ?? []
      return Array.isArray(runs) ? runs.slice(0, 100) : []
    } catch {
      return []
    }
  })
  catsGroupRelay = new CatsGroupRelayService({
    metaStore: catsHostMeta,
    apiClient: {
      request: <T = unknown>(req: Parameters<CatsSidecarManager['request']>[0]) =>
        catsSidecar!.request(req) as Promise<{
          ok: boolean
          status: number
          data?: T
          error?: { code: string; message: string }
        }>,
    },
    onTurnUpdated: turn => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('cats:group-turn-updated', turn)
        }
      }
    },
  })
  // B-INDEX (P4_RELAY G2 / P0C W11): one-shot startup recovery for the group relay.
  // Only after the single-instance lock is held; never awaited on the startup path.
  // The legacy store recovery call above already ran the store pass for legacy rows
  // (idempotent); this pass hands the `launch` verdicts to the relay so every pending
  // turn is scheduled once. Read-only stores skip it.
  if (!hasSingleInstanceLock) {
    logger.warn('MainProcess', 'Cats group relay startup recovery skipped: single-instance lock not held')
  } else if (isCatsHostMetaReadOnly()) {
    logger.warn('MainProcess', 'Cats group relay startup recovery skipped: host_meta.db is read-only')
  } else {
    const relayForRecovery = catsGroupRelay
    void relayForRecovery
      .recoverGroupStateAndResume()
      .then(report => {
        logger.info(
          'MainProcess',
          `Cats group relay startup recovery: settled=${report.settled} strand=${report.strand} unverifiable=${report.unverifiable} launch=${report.launch.length} legacyRecovered=${report.legacyRecovered}`
        )
      })
      .catch(error => {
        logger.warn('MainProcess', 'Cats group relay startup recovery failed', error)
      })
  }
  feishuWsService = new FeishuWsService({
    onMessageWake: async event => {
      const result = await catsSidecar!.pushFeishuWsEvent(event.catId, {
        connector_id: event.connectorId,
        event_id: event.eventId,
        message_id: event.messageId,
        sender_open_id: event.senderOpenId,
        chat_id: event.chatId,
        chat_type: event.chatType,
        mentions: event.mentions,
        content: event.text || event.rawContent,
      })
      if (!result.ok) {
        logger.warn(
          'MainProcess',
          `Feishu WS event enqueue failed connector=${event.connectorId} status=${result.status}: ${
            result.error?.message || 'unknown error'
          }`
        )
        return false
      }
      return true
    },
    onStopRequested: event => {
      // REL-2b R4: no active-run cancellation handler is wired yet (the card
      // turnId is not a group-relay turn id and there is no renderer listener).
      // Report honestly so the card shows "No active turn to stop." instead of
      // claiming a fake "Stopping…".
      logger.info(
        'MainProcess',
        `Feishu stop requested but no active-run cancellation handler is wired cat=${event.catId} connector=${event.connectorId} turn=${event.turnId ?? ''} message=${event.openMessageId}`
      )
      return false
    },
  })
  let feishuWsSyncRequested = false
  let feishuWsSyncInFlight: Promise<void> | null = null
  syncFeishuWsConnections = () => {
    feishuWsSyncRequested = true
    if (feishuWsSyncInFlight) return feishuWsSyncInFlight
    feishuWsSyncInFlight = (async () => {
      try {
        while (feishuWsSyncRequested) {
          feishuWsSyncRequested = false
          if (!catsSidecar || !feishuWsService) return
          const result = await catsSidecar.getFeishuWsConfigs()
          if (!result.ok || !result.data) {
            if (!feishuWsSyncRequested) return
            continue
          }
          const rawList = (result.data as { connectors?: unknown }).connectors
          if (!Array.isArray(rawList)) {
            if (!feishuWsSyncRequested) return
            continue
          }
          const configs: FeishuWsAppConfig[] = rawList
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
            .map(item => ({
              connectorId: typeof item.connector_id === 'string' ? item.connector_id : '',
              catId: typeof item.cat_id === 'string' ? item.cat_id : '',
              appId: typeof item.app_id === 'string' ? item.app_id : '',
              appSecret: typeof item.app_secret === 'string' ? item.app_secret : '',
              region: typeof item.region === 'string' ? item.region : 'feishu',
              ownerOpenId: typeof item.owner_open_id === 'string' ? item.owner_open_id : '',
              allowMembers: Array.isArray(item.allow_members)
                ? item.allow_members
                    .filter(
                      (member): member is Record<string, unknown> =>
                        Boolean(member) && typeof member === 'object'
                    )
                    .map(member => ({
                      kind: (member.kind === 'group' ? 'group' : 'person') as 'group' | 'person',
                      id: typeof member.id === 'string' ? member.id : '',
                    }))
                    .filter(member => member.id.length > 0)
                : [],
              allowAllSenders: item.allow_all_senders === true,
            }))
          // A newer sync trigger arrived while configs were in flight: discard
          // this possibly stale snapshot and fetch the latest one.
          if (feishuWsSyncRequested) continue
          await feishuWsService.syncApps(configs)
        }
      } catch (error) {
        logger.warn('MainProcess', 'Feishu WS config sync failed', error)
      } finally {
        feishuWsSyncInFlight = null
      }
    })()
    return feishuWsSyncInFlight
  }
  if (catsSidecar.getStatus().state === 'ready') {
    void syncFeishuWsConnections()
  }
  ipcMain.handle('cats-relay:get-prefs', (_event, groupId: string) => catsGroupRelay!.getPrefs(groupId))
  ipcMain.handle('cats-relay:set-prefs', (_event, input) => catsGroupRelay!.setPrefs(input))
  ipcMain.handle('cats-relay:start-turn', (_event, input) => catsGroupRelay!.startGroupTurn(input))
  ipcMain.handle('cats-relay:start-mentions-turn', (_event, input) => catsGroupRelay!.startMentionsTurn(input))
  ipcMain.handle('cats-relay:cancel-turn', (_event, turnId: string) => catsGroupRelay!.cancelTurn(turnId))
  ipcMain.handle('cats-relay:list-turns', (_event, groupId: string, limit?: number) => catsGroupRelay!.listTurns(groupId, limit))
  desktopReady = true
  // B-INDEX: push the host_meta read-only status snapshot once the desktop shell is ready.
  broadcastCatsHostStatus()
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
  // P0: --native-science-background 常驻启动不会 createWindow()，需在此主动走
  // Cats 预热路径；sidecar ready 后由既有 onReady 钩子拉起自动化 runner 与飞书 WS。
  // scheduleCatsPrewarm() 自带 once 守卫（catsPrewarmScheduled），之后用户开窗触发
  // createWindow() 不会二次启动；普通模式下 createWindow() 已先调度，此处为空操作。
  // 放在 remoteService 初始化之前，避免后台模式下远程服务网络初始化拖慢 sidecar 启动。
  if (shouldStartCatsHeadlessly({ background, remoteServiceEnabled: remoteService?.status().enabled === true })) {
    scheduleCatsPrewarm()
  }
  const controlOrigin = process.env.NEXUS_CONTROL_ORIGIN || __NEXUS_CONTROL_ORIGIN__
  if (controlOrigin) {
    try {
      const service = new RemoteService(controlOrigin, join(app.getPath('userData'), 'remote-vault.enc'), agentHost, () => currentWorkspace, updateRemoteTray, sessionId => resolveRemoteActsFor(catsHostMeta, sessionId))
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
  quitting = true
  if (shutdownComplete) return
  event.preventDefault()
  if (shutdownStarted) return
  shutdownStarted = true
  try { catsAutomationRunner?.stop() } catch {}
  try { feishuWsService?.stopAll() } catch {}
  const deadline = setTimeout(() => { void agentHost?.forceStop().finally(() => { shutdownComplete = true; app.exit(0) }) }, 60000)
  void Promise.all([remoteService?.stop(), agentHost?.shutdown(), browserHost?.shutdown(), catsSidecar?.stop()]).catch(error => logger.error('MainProcess', 'Host shutdown failed', error)).finally(() => {
    try { catsApprovalBridge?.dispose() } catch {}
    try { catsGroupRelay?.dispose() } catch {}
    try { catsHostMeta?.close() } catch {}
    clearTimeout(deadline); shutdownComplete = true; app.quit()
  })
})
