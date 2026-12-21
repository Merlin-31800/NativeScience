import { contextBridge, ipcRenderer, webFrame } from 'electron'
import { AgentEvent, ProviderConfig, IElectronAPI, PermissionMode, CronRun, ChatAttachment, ApprovalVerdict } from '../shared/types'
import type { GroupTurnRecord } from '../shared/catsRelay'
import type { CatsApprovalUpdatedEvent } from '../shared/catsApproval'
import type { CatsAutomationRunFilter } from '../shared/catsAutomation'
import { CATS_ITEMS_CHANNELS, type CatsItemsBridge } from '../shared/catsItems'
import type { CatsSseEventPayload, CatsSseErrorPayload, CatsHostRuntimeStatus } from '../shared/catsBridgeTypes'
import { encodeMemoryApiError } from '../shared/memory'
import { encodeLibraryApiError } from '../shared/library'
import { sourceFiles } from './sourceFiles'

// Cats bridge contracts live in `src/shared/catsBridgeTypes.ts` so preload and
// renderer share one source of truth (including the `IElectronAPI` module
// augmentation and the `catsAutomation` surface). Re-exported here for existing
// imports. The declaration-only `src/preload/index.d.ts` shadow declaration was
// deleted (batch J2N); the module augmentation is maintained only in
// `src/shared/catsBridgeTypes.ts`, and this file is the sole preload implementation.
export type {
  CatsBridgeState,
  CatsBridgeStatus,
  CatsHttpMethod,
  CatsBridgeRequest,
  CatsBridgeErrorInfo,
  CatsBridgeResponse,
  CatsSseOpenParams,
  CatsSseEventPayload,
  CatsSseErrorPayload,
  CatsBridge,
  CatsRelayBridgeWithEvents,
  CatsMetaBridge,
  CatsHostPassthroughEnvelope,
  CatsTidyBridge,
  CatsTidyErrorDetail,
  CatsTidyWriteRecord,
  CatsTidyResult,
  CatsTidyRunRecord,
  CatsTidyRunsResponse,
  CatsMemoryBridge,
  CatsMemoryHistoryRecordView,
  CatsMemoryHistoryResult,
  CatsMemoryUndoResult,
  CatsHostBridge,
  CatsHostRuntimeStatus,
  CatsSetCatPermissionModeResult,
} from '../shared/catsBridgeTypes'

async function memoryInvoke(method: string, params: unknown): Promise<any> {
  const response = await ipcRenderer.invoke(`memory:${method}`, params)
  if (!response.ok) throw new Error(encodeMemoryApiError(response.error.status ?? 500, response.error.message))
  return response.result
}

async function libraryInvoke(method: string, params: unknown): Promise<any> {
  const response = await ipcRenderer.invoke(`library:${method}`, params)
  if (!response.ok) throw new Error(encodeLibraryApiError(response.error.status ?? 500, response.error.message))
  return response.result
}

async function gitQuery<T>(name:'status'|'diff'|'mutate', input:unknown): Promise<T> {
  const reply = await ipcRenderer.invoke('source-file:git-' + name,input)
  if (!reply.ok) throw new Error(reply.error)
  return reply.value
}

// P2-C (B-ITEMS-HOST): typed Orca Items bridge. Each method maps 1:1 to one
// `cats-items:*` IPC channel and resolves with the `{ok,data}|{ok,error}`
// envelope. No arbitrary path/method/header entry is exposed; identity headers
// are injected by the main process only.
const catsItemsBridge: CatsItemsBridge = {
  list: query => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.list, { query }),
  show: (id, page) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.show, { id, page }),
  add: (input, idempotencyKey) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.add, { input, idempotencyKey }),
  set: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.set, { id, input }),
  comment: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.comment, { id, input }),
  done: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.done, { id, input }),
  cancel: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.cancel, { id, input }),
  link: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.link, { id, input }),
  unlink: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.unlink, { id, input }),
  reassign: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.reassign, { id, input }),
  snooze: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.snooze, { id, input }),
  unsnooze: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.unsnooze, { id, input }),
  decide: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.decide, { id, input }),
  reopen: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.reopen, { id, input }),
  opened: (id, input) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.opened, { id, input }),
  events: (id, page) => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.events, { id, page }),
  listOwedMail: query => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.mailOwed, { query }),
  markMailSent: eventId => ipcRenderer.invoke(CATS_ITEMS_CHANNELS.mailSent, { eventId }),
}

const api: IElectronAPI = {
  sourceFiles,
  catsItems: catsItemsBridge,
  cats: {
    getStatus: () => ipcRenderer.invoke('cats:status'),
    ensureStarted: () => ipcRenderer.invoke('cats:ensure-started'),
    request: req => ipcRenderer.invoke('cats:request', req),
    openSse: params => ipcRenderer.invoke('cats:sse-open', params),
    closeSse: subId => ipcRenderer.invoke('cats:sse-close', subId),
    onSseEvent: callback => {
      const handler = (_event: unknown, payload: CatsSseEventPayload) => callback(payload)
      ipcRenderer.on('cats:sse-event', handler)
      return () => {
        ipcRenderer.removeListener('cats:sse-event', handler)
      }
    },
    onSseError: callback => {
      const handler = (_event: unknown, payload: CatsSseErrorPayload) => callback(payload)
      ipcRenderer.on('cats:sse-error', handler)
      return () => {
        ipcRenderer.removeListener('cats:sse-error', handler)
      }
    },
    // Wave 6A B-PRELOAD-UI: expose the RPC_META-gated tidy / memory / host status /
    // cat permission channels on the existing `window.electronAPI.cats` bridge.
    // Channel shapes match src/main/index.ts; no renderer path/header building.
    tidy: {
      get: (catId: string, limit?: number) => ipcRenderer.invoke('cats-tidy:get', catId, limit),
      runs: (catId: string, limit?: number) => ipcRenderer.invoke('cats-tidy:runs', catId, limit),
      now: (catId: string, payload?: Record<string, unknown>) =>
        ipcRenderer.invoke('cats-tidy:now', catId, payload),
      undo: (catId: string, payload?: Record<string, unknown>) =>
        ipcRenderer.invoke('cats-tidy:undo', catId, payload),
    },
    memory: {
      history: (catId: string, limit?: number) => ipcRenderer.invoke('cats-memory:history', catId, limit),
      undo: (catId: string, payload: { row_id: string } & Record<string, unknown>) =>
        ipcRenderer.invoke('cats-memory:undo', catId, payload),
    },
    host: {
      getStatus: () => ipcRenderer.invoke('cats-host:status'),
      onStatusChanged: callback => {
        const handler = (_event: unknown, payload: CatsHostRuntimeStatus) => {
          if (payload && typeof payload === 'object') callback(payload)
        }
        ipcRenderer.on('cats-host:status-changed', handler)
        return () => {
          ipcRenderer.removeListener('cats-host:status-changed', handler)
        }
      },
    },
    setCatPermissionMode: (catId, permissionMode) =>
      ipcRenderer.invoke('cats-meta:set-cat-permission-mode', catId, permissionMode),
  },
  catsWorktree: {
    prepare: input => ipcRenderer.invoke('cats:worktree:prepare', input),
    archive: input => ipcRenderer.invoke('cats:worktree:archive', input),
    status: input => ipcRenderer.invoke('cats:worktree:status', input),
    mergeWorktree: input => ipcRenderer.invoke('cats:worktree:merge', input),
  },
  catsMeta: {
    listTemplates: () => ipcRenderer.invoke('cats-meta:list-templates'),
    saveCustomTemplate: input => ipcRenderer.invoke('cats-meta:save-custom-template', input),
    deleteCustomTemplate: templateId => ipcRenderer.invoke('cats-meta:delete-custom-template', templateId),
    listCatMeta: () => ipcRenderer.invoke('cats-meta:list-cat-meta'),
    getCatMeta: catId => ipcRenderer.invoke('cats-meta:get-cat-meta', catId),
    upsertCatMeta: input => ipcRenderer.invoke('cats-meta:upsert-cat-meta', input),
    uploadAvatar: input => ipcRenderer.invoke('cats-meta:upload-avatar', input),
    uploadAvatarBytes: input => ipcRenderer.invoke('cats-meta:upload-avatar-bytes', input),
    getAvatarDataUrl: hash => ipcRenderer.invoke('cats-meta:get-avatar-data-url', hash),
    deleteCatMeta: catId => ipcRenderer.invoke('cats-meta:delete-cat-meta', catId),
    reconcileOrphans: liveCatIds => ipcRenderer.invoke('cats-meta:reconcile-orphans', liveCatIds),
    listGroupMeta: () => ipcRenderer.invoke('cats-meta:list-group-meta'),
    upsertGroupMeta: input => ipcRenderer.invoke('cats-meta:upsert-group-meta', input),
    deleteGroupMeta: groupId => ipcRenderer.invoke('cats-meta:delete-group-meta', groupId),
    getCatPreferences: catId => ipcRenderer.invoke('cats-meta:get-cat-preferences', catId),
    updateCatPreferences: input => ipcRenderer.invoke('cats-meta:update-cat-preferences', input),
    markGroupUserMessage: (groupId, messageId) =>
      ipcRenderer.invoke('cats-meta:mark-group-user-message', groupId, messageId),
    listGroupUserMessages: groupId => ipcRenderer.invoke('cats-meta:list-group-user-messages', groupId),
    listGroupMessageDurations: groupId => ipcRenderer.invoke('cats-meta:list-group-message-durations', groupId),
    listGroupMessageRuns: groupId => ipcRenderer.invoke('cats-meta:list-group-message-runs', groupId),
  },
  catsRelay: {
    getPrefs: groupId => ipcRenderer.invoke('cats-relay:get-prefs', groupId),
    setPrefs: input => ipcRenderer.invoke('cats-relay:set-prefs', input),
    startTurn: input => ipcRenderer.invoke('cats-relay:start-turn', input),
    startMentionsTurn: input => ipcRenderer.invoke('cats-relay:start-mentions-turn', input),
    cancelTurn: turnId => ipcRenderer.invoke('cats-relay:cancel-turn', turnId),
    listTurns: (groupId, limit) => ipcRenderer.invoke('cats-relay:list-turns', groupId, limit),
    onTurnUpdated: callback => {
      const handler = (_event: unknown, turn: GroupTurnRecord) => callback(turn)
      ipcRenderer.on('cats:group-turn-updated', handler)
      return () => {
        ipcRenderer.removeListener('cats:group-turn-updated', handler)
      }
    },
  },
  catsApproval: {
    listPending: catId => ipcRenderer.invoke('cats-approval:list-pending', catId),
    listHistory: catId => ipcRenderer.invoke('cats-approval:list-history', catId),
    decide: input => ipcRenderer.invoke('cats-approval:decide', input),
    cancel: approvalId => ipcRenderer.invoke('cats-approval:cancel', approvalId),
    onUpdated: callback => {
      const handler = (_event: unknown, payload: CatsApprovalUpdatedEvent) => callback(payload)
      ipcRenderer.on('cats-approval:updated', handler)
      return () => {
        ipcRenderer.removeListener('cats-approval:updated', handler)
      }
    },
  },
  catsAutomation: {
    // D1: read-only ledger view; exposes no internal credentials or write action.
    listRuns: (filter?: CatsAutomationRunFilter) =>
      ipcRenderer.invoke('cats-automation:list-runs', filter),
  },
  workspaceGit: {
    mutate: input => gitQuery('mutate',input),
    status: (workspace,workspaceId,mode='uncommitted',base) =>
      gitQuery('status',{workspace,workspaceId,mode,base}),
    diff: (workspace,{path,area,version},workspaceId,mode='uncommitted',base) =>
      gitQuery('diff',{workspace,workspaceId,mode,base,path,area,version})
  },
  remote: {
    status: () => ipcRenderer.invoke('remote:status'),
    login: input => ipcRenderer.invoke('remote:login', input),
    register: input => ipcRenderer.invoke('remote:register', input),
    recover: email => ipcRenderer.invoke('remote:recover', email),
    logout: () => ipcRenderer.invoke('remote:logout'),
    enable: enabled => ipcRenderer.invoke('remote:enable', enabled),
    exposeCurrentWorkspace: (expose, workspaceId) => ipcRenderer.invoke('remote:expose-workspace', expose, workspaceId),
    setWorkspaceWriteAccess: (allow, workspaceId) => ipcRenderer.invoke('remote:workspace-write', allow, workspaceId),
    decide: (phoneId, approved) => ipcRenderer.invoke('remote:decide', { phoneId, approved })
  },
  memoryProjects: cwd => memoryInvoke('projects', { cwd }),
  memoryFiles: projectId => memoryInvoke('files', { projectId }),
  memoryRead: (projectId, path) => memoryInvoke('read', { projectId, path }),
  memoryWrite: input => memoryInvoke('write', input),

  // 资料库(userData/library 本地文档库)
  libraryList: dir => libraryInvoke('list', { dir: dir ?? '' }),
  libraryCreateFolder: (dir, name) => libraryInvoke('create-folder', { dir, name }),
  libraryCreateFile: (dir, name, kind) => libraryInvoke('create-file', { dir, name, kind }),
  libraryRead: path => libraryInvoke('read', { path }),
  libraryWrite: input => libraryInvoke('write', input),
  libraryRename: (path, newName) => libraryInvoke('rename', { path, newName }),
  libraryMove: (path, toDir) => libraryInvoke('move', { path, toDir }),
  libraryDelete: (path, permanent) => libraryInvoke('delete', { path, permanent }),
  libraryImport: dir => libraryInvoke('import', { dir }),
  libraryReveal: path => libraryInvoke('reveal', { path }),
  libraryAbsPath: path => libraryInvoke('abs-path', { path }),
  sendMessage: (prompt: string, workspacePath?: string, sessionId?: string, displayPrompt?: string, attachments?: ChatAttachment[], workspaceId?: string | null) => {
    return ipcRenderer.invoke('agent:send-message', prompt, workspacePath, sessionId, displayPrompt, attachments, workspaceId)
  },
  // Sole cancellation entry (legacy duplicate no-arg entry was removed in batch J2N).
  // Omitting sessionId keeps main's existing global-abort semantics for agent:abort.
  abort: (sessionId?: string) => {
    return ipcRenderer.invoke('agent:abort', sessionId)
  },
  respondApproval: (
    requestId: string,
    approved: boolean,
    reason?: string,
    updatedInput?: Record<string, unknown>,
    decision?: ApprovalVerdict['decision'],
    rulePrefix?: string[],
    sessionId?: string,
    expectedRunId?: string
  ) => {
    return ipcRenderer.invoke('agent:respond-approval', requestId, approved, reason, updatedInput, decision, rulePrefix, sessionId, expectedRunId)
  },
  switchModel: (modelId: string, providerId?: string) => {
    return ipcRenderer.invoke('agent:switch-model', modelId, providerId)
  },
  setReasoningEffort: (effort?: 'low' | 'medium' | 'high' | 'max') => {
    return ipcRenderer.invoke('agent:set-reasoning-effort', effort)
  },
  getProviderConfig: () => {
    return ipcRenderer.invoke('agent:get-config')
  },
  saveProviderConfig: (config: ProviderConfig) => {
    return ipcRenderer.invoke('agent:save-config', config)
  },
  testProviderConnectivity: (params: any) => {
    return ipcRenderer.invoke('agent:test-provider-connectivity', params)
  },
  getProviderAvailability: (params?: { force?: boolean }) => {
    return ipcRenderer.invoke('agent:provider-availability', params)
  },
  getCurrentWorkspace: () => {
    return ipcRenderer.invoke('workspace:get-current')
  },
  selectWorkspaceFolder: () => {
    return ipcRenderer.invoke('workspace:select-folder')
  },
  readWorkspaceFiles: (dirPath: string) => {
    return ipcRenderer.invoke('workspace:read-files', dirPath)
  },
  revealPath: (rawPath: string) => {
    return ipcRenderer.invoke('workspace:reveal-path', rawPath)
  },

  // Sessions Management (JSONL Append-Only Storage)
  workspaceCatalog: () => ipcRenderer.invoke('workspace:catalog'),
  workspaceAction: action => ipcRenderer.invoke('workspace:action', action),
  activateWorkspace: id => ipcRenderer.invoke('workspace:activate', id),
  listSessions: (workspacePath?: string, workspaceId?: string) => {
    return ipcRenderer.invoke('session:list', workspacePath, workspaceId)
  },
  getSession: (id: string) => {
    return ipcRenderer.invoke('session:get', id)
  },
  createSession: (title?: string, workspacePath?: string, workspaceId?: string) => {
    return ipcRenderer.invoke('session:create', title, workspacePath, workspaceId)
  },
  deleteSession: (id: string) => {
    return ipcRenderer.invoke('session:delete', id)
  },
  appendMessage: (sessionId: string, message: any) => {
    return ipcRenderer.invoke('session:appendMessage', sessionId, message)
  },
  forkSession: (sessionId: string, fromMessageId: string, newTitle?: string) => {
    return ipcRenderer.invoke('session:fork', sessionId, fromMessageId, newTitle)
  },
  setActiveBranch: (sessionId: string, leafMessageId: string) => {
    return ipcRenderer.invoke('session:setActiveBranch', sessionId, leafMessageId)
  },
  renameSession: (sessionId: string, newTitle: string) => {
    return ipcRenderer.invoke('session:rename', sessionId, newTitle)
  },
  setSessionTag: (sessionId: string, tag: string) => {
    return ipcRenderer.invoke('session:setTag', sessionId, tag)
  },
  getComposerHistory: () => ipcRenderer.invoke('composer-history:get'),
  getComposerHistoryMetadata: () => ipcRenderer.invoke('composer-history:metadata'),
  lookupComposerHistory: (logId, offset) => ipcRenderer.invoke('composer-history:lookup', logId, offset),
  lookupComposerHistoryBatch: cursor => ipcRenderer.invoke('composer-history:batch', cursor),
  readAttachmentImage: (path: string) => ipcRenderer.invoke('attachment:read-image', path),
  appendComposerHistory: (sessionId, entry) => ipcRenderer.invoke('composer-history:append', sessionId, entry),
  migrateComposerHistory: (sessionId, entries) => ipcRenderer.invoke('composer-history:migrate', sessionId, entries),

  // Scheduled Cron Tasks
  listCronTasks: (workspacePath?: string) => {
    return ipcRenderer.invoke('cron:list', workspacePath)
  },
  saveCronTask: (task: any, workspacePath?: string, mode?: 'pause') => {
    return ipcRenderer.invoke('cron:save', task, workspacePath, mode)
  },
  deleteCronTask: (id: string, workspacePath?: string) => {
    return ipcRenderer.invoke('cron:delete', id, workspacePath)
  },
  runCronTaskNow: (id: string, workspacePath?: string) => {
    return ipcRenderer.invoke('cron:runNow', id, workspacePath)
  },
  listCronRuns: (cronId?: string, workspacePath?: string, limit?: number) => {
    return ipcRenderer.invoke('cron:runs', cronId, workspacePath, limit)
  },
  cronParseNatural: (text: string) => {
    return ipcRenderer.invoke('cron:parse-natural', text)
  },
  // 邮件通知(自动化 run 结束推送)
  getMailerConfig: () => {
    return ipcRenderer.invoke('mailer:get')
  },
  saveMailerConfig: (config: unknown) => {
    return ipcRenderer.invoke('mailer:save', config)
  },
  testMailerEmail: () => {
    return ipcRenderer.invoke('mailer:test')
  },
  // Artifact 市场内核（主进程 artifacts-market 存储；全部经 IPC,渲染层不落盘）
  artifactsMarket: {
    listMarketplaces: () => ipcRenderer.invoke('artifacts:market:listMarketplaces'),
    listCatalog: (id: string) => ipcRenderer.invoke('artifacts:market:listCatalog', id),
    addMarketplace: (input: { source: unknown; description?: string }) => ipcRenderer.invoke('artifacts:market:addMarketplace', input),
    removeMarketplace: (id: string) => ipcRenderer.invoke('artifacts:market:removeMarketplace', id),
    refreshMarketplace: (id: string) => ipcRenderer.invoke('artifacts:market:refreshMarketplace', id),
    install: (packRef: string) => ipcRenderer.invoke('artifacts:market:install', packRef),
    uninstall: (id: string) => ipcRenderer.invoke('artifacts:market:uninstall', id),
    setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('artifacts:market:setEnabled', id, enabled),
    listInstalled: () => ipcRenderer.invoke('artifacts:market:listInstalled'),
    checkUpdates: () => ipcRenderer.invoke('artifacts:market:checkUpdates'),
    readPackArtifacts: (id: string) => ipcRenderer.invoke('artifacts:market:readPackArtifacts', id),
    publish: (input: { marketplaceDir: string; pack: { name: string; version: string; description?: string; category?: string; artifacts: Array<{ identifier: string; title: string; type: string; language?: string; content: string }> } }) =>
      ipcRenderer.invoke('artifacts:market:publish', input)
  },
  onCronRunFinished: (callback: (run: CronRun) => void) => {
    const handler = (_: any, run: CronRun) => {
      if (run) callback(run)
    }
    ipcRenderer.on('cron:run-finished', handler)
    return () => {
      ipcRenderer.removeListener('cron:run-finished', handler)
    }
  },
  onCronNavigate: (callback: (detail: { cronId: string }) => void) => {
    const handler = (_: any, detail: { cronId: string }) => {
      if (detail?.cronId) callback(detail)
    }
    ipcRenderer.on('cron:navigate', handler)
    return () => {
      ipcRenderer.removeListener('cron:navigate', handler)
    }
  },
  /** 通用目录选择（不改全局工作区） */
  pickFolder: () => {
    return ipcRenderer.invoke('dialog:pick-folder')
  },

  // R9 子代理(跨会话列表 + 单代理详情)
  listSubagents: () => {
    return ipcRenderer.invoke('subagents:list')
  },
  subagentDetail: (sessionId: string, agentId: string) => {
    return ipcRenderer.invoke('subagents:detail', { sessionId, agentId })
  },
  subagentControl: input => ipcRenderer.invoke('subagents:control', input),

  // 上下文容量快照（分来源用量 + 已用/窗口）
  contextUsage: (sessionId: string) => {
    return ipcRenderer.invoke('context:usage', { sessionId })
  },

  // R7 MCP 服务管理（Settings → MCP Servers）
  listMcpServers: () => {
    return ipcRenderer.invoke('mcp:list')
  },
  saveMcpServerConfig: (input: { name: string; scope: 'project' | 'user'; config: Record<string, unknown> }) => {
    return ipcRenderer.invoke('mcp:save', input)
  },
  removeMcpServerConfig: (input: { name: string; scope: 'project' | 'user' }) => {
    return ipcRenderer.invoke('mcp:remove', input)
  },
  reloadMcpServer: (name: string) => {
    return ipcRenderer.invoke('mcp:reload', name)
  },
  toggleMcpServer: (name: string) => {
    return ipcRenderer.invoke('mcp:toggle', name)
  },
  disconnectMcpServer: (name: string) => {
    return ipcRenderer.invoke('mcp:disconnect', name)
  },

  // 批量通道(计划 §7.2):主进程 agent:event-batch 每 tick 发一批
  // { sessionId, seq, event }。onAgentEventBatch 是原始形态(S6 事件总线消费),
  // onAgentEvent 保留旧签名、由批量通道派生(App.tsx 过渡期零改动)。
  onAgentEventBatch: (callback: (batch: Array<{ sessionId: string; seq: number; event: AgentEvent }>) => void) => {
    const handler = (_: any, batch: Array<{ sessionId: string; seq: number; event: AgentEvent }>) => {
      if (Array.isArray(batch)) callback(batch)
    }
    ipcRenderer.on('agent:event-batch', handler)
    return () => {
      ipcRenderer.removeListener('agent:event-batch', handler)
    }
  },
  onAgentEvent: (callback: (event: AgentEvent) => void) => {
    const handler = (_: any, batch: Array<{ sessionId: string; seq: number; event: AgentEvent }>) => {
      if (Array.isArray(batch)) for (const item of batch) callback(item.event)
    }
    ipcRenderer.on('agent:event-batch', handler)
    return () => {
      ipcRenderer.removeListener('agent:event-batch', handler)
    }
  },
  openTerminal: options => ipcRenderer.invoke('terminal:open', options),
  listTerminals: (workspace, workspaceId) => ipcRenderer.invoke('terminal:list', workspace, workspaceId),
  sendTerminalInput: (ref, data) => ipcRenderer.invoke('terminal:input', ref, data),
  resizeTerminal: (ref, size) => ipcRenderer.invoke('terminal:resize', ref, size),
  clearTerminal: ref => ipcRenderer.invoke('terminal:clear', ref),
  detachTerminal: ref => ipcRenderer.invoke('terminal:detach', ref),
  terminateTerminal: ref => ipcRenderer.invoke('terminal:terminate', ref),
  onTerminalData: callback => {
    const handler = (_: unknown, data: import('../shared/types').TerminalEvent) => callback(data)
    ipcRenderer.on('terminal:data', handler)
    return () => {
      ipcRenderer.removeListener('terminal:data', handler)
    }
  },
  onWordFocus: (callback: (detail: { filePath: string }) => void) => {
    const handler = (_: any, detail: any) => callback(detail)
    ipcRenderer.on('agent:word-focus', handler)
    return () => {
      ipcRenderer.removeListener('agent:word-focus', handler)
    }
  },
  onAgentHostStatus: (callback: (status: { available: boolean; message?: string }) => void) => {
    const handler = (_: any, status: { available: boolean; message?: string }) => callback(status)
    ipcRenderer.on('agent:host-status', handler)
    return () => {
      ipcRenderer.removeListener('agent:host-status', handler)
    }
  },

  setPermissionMode: (mode: PermissionMode) => {
    return ipcRenderer.invoke('agent:set-permission-mode', mode)
  },
  getPermissionMode: () => {
    return ipcRenderer.invoke('agent:get-permission-mode')
  },
  browser: {
    start: request => ipcRenderer.invoke('browser:start', request),
    cancel: () => ipcRenderer.invoke('browser:cancel'),
    input: event => ipcRenderer.invoke('browser:input', event),
    state: () => ipcRenderer.invoke('browser:state'),
    resume: () => ipcRenderer.invoke('browser:resume'),
    navigate: (url: string) => ipcRenderer.invoke('browser:navigate', url),
    targets: () => ipcRenderer.invoke('browser:targets'),
    activateTarget: (id: string) => ipcRenderer.invoke('browser:target-switch', id),
    closeTarget: (id: string) => ipcRenderer.invoke('browser:target-close', id),
    newTab: (url?: string) => ipcRenderer.invoke('browser:new-tab', url),
    listDownloads: () => ipcRenderer.invoke('browser:downloads'),
    uploadFile: (path: string) => ipcRenderer.invoke('browser:upload-file', path),
    pickUpload: () => ipcRenderer.invoke('browser:pick-upload'),
    openDownloads: () => ipcRenderer.invoke('browser:open-downloads'),
    setModel: (model: string) => ipcRenderer.invoke('browser:set-model', model),
    setViewport: (size: { width: number; height: number; deviceScaleFactor?: number }) =>
      ipcRenderer.invoke('browser:viewport', size),
    reload: () => ipcRenderer.invoke('browser:reload'),
    goBack: () => ipcRenderer.invoke('browser:goBack'),
    goForward: () => ipcRenderer.invoke('browser:goForward'),
    shutdown: () => ipcRenderer.invoke('browser:shutdown'),
    cacheState: () => ipcRenderer.invoke('browser:cache-state'),
    setCacheConfig: (patch: Record<string, unknown>) => ipcRenderer.invoke('browser:cache-config', patch),
    clearCache: () => ipcRenderer.invoke('browser:cache-clear'),
    onFrame: callback => {
      const handler = (_: unknown, frame: any) => callback(frame)
      ipcRenderer.on('browser:frame', handler)
      return () => ipcRenderer.removeListener('browser:frame', handler)
    },
    onEvent: callback => {
      const handler = (_: unknown, event: any) => callback(event)
      ipcRenderer.on('browser:event', handler)
      return () => ipcRenderer.removeListener('browser:event', handler)
    },
    onState: callback => {
      const handler = (_: unknown, state: any) => callback(state)
      ipcRenderer.on('browser:state', handler)
      return () => ipcRenderer.removeListener('browser:state', handler)
    },
    onStarted: callback => {
      const handler = (_: unknown, payload: any) => callback(payload)
      ipcRenderer.on('browser:started', handler)
      return () => ipcRenderer.removeListener('browser:started', handler)
    }
  }
}

const docsApi = {
  // Core document operations via IPC
  openDocx: () => ipcRenderer.invoke('docs:open'),
  openDocxPath: (path: string) => ipcRenderer.invoke('docs:open-path', path),
  openDocxDecrypt: (path: string, password: string) => ipcRenderer.invoke('docs:open-decrypt', path, password),
  createBlankDoc: () => ipcRenderer.invoke('docs:create-blank'),
  saveDocx: (path: string, data: ArrayBuffer, auto?: boolean) => ipcRenderer.invoke('docs:save', path, data, auto),
  saveDocxAs: (defaultName: string, data: ArrayBuffer, sourcePath?: string | null) => ipcRenderer.invoke('docs:save-as', defaultName, data, sourcePath),
  saveDocxNew: (defaultName: string, data: ArrayBuffer) => ipcRenderer.invoke('docs:save-as', defaultName, data),
  saveDocxTo: (path: string, data: ArrayBuffer, auto?: boolean) => ipcRenderer.invoke('docs:save', path, data, auto),
  zipSave: (payload: { parsed: unknown; finalBlocks: unknown[]; options?: unknown }) =>
    ipcRenderer.invoke('docs:zip-save', payload),
  pickImage: () => ipcRenderer.invoke('docs:pick-image'),
  // word pane 工具条/侧栏「打开 Word 文档」:只选路径,由 tab retarget 驱动打开
  pickDocxPath: () => ipcRenderer.invoke('docs:pick-docx-path'),

  // Boot & state consumption
  consumePendingOpenDocx: () => Promise.resolve(null),
  consumeNewBlankDoc: () => Promise.resolve(false),
  consumeAiDocContent: () => Promise.resolve(null),
  consumeHeadlessExport: () => Promise.resolve(null),
  headlessExportDone: () => {},

  // Events & listeners
  onOpenDocx: (callback: (result: any) => void) => {
    const handler = (_: any, result: any) => callback(result)
    ipcRenderer.on('docs:opened', handler)
    return () => {
      ipcRenderer.removeListener('docs:opened', handler)
    }
  },
  onRenamedDocx: (callback: (paths: { oldPath: string; newPath: string }) => void) => {
    const handler = (_: any, paths: any) => callback(paths)
    ipcRenderer.on('docs:renamed', handler)
    return () => {
      ipcRenderer.removeListener('docs:renamed', handler)
    }
  },
  onMenuCommand: () => () => {},
  onCloseCheck: () => () => {},
  reportCloseCheck: () => {},
  onCloseSaveRequest: () => () => {},
  reportCloseSaveResult: () => {},
  onTeardown: () => () => {},
  onChromePressed: () => () => {},
  onViewImage: () => () => {},

  // Preferences & settings
  getLanguage: () => Promise.resolve('zh' as const),
  onLanguageChanged: () => () => {},
  getTheme: () => Promise.resolve('dark' as const),
  onThemeChanged: () => () => {},
  getAutoSaveDefault: () => Promise.resolve({ on: true, updatedAt: Date.now() }),
  onAutoSaveDefaultChanged: () => () => {},
  getAutoSavePref: () => Promise.resolve(true),
  setAutoSavePref: () => Promise.resolve(),
  getAiPanelPrefs: () => Promise.resolve({ width: 380, side: 'right' as const }),
  setAiPanelPrefs: (patch: any) => Promise.resolve({ width: 380, side: 'right', ...patch }),
  onAiPanelPrefsChanged: () => () => {},
  getRecentFiles: () => ipcRenderer.invoke('docs:get-recent'),
  getAiSettings: () => Promise.resolve({ provider: 'anthropic', providers: {} }),
  setAiSettings: () => Promise.resolve(),

  // Password & protection
  setDocPassword: () => Promise.resolve({ ok: true }),
  docPasswordIntentRevision: () => Promise.resolve(0),
  discardDocPasswordIntents: () => Promise.resolve({ ok: true }),

  // Document extra helpers
  convertAltChunkHtml: () => Promise.resolve(null),
  writeRecoveryCopy: () => Promise.resolve({ ok: true }),
  respellKick: () => Promise.resolve(),
  spellDiag: () => {},
  getWordSuggestions: (word: string): string[] => {
    try {
      return webFrame.getWordSuggestions(word)
    } catch {
      return []
    }
  },
  fontMetrics: () => Promise.resolve(null),
  print: (scale?: number) => ipcRenderer.invoke('docs:print', scale),
  exportPdf: (
    defaultName: string,
    pageWidthTwips: number,
    pageHeightTwips: number,
    outPath?: string,
    scale?: number
  ) =>
    ipcRenderer.invoke(
      'docs:export-pdf',
      defaultName,
      pageWidthTwips,
      pageHeightTwips,
      outPath,
      scale
    ),
  exportHtml: (defaultName: string, html: string, outPath?: string) =>
    ipcRenderer.invoke('docs:export-html', defaultName, html, outPath),
  exportMarkdown: () => Promise.resolve({ ok: false }),
  exportPlainText: () => Promise.resolve({ ok: false }),
  exportImages: () => Promise.resolve({ ok: false }),
  writeExportImage: () => Promise.resolve({ ok: true }),
  saveImageAs: () => {},
  reportViewMenuState: () => {},
  copyImageToClipboard: (dataUrl: string, metaJson?: string) =>
    ipcRenderer.invoke('docs:copy-image-to-clipboard', dataUrl, metaJson),
  fetchImage: async (src: string) => {
    try {
      const res = await fetch(src)
      const buf = await res.arrayBuffer()
      return { bytes: new Uint8Array(buf), mimeType: res.headers.get('content-type') || 'image/png' }
    } catch {
      return null
    }
  },
  readAttachmentImage: (path: string) => ipcRenderer.invoke('attachment:read-image', path),
  createDocument: () => Promise.resolve({ ok: false }),
  listDocsTabs: () => Promise.resolve([]),
  openNewTab: () => {},
  focusDocsTab: () => {},

  // Zotero stubs
  zoteroCommand: () => Promise.resolve({ ok: false }),
  onZoteroRequest: () => () => {},
  respondToZotero: () => {},

  // MCP bridge
  onMcpCommand: (callback: (message: any) => void) => {
    const handler = (_: any, message: any) => callback(message)
    ipcRenderer.on('docs:mcp-command', handler)
    return () => {
      ipcRenderer.removeListener('docs:mcp-command', handler)
    }
  },
  reportMcpResult: (result: any) => ipcRenderer.send('docs:mcp-result', result),
  signalMcpReady: (info?: { path?: string | null }) => ipcRenderer.send('docs:mcp-ready', info),
  onWordFileChanged: (callback: (detail: { filePath: string }) => void) => {
    const handler = (_: any, detail: any) => callback(detail)
    ipcRenderer.on('docs:file-changed', handler)
    return () => {
      ipcRenderer.removeListener('docs:file-changed', handler)
    }
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electronAPI', api)
    contextBridge.exposeInMainWorld('catsItems', catsItemsBridge)
    contextBridge.exposeInMainWorld('docsApi', docsApi)
    contextBridge.exposeInMainWorld('desktop', docsApi)
  } catch (error) {
    console.error('Failed to expose APIs in contextIsolated mode:', error)
  }
} else {
  // @ts-ignore
  window.electronAPI = api
  // @ts-ignore
  window.catsItems = catsItemsBridge
  // @ts-ignore
  window.docsApi = docsApi
  // @ts-ignore
  window.desktop = docsApi
}
