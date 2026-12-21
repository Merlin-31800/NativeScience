import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { requestsWordSelection } from '../../shared/docxWriting'
import type { Anchor, WritingReceipt, WritingToolRequest, WritingTurn } from '../../shared/docxWriting'
import { exportWordPdf } from '../docx/wordPdfExport'
import { draftOwner, runNativeDraft, type NativeDraft } from './nativeDraft'
import { key as pathKey } from '../docx/atomic-write'
import { ownerForPath } from '../docx/storage'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { UtilityProcess } from 'electron'
import type { HostInit, HostMessage, HostEventEnvelope } from '../../shared/agentHostProtocol'
import type { CronRun } from '../../shared/types'
import { HOST_PROTOCOL_VERSION, serializeHostError } from '../../shared/agentHostProtocol'
import * as documents from '../docx/docsBridge'
import { killProcessTree } from './killTree'

const exportDraftPdf: (
  file: string, payload: unknown, active: () => boolean, authorizedDraft?: () => string | undefined,
) => ReturnType<typeof exportWordPdf> = exportWordPdf

// electron's Node-side stub exports no utilityProcess; resolve lazily (same
// idiom as docsBridge) so this module stays importable in tests with an
// injected fork implementation. createRequire 而非裸 require：ESM 构建产物
// （package type: module）里裸 require 未定义/被重写，会得到 null。
import { createRequire } from 'node:module'
const electronModule: any = (() => {
  try {
    return createRequire(import.meta.url)('electron')
  } catch {
    return null
  }
})()

/** The only Electron API the supervisor needs; injectable for tests. */
export type HostFork = (entry: string, argv: string[], options: { serviceName: string; stdio: 'pipe'; env: NodeJS.ProcessEnv }) => UtilityProcess

type BoundTurn = WritingTurn & {
  wc: number; runId: string; model: string; used: Set<string>; failure?: string; invalidated?: boolean
  issued: Map<string, { command: string; mode: WritingReceipt['mode'] }>
}
type WritingCall = {
  path: string; command: string; started: boolean; canceled: boolean
  approval?: { turn: BoundTurn; requestId: string; nonce: string; expires: number; args: Record<string, unknown>; claimed: boolean }
}
function selectionTool(command: unknown) {
  return command === 'read_blocks' || command === 'apply_ops'
}
function denied(code = 'GRANT_DENIED'): never {
  throw Object.assign(new Error(code), { code })
}
function validAnchor(a: Anchor) {
  if (a?.storyId !== 'body' || typeof a.selectionId !== 'string' || !a.selectionId ||
      typeof a.sliceHash !== 'string' || !a.sliceHash || !Number.isSafeInteger(a.from) ||
      !Number.isSafeInteger(a.to) || a.from < 0 || a.to <= a.from ||
      !['forward','backward'].includes(a.direction) || !Array.isArray(a.blockIds) ||
      !a.blockIds.length || !a.blockIds.every(k => typeof k === 'string' && !!k)) return false
  if (a.kind !== 'node') return !('image' in a) && (a.kind === 'cell' || (a.kind === 'text' && a.from > 0))
  const key = /^(0|[1-9]\d*)-image-([a-f0-9]{64})$/.exec(a.blockIds[0])
  return !!key && Number.isSafeInteger(Number(key[1])) && a.blockIds.length === 1 &&
    a.to === a.from + 1 && a.direction === 'forward' && a.image?.objectId === key[2] &&
    Object.keys(a.image).length === 3 && Number.isSafeInteger(a.image.widthEmu) && a.image.widthEmu > 0 &&
    Number.isSafeInteger(a.image.heightEmu) && a.image.heightEmu > 0
}
function sameSelectionAfterEdit(old: Anchor, next: Anchor) {
  if (!validAnchor(next) || old.kind !== next.kind) return false
  const { selectionId: _id, sliceHash: _hash, image, ...position } = old
  const { selectionId: _nextId, sliceHash: _nextHash, image: result, ...updated } = next
  if (!isDeepStrictEqual(position, updated)) return false
  if (!image) return !result
  if (!result || result.objectId !== image.objectId || result.widthEmu !== 2520000) return false
  // Round the original ratio once, to the nearest EMU, without pixel rounding.
  const width = BigInt(image.widthEmu)
  const height = (BigInt(result.widthEmu) * BigInt(image.heightEmu) + width / BigInt(2)) / width
  return height === BigInt(result.heightEmu)
}
function ownsSelection(t: BoundTurn, path: string) {
  const owner = ownerForPath(path)
  const r = t.ref
  return !t.invalidated && owner && owner.wc === t.wc && owner.grantId === t.grantId &&
    !owner.unknown && owner.expires > Date.now() && owner.ref.docId === r.docId &&
    owner.ref.sessionId === r.sessionId && owner.ref.workspaceId === r.workspaceId &&
    owner.ref.generation === r.generation && owner.ref.diskHash === r.diskHash &&
    owner.ref.revision <= r.revision && owner.ref.sideRevision <= r.sideRevision
}

function draftHash(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

// Reverse RPC requestId identifies a transport message, not a writing operation.
function writingBinding(message: Extract<HostMessage, { type: 'request' }>): string | null {
  const p = message.params as any
  if (p?.command === 'native_draft' || (message.method === 'desktop.command' && p?.command === 'draft_tool')) return null
  if (message.method !== 'desktop.pathCommand') {
    return message.method === 'desktop.command' && (p?.command === 'cancel_writing' || selectionTool(p?.command)) ? null : ''
  }
  if (![p?.sessionId, p?.toolCallId, p?.command, p?.docPath].every(v => typeof v === 'string' && v.trim()) ||
      p.payload?.sessionId !== p.sessionId || p.payload?.requestId !== p.toolCallId) return null
  return JSON.stringify([p.sessionId, p.toolCallId, p.docPath, p.command])
}

/** The Main process owns transport and native capabilities; it never creates an Agent. */
export class AgentHostClient {
  private child?: UtilityProcess
  private epoch = ''
  private pending = new Map<string, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  private pids = new Set<number>()
  private active = new Map<string, string>()
  private stopping = false
  private restarts = 0
  private restartTimer?: ReturnType<typeof setTimeout>
  private testCrashTriggered = false
  private ready?: Promise<void>
  private startInFlight?: Promise<void>
  private started = false
  private unsubscribe?: () => void
  private documentQueues = new Map<string, Promise<unknown>>()
  private reverseRequests = new Map<string, { binding: string; operation: Promise<{ result?: unknown; error?: ReturnType<typeof serializeHostError> }> }>()
  private writingCalls = new Map<string, WritingCall>()
  private writingTurns = new Map<string, BoundTurn>()
  private writingEpoch = 0
  private admitting = new Map<string, symbol>()
  onWritingReceipt?: (wc: number, receipt: Omit<WritingReceipt, 'result'>) => void

  // The host receives only ordinary send parameters. Keep the grant and
  // original selection local, and bind them to the actual accepted turn.
  async sendWritingTurn(params: { sessionId: string; providerConfig: HostInit['providerConfig']; writingPath: string }, wc: number, writing: WritingTurn) {
    const session = params.sessionId
    if (!session || writing.ref.sessionId !== session || !validAnchor(writing.anchor)) denied('NO_ANCHOR')
    const epoch = this.writingEpoch
    if (this.admitting.has(session)) denied('REQUEST_BUSY')
    const admission = Symbol()
    this.admitting.set(session, admission)
    try {
      // Only the block ordinals are needed to propose a scoped read. Content,
      // offsets, hash, grant and the identity of the anchor stay in the desktop.
      const ordinals = writing.anchor.kind === 'text' && params.providerConfig.activeProviderId === 'codex'
        ? writing.anchor.blockIds.map(key => Number(/^(0|[1-9]\d*)-/.exec(key)?.[1]))
        : []
      const range = ordinals.length && ordinals.every((v, i) => Number.isSafeInteger(v) && v === ordinals[0] + i)
        ? { writingTextRange: [ordinals[0], ordinals[ordinals.length - 1]] }
        : {}
      const accepted = await this.call<{ runId: string }>('send', writing.anchor.kind === 'node'
        ? { ...params, writingImageIndex: Number(writing.anchor.blockIds[0].split('-')[0]) }
        : { ...params, ...range })
      if (accepted?.runId && this.admitting.get(session) === admission && this.writingEpoch === epoch && !this.stopping) {
        this.writingTurns.set(session, {
          wc, runId: accepted.runId, model: params.providerConfig.activeModelId ?? '', used: new Set(), issued: new Map(),
          ref: writing.ref, grantId: writing.grantId, anchor: writing.anchor
        })
      }
      return accepted
    } finally {
      if (this.admitting.get(session) === admission) this.admitting.delete(session)
    }
  }
  private report(t: BoundTurn, type: WritingReceipt['type'], code?: string, requestId = t.runId) {
    const fields = t.issued.get(requestId)
    try {
      this.onWritingReceipt?.(t.wc, {
        type, runId: t.runId, ref: t.ref, requestId, command: fields?.command ?? 'turn',
        mode: fields?.mode ?? 'ask', ...(code ? { code } : {})
      })
    } catch { /* The window may already have gone away. Never retry a write. */ }
  }
  revokeWritingTools(session?: string, status: 'completed' | 'failed' | 'stopped' = 'stopped') {
    if (session) this.admitting.delete(session)
    else { this.writingEpoch++; this.admitting.clear() }
    for (const [id, t] of this.writingTurns) {
      if (session && session !== id) continue
      this.writingTurns.delete(id)
      const code = t.failure ?? (status === 'stopped' ? 'CANCELED' : status === 'failed' ? 'HOST_ERROR' :
        t.used.size === 0 ? 'NO_TOOL_RESULT' : undefined)
      this.report(t, code && status === 'completed' ? 'failed' : status, code)
    }
    for (const call of this.writingCalls.values()) {
      const a = call.approval
      if (!a || call.canceled || (session && a.turn.ref.sessionId !== session)) continue
      call.canceled = true
      if (call.started) void documents.runDocsCommandForPath('cancel_writing', call.path,
        { sessionId: a.turn.ref.sessionId, requestId: a.requestId }).catch(() => undefined)
    }
  }
  claimWritingTool(wc: number, q: WritingToolRequest): boolean {
    const session = q.ref.sessionId
    if (!session || this.stopping || !this.child) return false
    const call = this.writingCalls.get(JSON.stringify([session, q.requestId]))
    const a = call?.approval
    if (!call?.started || call.canceled || !a || a.claimed || a.expires <= Date.now() ||
        a.nonce !== q.approvalId || call.command !== q.command) return false
    const t = a.turn
    if (this.writingTurns.get(session) !== t || this.active.get(session) !== t.runId ||
        t.runId !== q.runId || t.wc !== wc || t.model !== q.model || !ownsSelection(t, call.path) ||
        t.grantId !== q.grantId || !isDeepStrictEqual(t.ref, q.ref) ||
        q.target.kind !== 'anchor' || !validAnchor(q.target.anchor) ||
        !isDeepStrictEqual(t.anchor, { ...q.target.anchor, selectionId: t.anchor.selectionId }) ||
        !isDeepStrictEqual(a.args, q.args) ||
        q.mode !== (call.command === 'read_blocks' ? 'ask' : a.args.dryRun === true ? 'dryRun' : 'execute')) return false
    a.claimed = true
    return true
  }
  // Match the storage broker's bound. Never retain the document or its bearer token here.
  private writingLeases = new Map<string, {
    path: string; previewWc?: number; runId?: string; ticketHash?: string
  }>()
  // A live grant covers only the originating turn and the last verified disk version.
  private followedDrafts = new Map<string, NativeDraft>()
  private observers = new Set<(batch: HostEventEnvelope[]) => void>()
  subscribeEvents(observer: (batch: HostEventEnvelope[]) => void): () => void { this.observers.add(observer); return () => { this.observers.delete(observer) } }
  /** 自动化 run 状态推送（running/终态）；main 侧负责 renderer 转发与系统通知 */
  onCronRun?: (run: CronRun) => void
  /** Browser tool bridge: the Agent Host asks main to drive Chrome/sidecar. */
  browserBridge?: {
    start(request: unknown): Promise<{ runId: string }>
    wait(runId: string, timeoutMs?: number): Promise<unknown>
    cancel(): Promise<boolean>
    state(): unknown
    executePlan(plan: unknown, approved: boolean): Promise<unknown>
  }
  constructor(private entry: string, private init: HostInit, private events: (batch: HostEventEnvelope[]) => void, private forkHost: HostFork = (entry, argv, options) => electronModule.utilityProcess.fork(entry, argv, options)) {}

  start(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error('Agent Host supervisor is shutting down'))
    // A previous failed start can leave a child that never initialized; a
    // lazy retry (ensureStarted) must not fork a second host beside it.
    this.child?.kill()
    this.child = undefined
    this.epoch = randomUUID()
    this.reverseRequests.clear()
    this.revokeWritingTools()
    this.writingCalls.clear()
    this.writingLeases.clear()
    this.followedDrafts.clear()
    const child = this.forkHost(this.entry, [], { serviceName: 'Nexus Agent Host', stdio: 'pipe', env: { ...process.env, NEXUS_HOST_EPOCH: this.epoch } })
    this.child = child
    child.stdout?.on('data', data => console.log('[Agent Host]', String(data).trimEnd()))
    child.stderr?.on('data', data => console.error('[Agent Host]', String(data).trimEnd()))
    child.on('message', (message: HostMessage) => { void this.receive(message, child) })
    child.on('exit', code => {
      if (this.child !== child) return
      this.revokeWritingTools()
      this.child = undefined
      this.started = false
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error(`Agent Host exited (${code})`)) }
      this.pending.clear()
      // Cleanup must never reject: an unhandled rejection here would sever the
      // crash-restart chain below (killTree hardening).
      const cleanup = Promise.all([...this.pids].map(pid => this.killTree(pid))).then(() => undefined, () => undefined)
      void cleanup.then(() => this.pids.clear())
      const interrupted: HostEventEnvelope[] = [...this.active].map(([sessionId, runId]) => ({ sessionId, runId, hostEpoch: this.epoch, seq: Number.MAX_SAFE_INTEGER, event: { type: 'status_change', status: 'error', message: 'Agent Host exited. This turn was interrupted.' } }))
      this.events(interrupted); for (const observer of this.observers) observer(interrupted)
      this.active.clear()
      if (!this.stopping && this.restarts++ < 3) void cleanup.then(() => {
        if (!this.stopping) this.restartTimer = setTimeout(() => { if (!this.stopping) void this.start().catch(console.error) }, 500 * this.restarts)
      })
    })
    this.started = false
    this.ready = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => {
        this.request('init', this.init).then(() => resolve(), reject)
      })
      child.once('exit', () => reject(new Error('Agent Host exited before initialization')))
    })
    this.ready.then(() => { this.started = true }, () => { this.started = false })
    this.unsubscribe?.()
    this.unsubscribe = documents.subscribeDocumentCapabilitiesSnapshot(snapshot => { void this.call('desktop.snapshot', snapshot).catch(() => undefined) })
    return this.ready.then(async () => { await this.request('desktop.snapshot', documents.getDocumentCapabilitiesSnapshot()) })
  }
  async call<T = any>(method: string, params?: unknown): Promise<T> {
    await this.ready
    const result = await this.request<T>(method, params)
    // A restarted Host must receive the last successfully saved desktop config.
    if (method === 'config.update') this.init.providerConfig = params as HostInit['providerConfig']
    return result
  }
  /**
   * Lazy recovery for a failed or never-attempted start (e.g. a stale build
   * missing agent-host.js): the next user action retries once. Concurrent
   * callers share one attempt; the crash-restart budget is unaffected.
   */
  async ensureStarted(): Promise<void> {
    if (this.stopping) throw new Error('Agent Host supervisor is shutting down')
    if (this.startInFlight) return this.startInFlight
    if (this.child && this.started) {
      await this.ready
      return
    }
    this.startInFlight = this.start().finally(() => { this.startInFlight = undefined })
    return this.startInFlight
  }
  private request<T = any>(method: string, params?: unknown): Promise<T> {
    if (!this.child) return Promise.reject(new Error('Agent Host unavailable'))
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(`Agent Host request timed out: ${method}`)) }, method === 'shutdown' || method === 'abort' ? 65000 : 30000)
      this.pending.set(requestId, { resolve, reject, timer })
      const context = params as { sessionId?: string; runId?: string } | undefined
      this.child!.postMessage({ type: 'request', protocolVersion: HOST_PROTOCOL_VERSION, hostEpoch: this.epoch, requestId, method, params, sessionId: context?.sessionId, runId: context?.runId })
    })
  }
  private async receive(message: HostMessage, child: UtilityProcess): Promise<void> {
    if (child !== this.child || message.hostEpoch !== this.epoch) return
    if (message.type === 'response') {
      const item = this.pending.get(message.requestId)
      if (!item) return
      clearTimeout(item.timer); this.pending.delete(message.requestId)
      if (message.error) item.reject(Object.assign(new Error(message.error.message), message.error))
      else item.resolve(message.result)
    } else if (message.type === 'events') {
      for (const item of message.batch) {
        const t = this.writingTurns.get(item.sessionId)
        if (t && t.runId === (item.runId ?? this.active.get(item.sessionId))) {
          const e = item.event
          if (e.type === 'tool_call_start' && ['docx_read_blocks','docx_apply_ops'].includes(e.toolCall.name)) {
            const command = e.toolCall.name.slice(5)
            const mode = command === 'read_blocks' ? 'ask' : e.toolCall.arguments?.dryRun === true ? 'dryRun' : 'execute'
            t.issued.set(e.toolCall.id, { command, mode })
          }
          if (e.type === 'tool_call_complete' && e.result.isError) {
            const error = e.result.error ?? ''
            const code = /^[A-Z_]{2,48}$/.test(error) ? error : 'TOOL_FAILED'
            t.failure ??= code
            if (!t.used.has(e.result.toolCallId)) this.report(t, 'result', code, e.result.toolCallId)
          }
        }
        if (item.event.type === 'turn_started') {
          const prior = this.writingTurns.get(item.sessionId)
          if (prior && prior.runId !== item.event.runId) this.revokeWritingTools(item.sessionId)
          this.active.set(item.sessionId, item.event.runId)
        }
        if (item.event.type === 'status_change' && ['completed', 'error', 'idle'].includes(item.event.status)) {
          if (item.runId && this.active.get(item.sessionId) !== item.runId) continue
          this.active.delete(item.sessionId)
          for (const [path, draft] of this.followedDrafts) {
            if (draft.sessionId === item.sessionId) this.followedDrafts.delete(path)
          }
          this.revokeWritingTools(item.sessionId, item.event.status === 'completed' ? 'completed' :
            item.event.status === 'idle' ? 'stopped' : 'failed')
        }
      }
      this.events(message.batch)
      for (const observer of this.observers) observer(message.batch)
    } else if (message.type === 'process') {
      if (message.action === 'spawn') this.pids.add(message.pid); else this.pids.delete(message.pid)
    } else if (message.type === 'cron-run') {
      this.onCronRun?.(message.run)
      // Test-only crash seam: kill the utility host after the first durable
      // running record is published so restart E2E exercises real recovery.
      if (!this.testCrashTriggered && process.env.NEXUS_TEST_CRASH_HOST_ON_CRON_RUNNING === '1' && message.run.status === 'running') {
        this.testCrashTriggered = true
        setTimeout(() => { if (child === this.child) child.kill() }, 25)
      }
    } else if (message.type === 'request') {
      const cached = this.reverseRequests.get(message.requestId)
      const binding = writingBinding(message)
      const command = (message.params as any)?.command
      const selection = message.method === 'desktop.pathCommand' && (selectionTool(command) || command === 'draft_tool')
      if (binding === null || (cached && (cached.binding !== binding || selection))) {
        child.postMessage({ type: 'response', hostEpoch: this.epoch, requestId: message.requestId,
          error: { code: 'GRANT_DENIED', message: 'GRANT_DENIED' } })
        return
      }
      if (cached) {
        const response = await cached.operation
        if (child === this.child) child.postMessage({ type: 'response', hostEpoch: this.epoch, requestId: message.requestId, ...response })
        return
      }
      const operation = this.executeDesktop(message, child)
      // Keep only a tombstone for live tools. Never replay selected document text.
      this.reverseRequests.set(message.requestId, { binding, operation: selection ? Promise.resolve({}) : operation })
      if (this.reverseRequests.size > 1000) this.reverseRequests.delete(this.reverseRequests.keys().next().value!)
      const response = await operation
      if (child === this.child) child.postMessage({ type: 'response', hostEpoch: this.epoch, requestId: message.requestId, ...response })
    }
  }
  private async executeDesktop(message: Extract<HostMessage, { type: 'request' }>, child: UtilityProcess): Promise<{ result?: unknown; error?: ReturnType<typeof serializeHostError> }> {
      try {
        const p = message.params as any
        if (writingBinding(message) === null) denied()
        let result: unknown
        switch (message.method) {
          case 'desktop.command': result = await documents.runDocsCommand(p.command, p.payload, p.targetWcId); break
          case 'desktop.pathCommand': {
            const id = JSON.stringify([p.sessionId, p.toolCallId])
            const active = this.writingCalls.get(id)
            const lease = this.writingLeases.get(id)
            const leased = lease?.path === p.docPath
            const target = p.command === 'storage.begin' ? documents.wordDraftTarget() : undefined
            const runId = this.active.get(p.sessionId)
            const cancel = () => documents.runDocsCommandForPath('cancel_writing', p.docPath,
              { sessionId: p.sessionId, requestId: p.toolCallId })
            if (p.command === 'cancel_writing') {
              if (active ? active.path !== p.docPath || active.canceled : !leased) {
                throw Object.assign(new Error('GRANT_DENIED'), { code: 'GRANT_DENIED' })
              }
              if (active) active.canceled = true
              this.writingLeases.delete(id)
              // Cancellation must never wait behind the operation being canceled.
              result = leased || (active?.started && active.command !== 'storage.begin')
                ? await cancel()
                : { ok: true, requestId: p.toolCallId }
              break
            }
            if (active) throw Object.assign(new Error('REQUEST_BUSY'), { code: 'REQUEST_BUSY' })
            if (p.command === 'storage.commit' && !leased) {
              throw Object.assign(new Error('GRANT_DENIED'), { code: 'GRANT_DENIED' })
            }
            const call: WritingCall = { path: p.docPath, command: p.command, started: false, canceled: false }
            if (selectionTool(p.command)) {
              const turn = this.writingTurns.get(p.sessionId)
              const args = p.payload.args
              if (!turn && !ownerForPath(p.docPath) && args && args.includeFormatting !== true &&
                  !requestsWordSelection(args)) denied('NO_EDITOR')
              if (!turn || turn.failure || !ownsSelection(turn, p.docPath) || turn.used.has(p.toolCallId) ||
                  !args || typeof args !== 'object' || Array.isArray(args) ||
                  Object.keys(p.payload).some(k => !['sessionId', 'requestId', 'args'].includes(k))) denied()
              turn.used.add(p.toolCallId)
              call.approval = { turn, requestId: p.toolCallId, args, nonce: randomUUID(), expires: Date.now() + 55000, claimed: false }
            }
            this.writingCalls.set(id, call)
            try {
              const canonical = await realpath(resolve(p.docPath)).catch(() => resolve(p.docPath))
              const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
              const previous = this.documentQueues.get(key) ?? Promise.resolve()
              const current = previous.catch(() => undefined).then(async () => {
                if (child !== this.child) throw new Error('Host epoch changed before document invocation')
                if (call.canceled) throw Object.assign(new Error('CANCELED'), { code: 'CANCELED' })
                call.started = true
                const a = call.approval
                if (p.command === 'draft_tool' || p.command === 'storage.exportPdf') {
                  const draft = this.followedDrafts.get(key)
                  const activeDraft = () => !!draft && !call.canceled && child === this.child &&
                    pathKey(p.docPath) === key && this.followedDrafts.get(key) === draft &&
                    draft.sessionId === p.sessionId && draft.runId === runId &&
                    runId === this.active.get(p.sessionId) && !this.writingTurns.has(p.sessionId)
                  if (p.command === 'draft_tool') {
                    if (!draft || !activeDraft()) denied()
                    return runNativeDraft(p.docPath, draft, p.payload, activeDraft)
                  }
                  const owner = draft && draftOwner(p.docPath, draft)
                  const authorizedDraft = () => draft && activeDraft() && owner &&
                    draftOwner(p.docPath, draft) === owner && owner.ref.diskHash === draft.version
                    ? draft.version : undefined
                  return exportDraftPdf(p.docPath, p.payload, () => !call.canceled && child === this.child, authorizedDraft)
                }
                if (!a) return documents.runDocsCommandForPath(p.command, p.docPath, p.payload)
                const t = a.turn
                const live = () => this.writingTurns.get(p.sessionId) === t && !call.canceled &&
                  child === this.child && ownsSelection(t, p.docPath) && Date.now() < a.expires
                if (t.failure || !live()) denied('STALE_RANGE')
                const reply = await documents.runDocsCommandForPath(p.command, p.docPath, {
                  ...p.payload, approvalId: a.nonce, runId: t.runId, writing: { ref: t.ref, anchor: t.anchor }
                }) as { output?: string; mutated?: boolean; nextWriting?: Omit<WritingTurn, 'grantId'> }
                if (!live()) denied('CANCELED')
                if (!a.claimed || !reply) denied()
                if (reply.mutated) {
                  if (p.command !== 'apply_ops' || a.args.dryRun === true) denied('OUTCOME_UNKNOWN')
                  // A confirmed formatting edit may advance only this selection's
                  // revision and slice. A subsequent read needs another click.
                  const n = reply.nextWriting
                  if (n && sameSelectionAfterEdit(t.anchor, n.anchor) && n.ref.revision > t.ref.revision &&
                      isDeepStrictEqual(t.ref, { ...n.ref, revision: t.ref.revision }) &&
                      !t.invalidated) {
                    t.ref = n.ref
                    t.anchor = n.anchor
                  } else t.invalidated = true
                }
                if (p.command === 'apply_ops') {
                  // Leave per-field values in the local editor. The final event
                  // carries only a bounded reason, even if the model emits prose.
                  let status: unknown
                  try { status = JSON.parse(reply.output ?? '').status } catch { /* Incomplete receipt. */ }
                  if (status === 'already') t.invalidated = true
                  else if (status !== 'verified' && status !== 'preview') {
                    t.failure ??= status === 'partial' ? 'PARTIAL' : status === 'unsupported' ? 'UNSUPPORTED_RANGE'
                      : status === 'failed' ? 'TOOL_FAILED' : 'UNVERIFIED'
                  }
                }
                return { output: reply.output, mutated: reply.mutated }
              })
              this.documentQueues.set(key, current)
              try { result = await current } finally { if (this.documentQueues.get(key) === current) this.documentQueues.delete(key) }
              if (p.command === 'storage.begin' && child === this.child) {
                const writable = p.payload.mode !== 'read'
                if (call.canceled) {
                  if (writable) await cancel()
                  throw Object.assign(new Error('CANCELED'), { code: 'CANCELED' })
                }
                if (writable) {
                  const issued = result as { token: string; data: Uint8Array | null }
                  const previous = this.followedDrafts.get(key)
                  const canFollow = target !== undefined && runId && typeof issued?.token === 'string' && (
                    (p.payload.mode === 'create' && issued.data === null) ||
                    (p.payload.mode === 'write' && previous?.wc === target && previous.sessionId === p.sessionId && previous.runId === runId &&
                     issued.data instanceof Uint8Array && previous.version === draftHash(issued.data))
                  )
                  this.writingLeases.set(id, { path: p.docPath, ...(canFollow && {
                    previewWc: target, runId, ticketHash: draftHash(issued.token),
                  }) })
                  if (this.writingLeases.size > 128) this.writingLeases.delete(this.writingLeases.keys().next().value!)
                }
              } else if (p.command === 'storage.commit' && child === this.child) {
                const saved = result as { ok?: boolean; path?: string }
                if (saved?.ok === true && typeof saved.path === 'string' && saved.path === p.docPath) {
                  this.followedDrafts.delete(key)
                  const wc = lease?.previewWc
                  if (wc !== undefined && lease?.runId && lease.runId === this.active.get(p.sessionId) &&
                      p.draftPreview === true && !call.canceled && typeof p.payload.token === 'string' &&
                      lease.ticketHash === draftHash(p.payload.token) && p.payload.data instanceof Uint8Array &&
                      documents.wordDraftTarget() === wc) {
                    try {
                      if (documents.notifyWordDraftSaved(wc, {
                        sessionId: p.sessionId, requestId: p.toolCallId, filePath: saved.path, data: p.payload.data,
                      })) {
                        this.followedDrafts.set(key, { wc, sessionId: p.sessionId, runId: lease.runId,
                          version: draftHash(p.payload.data), used: new Set() })
                        if (this.followedDrafts.size > 128) this.followedDrafts.delete(this.followedDrafts.keys().next().value!)
                        result = { ...saved, followedDraft: true }
                      }
                    } catch { /* Closing the editor must not turn a successful write into a retry. */ }
                  }
                }
              }
            } finally {
              if (child === this.child && p.command === 'storage.commit') this.writingLeases.delete(id)
              if (this.writingCalls.get(id) === call) this.writingCalls.delete(id)
            }
            break
          }
          case 'desktop.draftStream':
            if (child === this.child && typeof p?.sessionId === 'string' && this.active.has(p.sessionId) &&
                typeof p.text === 'string' && p.text.length <= 65536) {
              documents.notifyWordDraftStreaming({ sessionId: p.sessionId, text: p.text })
            }
            break
          case 'desktop.focus': result = documents.notifyFocusWordDoc(p.filePath); break
          case 'desktop.changed': result = documents.notifyWordFileChanged(p.filePath); break
          case 'browser.command': {
            const bridge = this.browserBridge
            if (!bridge) throw new Error('Browser host unavailable')
            const command = String(p.command ?? '')
            if (command === 'start') result = await bridge.start(p.payload)
            else if (command === 'wait') result = await bridge.wait(String(p.payload?.runId ?? ''), p.payload?.timeoutMs)
            else if (command === 'cancel') result = await bridge.cancel()
            else if (command === 'state') result = bridge.state()
            else if (command === 'executePlan') result = await bridge.executePlan(p.payload?.plan, Boolean(p.payload?.approved))
            else throw new Error(`Unknown browser command: ${command}`)
            break
          }
          default: throw new Error('Unknown desktop capability')
        }
        return { result }
      } catch (error) { return { error: serializeHostError(error) } }
  }
  private killTree(pid: number): Promise<void> {
    // Never-rejecting, cross-platform tree kill (CIM walk on win32, tree-kill
    // package on POSIX — upstream parity); see killTree.ts.
    return killProcessTree(pid)
  }
  async forceStop(): Promise<void> {
    this.stopping = true
    clearTimeout(this.restartTimer)
    await Promise.all([...this.pids].map(pid => this.killTree(pid)))
    this.pids.clear(); this.child?.kill()
  }
  async shutdown(): Promise<void> {
    this.stopping = true
    clearTimeout(this.restartTimer)
    this.unsubscribe?.()
    try { await this.call('shutdown') } finally {
      await this.forceStop()
    }
  }
}
