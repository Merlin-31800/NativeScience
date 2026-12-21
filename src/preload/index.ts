import { contextBridge, ipcRenderer, webFrame } from 'electron'
import { AgentEvent, ProviderConfig, IElectronAPI, PermissionMode, CronRun, ApprovalVerdict } from '../shared/types'
import { encodeMemoryApiError } from '../shared/memory'
import { encodeLibraryApiError } from '../shared/library'
import { sourceFiles } from './sourceFiles'
import { DOCX_WRITING_CHANNELS, WRITING_MENU_COMMANDS, type DocxWritingApi, type WritingMenuCommand, type WritingReceipt } from '../shared/docxWriting'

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

const api: IElectronAPI = {
  paperReader: {
    invoke: input => {
      const payload = input.op === 'copy'
        ? { ...input, userAction: input.userAction === true && navigator.userActivation.isActive }
        : input
      return ipcRenderer.invoke('paper:v1', payload)
    },
    onProgress: listener => {
      const receive = (_: Electron.IpcRendererEvent, progress: import('../shared/paperReader').PaperProgress) => listener(progress)
      ipcRenderer.on('paper:v1:progress', receive)
      return () => ipcRenderer.removeListener('paper:v1:progress', receive)
    }
  },
  sourceFiles,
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
  sendMessage: (prompt, workspacePath, sessionId, displayPrompt, attachments, workspaceId, writing) => {
    return ipcRenderer.invoke('agent:send-message', prompt, workspacePath, sessionId, displayPrompt,
      attachments, workspaceId, ...(writing === undefined ? [] : [writing]))
  },
  abortAgent: () => {
    return ipcRenderer.invoke('agent:abort')
  },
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
  setReasoningEffort: (effort?: string) => {
    return ipcRenderer.invoke('agent:set-reasoning-effort', effort)
  },
  getProviderConfig: () => {
    return ipcRenderer.invoke('agent:get-config')
  },
  saveProviderConfig: (config: ProviderConfig) => {
    return ipcRenderer.invoke('agent:save-config', config)
  },
  codexAccount: () => ipcRenderer.invoke('agent:codex-account'),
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
  onWordDraftSaved: (callback) => {
    const handler = (_: unknown, detail: import('../shared/types').WordDraftSaved) => callback(detail)
    ipcRenderer.on('docs:draft-saved', handler)
    return () => { ipcRenderer.removeListener('docs:draft-saved', handler) }
  },
  onWordDraftStreaming: (callback) => {
    const handler = (_: unknown, detail: import('../shared/types').WordDraftStreaming) => callback(detail)
    ipcRenderer.on('docs:draft-stream', handler)
    return () => { ipcRenderer.removeListener('docs:draft-stream', handler) }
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

// Tool approval and generation share the same one-use gesture. Keep it isolated
// from the page. WR/TL check the actual control, preview and frozen selection.
let writingGestureAt = -Infinity
let writingClick: WeakRef<MouseEvent> | undefined
window.addEventListener('click', event => {
  if (event.isTrusted) {
    writingGestureAt = performance.now()
    writingClick = new WeakRef(event)
  }
}, true)

function consumeWritingGesture(duringClick: boolean) {
  const recent = performance.now() - writingGestureAt < 5000
  const click = writingClick?.deref()
  writingGestureAt = -Infinity
  writingClick = undefined
  // eventPhase returns to NONE after dispatch. A later timer must not approve a tool.
  return recent && (!duringClick || (click && click.eventPhase > 0)) &&
    navigator.userActivation?.isActive && navigator.onLine !== false
}

const docxWriting: DocxWritingApi = {
  bindSession: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.bindSession, input),
  async approveTool(input) {
    const requestId = input?.requestId
    if (!consumeWritingGesture(true)) return { requestId, ok: false, code: 'GRANT_DENIED' }
    try {
      return await ipcRenderer.invoke(DOCX_WRITING_CHANNELS.approveTool, input)
    } catch {
      return { requestId, ok: false, code: 'IPC_FAILED' }
    }
  },
  async unlock(input) {
    // Pass the dialog's original document reference directly to FS. Never echo IPC exceptions.
    try {
      return await ipcRenderer.invoke(DOCX_WRITING_CHANNELS.unlock, input)
    } catch {
      return { ok: false, code: 'IPC_FAILED' }
    }
  },
  menu: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.menu, input),
  confirmClose: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.confirmClose, input),
  model: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.model, input),
  authorize: input => {
    // Additional isolated-world gate. WR verifies the trusted confirmation event and TL
    // rechecks the frozen selection. Never turn a background call into a fresh grant.
    if (!consumeWritingGesture(false)) {
      return Promise.resolve({ requestId: input?.requestId, ok: false, code: 'GRANT_DENIED' })
    }
    return ipcRenderer.invoke(DOCX_WRITING_CHANNELS.authorize, input)
  },
  generate: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.generate, input),
  cancel: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.cancel, input),
  open: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.open, input),
  activate: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.activate, input),
  save: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.save, input),
  relocate: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.relocate, input),
  status: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.status, input),
  recovery: input => ipcRenderer.invoke(DOCX_WRITING_CHANNELS.recovery, input)
}

// Never expose Electron's event or accept a channel name from the page.
function closeHandshake(
  request: 'docs:close-check' | 'docs:close-save-request',
  reply: 'docs:close-check-result' | 'docs:close-save-result'
) {
  // Keep the nonce in this isolated world. A timed-out save can still resolve
  // later, so never attach another request's nonce to its result.
  let pending: string | undefined
  return {
    subscribe(callback: () => void) {
      const listener = (_event: Electron.IpcRendererEvent, nonce: unknown) => {
        if (typeof nonce !== 'string' || !nonce) return
        if (pending) {
          if (pending !== nonce) ipcRenderer.send(reply, false, nonce)
          return
        }
        pending = nonce
        try { callback() } catch {
          pending = undefined
          ipcRenderer.send(reply, false, nonce)
        }
      }
      ipcRenderer.on(request, listener)
      return () => { ipcRenderer.removeListener(request, listener) }
    },
    report(value: unknown) {
      if (!pending) return
      const nonce = pending
      pending = undefined
      ipcRenderer.send(reply, value, nonce)
    }
  }
}

const closeCheck = closeHandshake('docs:close-check', 'docs:close-check-result')
const closeSave = closeHandshake('docs:close-save-request', 'docs:close-save-result')

// MX authorizes the recent item. Check the payload shape here without resolving
// relative paths, accepting network shares or exposing a filesystem primitive.
function isMenuDocxPath(value: unknown): value is string {
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) return false
  const root = /^(?:[a-z]:[\\/]|\/)/i.exec(value)
  if (!root) return false
  const rest = value.slice(root[0].length)
  if (/[<>:"|?*]/.test(rest)) return false
  const parts = rest.split(/[\\/]/)
  return parts.every(part => !!part && part !== '.' && part !== '..') &&
    /^.+\.docx$/i.test(parts[parts.length - 1])
}

// MX may report a failed tool or turn status. Rich results are TL-local only.
function isHostReceipt(raw: unknown): raw is Omit<WritingReceipt, 'result'> {
  const record = (value: unknown, keys: string[]): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(k => keys.includes(k))
  const id = (value: unknown) => typeof value === 'string' && /^[\w.:-]{1,4096}$/.test(value)
  const version = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (!record(raw, ['type', 'runId', 'ref', 'requestId', 'command', 'mode', 'code'])) return false
  const { type, runId, ref, requestId, command, mode, code } = raw
  if (!record(ref, ['docId', 'workspaceId', 'sessionId', 'generation', 'revision', 'sideRevision', 'diskHash'])) return false
  return typeof type === 'string' && ['result', 'stopped', 'completed', 'failed'].includes(type) &&
    typeof mode === 'string' && ['edit', 'ask', 'suggest', 'dryRun', 'execute'].includes(mode) &&
    id(runId) && id(requestId) && typeof command === 'string' && /^[a-zA-Z][\w.-]{0,127}$/.test(command) &&
    (command !== 'turn' || (type !== 'result' && requestId === runId && mode === 'ask')) &&
    (code === undefined || (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(code))) &&
    id(ref.docId) && id(ref.workspaceId) && (ref.sessionId === null || id(ref.sessionId)) &&
    version(ref.generation) && version(ref.revision) && version(ref.sideRevision) && ref.sideRevision <= ref.revision &&
    (ref.diskHash === null || (typeof ref.diskHash === 'string' && /^[a-f0-9]{64}$/i.test(ref.diskHash)))
}

const docsApi = {
  docxWriting,
  onWritingReceipt(handler: (receipt: WritingReceipt) => void) {
    const listener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => {
      if (args.length === 1 && isHostReceipt(args[0])) handler(args[0])
    }
    ipcRenderer.on(DOCX_WRITING_CHANNELS.receipt, listener)
    return () => { ipcRenderer.removeListener(DOCX_WRITING_CHANNELS.receipt, listener) }
  },
  // Core document operations via IPC
  openDocx: () => ipcRenderer.invoke('docs:open'),
  openDocxPath: (path: string) => ipcRenderer.invoke('docs:open-path', path),
  openDocxDecrypt: (path: string, password: string) => ipcRenderer.invoke('docs:open-decrypt', path, password),
  createBlankDoc: () => ipcRenderer.invoke('docs:create-blank'),
  saveDocx: (path: string, data: ArrayBuffer, auto?: boolean) => ipcRenderer.invoke('docs:save', path, data, auto),
  saveDocxAs: (defaultName: string, data: ArrayBuffer, sourcePath?: string | null) => ipcRenderer.invoke('docs:save-as', defaultName, data, sourcePath),
  saveDocxNew: (defaultName: string, data: ArrayBuffer) => ipcRenderer.invoke('docs:save-new', defaultName, data),
  saveDocxTo: (path: string, data: ArrayBuffer, overwrite: boolean) => ipcRenderer.invoke('docs:save-to', path, data, overwrite),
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
  onMenuCommand(handler: (command: WritingMenuCommand, payload?: string) => void) {
    const listener = (_event: Electron.IpcRendererEvent, command: unknown, ...args: unknown[]) => {
      const known = WRITING_MENU_COMMANDS.find(name => name === command)
      if (known === 'open-path') {
        if (args.length === 1 && isMenuDocxPath(args[0])) handler(known, args[0])
      } else if (known && args.length === 0) {
        handler(known)
      }
    }
    ipcRenderer.on('menu:command', listener)
    return () => { ipcRenderer.removeListener('menu:command', listener) }
  },
  onCloseCheck: closeCheck.subscribe,
  reportCloseCheck: (state: { dirty: boolean; autoSave: boolean; filePath?: string | null }) =>
    closeCheck.report(state),
  onCloseSaveRequest: closeSave.subscribe,
  reportCloseSaveResult: (ok: boolean) => closeSave.report(ok === true),
  onTeardown(handler: () => void) {
    const listener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => {
      if (!args.length) handler()
    }
    ipcRenderer.on('docs:teardown', listener)
    return () => { ipcRenderer.removeListener('docs:teardown', listener) }
  },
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
  setDocPassword: (filePath: string | null, password: string | null) =>
    ipcRenderer.invoke('docs:set-password', filePath, password),
  docPasswordIntentRevision: () => ipcRenderer.invoke('docs:password-intent-revision'),
  discardDocPasswordIntents: (throughRevision: number) =>
    ipcRenderer.invoke('docs:discard-password-intents', throughRevision),

  // Document extra helpers
  convertAltChunkHtml: () => Promise.resolve(null),
  writeRecoveryCopy: (path: string, data: ArrayBuffer) => ipcRenderer.invoke('docs:write-recovery', path, data),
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
    contextBridge.exposeInMainWorld('docsApi', docsApi)
    contextBridge.exposeInMainWorld('desktop', docsApi)
  } catch (error) {
    console.error('Failed to expose APIs in contextIsolated mode:', error)
  }
} else {
  // @ts-ignore
  window.electronAPI = api
  // @ts-ignore
  window.docsApi = docsApi
  // @ts-ignore
  window.desktop = docsApi
}
