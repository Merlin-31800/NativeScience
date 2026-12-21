import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  CONTROLLED_INTERACTIVE_TOOL_IDS,
  CatsPermissionPolicy,
  type CatsMcpToolPolicyMeta,
  type CatsToolRequest,
  type CatsToolResult,
} from './CatsPermissionPolicy'
import {
  buildArgsPreview,
  computeArgsHash,
  type CatsApprovalBridge,
} from './CatsApprovalBridge'
import { getMcpManager } from '../agent/mcp'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'
import { askUserQuestionTool } from '../agent/tools/askUserQuestionTool'
import { isPathWithinBoundary, resolvePathBoundary } from '../utils/workspacePath'

const execFileAsync = promisify(execFile)

export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024
export const MAX_MCP_OUTPUT_BYTES = MAX_TOOL_OUTPUT_BYTES
export const MCP_OUTPUT_TRUNCATION_NOTICE = `\n[truncated: MCP tool output exceeded ${MAX_MCP_OUTPUT_BYTES}-byte limit]`
export const MAX_TOOL_ENTRIES = 200
const MAX_READ_FILE_BYTES = 512 * 1024
const MAX_SEARCH_FILE_BYTES = 256 * 1024
const MAX_IDEMPOTENCY_CACHE = 512
const MAX_ACTIVE_RUN_SNAPSHOTS = 64
const GIT_TIMEOUT_MS = 5_000

const SKIP_SEARCH_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '.venv',
  '__pycache__',
])

class BrokerError extends Error {
  constructor(
    readonly status: 'denied' | 'error',
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

function parseDeadlineMs(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false }
  }
  let slice = buf.subarray(0, maxBytes).toString('utf8')
  // Strip trailing replacement character if a multi-byte UTF-8 sequence was split.
  while (slice.endsWith('\uFFFD')) {
    slice = slice.slice(0, -1)
  }
  return { text: slice, truncated: true }
}

export interface CatsMcpToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** Serializable MCP tool descriptor exposed to the Cats runtime (Tool RPC catalog). */
export interface CatsMcpToolDescriptor {
  name: string
  server_name: string
  tool_name: string
  description: string
  input_schema?: Record<string, unknown>
  annotations?: CatsMcpToolAnnotations
  read_only: boolean
  destructive: boolean
}

/**
 * Dynamic MCP bridge. Production main-process instances proxy to the Agent Host
 * (where getMcpManager() lives); tests can inject a fake bridge directly.
 */
export interface CatsMcpBridge {
  listTools(permissionMode?: string): Promise<CatsMcpToolDescriptor[]> | CatsMcpToolDescriptor[]
  callTool(
    name: string,
    args: Record<string, unknown>,
    context: {
      workspaceRoot: string
      toolCallId?: string
      /** J2Y/NEW-01: run/cat binding forwarded so host mcp.catsCall can re-check permissions. */
      runId?: string
      catId?: string
      permissionMode?: string
    }
  ): Promise<unknown> | unknown
}

export interface CatsToolBrokerOptions {
  policy?: CatsPermissionPolicy
  approvalBridge?: CatsApprovalBridge
  approvalTimeoutMs?: number
  maxIdempotencyEntries?: number
  /** Max active run MCP snapshot count (LRU-evicted beyond this bound). */
  maxRunSnapshots?: number
  nowFn?: () => number
  /** In-process registry holding connected MCP tools; broker resolves via getMcpManager(registry). */
  mcpRegistry?: ToolRegistry
  /** Explicit bridge (used by Electron main to reach the Agent Host MCP manager). */
  mcpBridge?: CatsMcpBridge
}

interface RunMcpSnapshotTool {
  descriptor: CatsMcpToolDescriptor
  policyMeta: CatsMcpToolPolicyMeta
}

interface RunMcpSnapshot {
  runId: string
  tools: Map<string, RunMcpSnapshotTool>
  createdAt: number
  lastUsedAt: number
}

function truncateMcpText(text: string): { text: string; truncated: boolean } {
  const byteLength = Buffer.byteLength(text, 'utf8')
  if (byteLength <= MAX_MCP_OUTPUT_BYTES) {
    return { text, truncated: false }
  }
  const noticeBytes = Buffer.byteLength(MCP_OUTPUT_TRUNCATION_NOTICE, 'utf8')
  const budget = Math.max(0, MAX_MCP_OUTPUT_BYTES - noticeBytes)
  const prefix = truncateUtf8(text, budget).text
  return { text: `${prefix}${MCP_OUTPUT_TRUNCATION_NOTICE}`, truncated: true }
}

function truncateMcpResult(result: unknown): unknown {
  if (typeof result === 'string') {
    return truncateMcpText(result).text
  }
  if (
    !result ||
    typeof result !== 'object' ||
    Array.isArray(result) ||
    !Array.isArray((result as { content?: unknown }).content)
  ) {
    return result
  }
  const record = result as { content: unknown[]; [key: string]: unknown }
  let totalTextBytes = 0
  for (const item of record.content) {
    if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const text = (item as { text?: unknown }).text
      if (typeof text === 'string') totalTextBytes += Buffer.byteLength(text, 'utf8')
    }
  }
  if (totalTextBytes <= MAX_MCP_OUTPUT_BYTES) return result

  const noticeBytes = Buffer.byteLength(MCP_OUTPUT_TRUNCATION_NOTICE, 'utf8')
  let remaining = Math.max(0, MAX_MCP_OUTPUT_BYTES - noticeBytes)
  let noticeAttached = false
  const content = record.content.map(item => {
    if (
      !item ||
      typeof item !== 'object' ||
      (item as { type?: unknown }).type !== 'text' ||
      typeof (item as { text?: unknown }).text !== 'string'
    ) {
      return item
    }
    const text = (item as { text: string }).text
    if (noticeAttached) {
      return { ...(item as Record<string, unknown>), text: '' }
    }
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes <= remaining) {
      remaining -= bytes
      return { ...(item as Record<string, unknown>) }
    }
    const prefix = truncateUtf8(text, remaining).text
    noticeAttached = true
    remaining = 0
    return { ...(item as Record<string, unknown>), text: `${prefix}${MCP_OUTPUT_TRUNCATION_NOTICE}` }
  })
  return { ...record, content, truncated: true }
}

function cloneRunSnapshotTool(tool: CatsMcpToolDescriptor): RunMcpSnapshotTool {
  const annotations = tool.annotations ? Object.freeze({ ...tool.annotations }) : undefined
  const inputSchema = tool.input_schema
    ? (JSON.parse(JSON.stringify(tool.input_schema)) as Record<string, unknown>)
    : undefined
  const descriptor: CatsMcpToolDescriptor = Object.freeze({
    ...tool,
    ...(annotations ? { annotations } : {}),
    ...(inputSchema ? { input_schema: inputSchema } : {}),
  })
  const policyMeta = Object.freeze(mcpPolicyMeta(descriptor))
  return Object.freeze({ descriptor, policyMeta })
}

function normalizeMcpDescriptor(raw: Partial<CatsMcpToolDescriptor> & Record<string, unknown>): CatsMcpToolDescriptor | null {
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name.startsWith('mcp__')) return null
  const annotationsInput =
    raw.annotations && typeof raw.annotations === 'object'
      ? (raw.annotations as Record<string, unknown>)
      : undefined
  const annotations: CatsMcpToolAnnotations | undefined = annotationsInput
    ? {
        ...(typeof annotationsInput.readOnlyHint === 'boolean' ? { readOnlyHint: annotationsInput.readOnlyHint } : {}),
        ...(typeof annotationsInput.destructiveHint === 'boolean'
          ? { destructiveHint: annotationsInput.destructiveHint }
          : {}),
        ...(typeof annotationsInput.idempotentHint === 'boolean'
          ? { idempotentHint: annotationsInput.idempotentHint }
          : {}),
        ...(typeof annotationsInput.openWorldHint === 'boolean'
          ? { openWorldHint: annotationsInput.openWorldHint }
          : {}),
      }
    : undefined
  const readOnly =
    annotations?.readOnlyHint === true || (annotations?.readOnlyHint === undefined && raw.read_only === true)
  const destructive =
    annotations?.destructiveHint === true ||
    (annotations?.destructiveHint === undefined && raw.destructive === true)
  return {
    name,
    server_name: typeof raw.server_name === 'string' && raw.server_name.trim() ? raw.server_name.trim() : 'unknown',
    tool_name: typeof raw.tool_name === 'string' && raw.tool_name.trim() ? raw.tool_name.trim() : name,
    description: typeof raw.description === 'string' ? raw.description : '',
    ...(raw.input_schema && typeof raw.input_schema === 'object'
      ? { input_schema: raw.input_schema as Record<string, unknown> }
      : {}),
    ...(annotations ? { annotations } : {}),
    read_only: readOnly,
    destructive,
  }
}

function mcpPolicyMeta(tool: CatsMcpToolDescriptor): CatsMcpToolPolicyMeta {
  if (tool.annotations) {
    return {
      readOnlyHint: tool.annotations.readOnlyHint,
      destructiveHint: tool.annotations.destructiveHint,
    }
  }
  return {
    readOnly: tool.read_only,
    destructive: tool.destructive === false ? false : undefined,
  }
}

export class CatsToolBroker {
  private readonly policy: CatsPermissionPolicy
  private readonly approvalBridge?: CatsApprovalBridge
  private readonly approvalTimeoutMs?: number
  private readonly maxIdempotencyEntries: number
  private readonly maxRunSnapshots: number
  private readonly nowFn: () => number
  private readonly mcpRegistry?: ToolRegistry
  private readonly explicitMcpBridge?: CatsMcpBridge
  private readonly idempotencyCache = new Map<string, CatsToolResult>()
  private readonly runMcpSnapshots = new Map<string, RunMcpSnapshot>()
  private readonly pendingRunSnapshots = new Map<string, Promise<RunMcpSnapshot>>()

  constructor(options: CatsToolBrokerOptions = {}) {
    this.policy = options.policy ?? new CatsPermissionPolicy()
    this.approvalBridge = options.approvalBridge
    this.approvalTimeoutMs = options.approvalTimeoutMs
    this.maxIdempotencyEntries = Math.max(1, options.maxIdempotencyEntries ?? MAX_IDEMPOTENCY_CACHE)
    this.maxRunSnapshots = Math.max(1, options.maxRunSnapshots ?? MAX_ACTIVE_RUN_SNAPSHOTS)
    this.nowFn = options.nowFn ?? (() => Date.now())
    this.mcpRegistry = options.mcpRegistry
    this.explicitMcpBridge = options.mcpBridge
  }

  /**
   * Registry-backed bridge: uses getMcpManager(registry) to confirm the registry
   * still owns a live manager and exposes only wrapped connected MCP tools.
   */
  private getMcpBridge(): CatsMcpBridge | undefined {
    if (this.explicitMcpBridge) return this.explicitMcpBridge
    const registry = this.mcpRegistry
    if (!registry) return undefined
    return {
      listTools: async () => {
        const manager = getMcpManager(registry)
        if (!manager) return []
        await manager.refreshIfChanged().catch(() => undefined)
        const out: CatsMcpToolDescriptor[] = []
        for (const tool of registry.getAllTools({ stableSort: false })) {
          if (!tool.isMcp || !tool.mcpInfo) continue
          const descriptor = normalizeMcpDescriptor({
            name: tool.name,
            server_name: tool.mcpInfo.serverName,
            tool_name: tool.mcpInfo.toolName,
            description: typeof tool.description === 'string' ? tool.description : '',
            input_schema: tool.parametersJsonSchema,
            ...(tool.mcpAnnotations ? { annotations: tool.mcpAnnotations } : {}),
            read_only: tool.isReadOnly?.() === true,
            destructive: tool.isDestructive?.() === true,
          })
          if (descriptor) out.push(descriptor)
        }
        return out
      },
      callTool: async (name, args, context) => {
        const manager = getMcpManager(registry)
        if (!manager) throw new Error('MCP manager is unavailable')
        const tool = registry.getTool(name)
        if (!tool || !tool.isMcp) throw new Error(`MCP tool '${name}' is not registered`)
        return await tool.execute(args, {
          workspaceRoot: context.workspaceRoot,
          toolCallId: context.toolCallId,
        })
      },
    }
  }

  /**
   * Release the MCP catalog/annotation snapshot pinned for a run when it reaches
   * a terminal state (completed/cancelled/failed). Returns true if anything was
   * released (including a snapshot still being built).
   */
  releaseRun(runId: string): boolean {
    const id = typeof runId === 'string' ? runId.trim() : ''
    if (!id) return false
    let released = this.runMcpSnapshots.delete(id)
    if (this.pendingRunSnapshots.delete(id)) {
      released = true
    }
    return released
  }

  /** Alias for releaseRun; kept explicit for callers wiring run terminal events. */
  releaseRunSnapshot(runId: string): boolean {
    return this.releaseRun(runId)
  }

  /** Number of currently pinned run MCP snapshots (diagnostics/tests). */
  getRunSnapshotCount(): number {
    return this.runMcpSnapshots.size
  }

  private touchRunSnapshot(runId: string, snapshot: RunMcpSnapshot): void {
    snapshot.lastUsedAt = this.nowFn()
    // Refresh LRU position (Map preserves insertion order).
    this.runMcpSnapshots.delete(runId)
    this.runMcpSnapshots.set(runId, snapshot)
  }

  private async buildRunMcpSnapshot(runId: string): Promise<RunMcpSnapshot> {
    const catalog = await this.listMcpTools()
    const tools = new Map<string, RunMcpSnapshotTool>()
    for (const descriptor of catalog) {
      tools.set(descriptor.name, cloneRunSnapshotTool(descriptor))
    }
    const now = this.nowFn()
    return { runId, tools, createdAt: now, lastUsedAt: now }
  }

  private ensureRunMcpSnapshot(runId: string): Promise<RunMcpSnapshot> {
    const existing = this.runMcpSnapshots.get(runId)
    if (existing) {
      this.touchRunSnapshot(runId, existing)
      return Promise.resolve(existing)
    }
    const pending = this.pendingRunSnapshots.get(runId)
    if (pending) return pending

    const promise = this.buildRunMcpSnapshot(runId).then(
      snapshot => {
        if (this.pendingRunSnapshots.get(runId) === promise) {
          this.pendingRunSnapshots.delete(runId)
          if (!this.runMcpSnapshots.has(runId)) {
            this.runMcpSnapshots.set(runId, snapshot)
            while (this.runMcpSnapshots.size > this.maxRunSnapshots) {
              const oldest = this.runMcpSnapshots.keys().next().value as string | undefined
              if (oldest === undefined || oldest === runId) break
              this.runMcpSnapshots.delete(oldest)
            }
          }
          // Re-touch in case map insertion order changed while awaiting.
          this.touchRunSnapshot(runId, this.runMcpSnapshots.get(runId) ?? snapshot)
        }
        return snapshot
      },
      error => {
        if (this.pendingRunSnapshots.get(runId) === promise) {
          this.pendingRunSnapshots.delete(runId)
        }
        throw error
      }
    )
    this.pendingRunSnapshots.set(runId, promise)
    return promise
  }

  private async resolveRunMcpTool(
    runId: string,
    toolName: string
  ): Promise<RunMcpSnapshotTool | undefined> {
    const snapshot = await this.ensureRunMcpSnapshot(runId)
    return snapshot.tools.get(toolName)
  }

  /** Dynamic MCP tool discovery (optionally filtered to the provided Cats permission mode). */
  async listMcpTools(permissionMode?: string): Promise<CatsMcpToolDescriptor[]> {
    const bridge = this.getMcpBridge()
    if (!bridge) return []
    const raw = await bridge.listTools(permissionMode)
    const list = Array.isArray(raw) ? raw : []
    const seen = new Set<string>()
    const tools: CatsMcpToolDescriptor[] = []
    for (const item of list) {
      const descriptor = normalizeMcpDescriptor(item as Partial<CatsMcpToolDescriptor> & Record<string, unknown>)
      if (!descriptor || seen.has(descriptor.name)) continue
      seen.add(descriptor.name)
      if (permissionMode) {
        const decision = this.policy.evaluateMcp(permissionMode, mcpPolicyMeta(descriptor), descriptor.name)
        if (!decision.allowed && !decision.requiresApproval) continue
      }
      tools.push(descriptor)
    }
    return tools.sort((a, b) => a.name.localeCompare(b.name))
  }

  private async dispatchMcpTool(
    toolName: string,
    args: Record<string, unknown>,
    workspaceReal: string,
    toolCallId?: string,
    binding?: { runId?: string; catId?: string; permissionMode?: string }
  ): Promise<unknown> {
    const bridge = this.getMcpBridge()
    if (!bridge) {
      throw new BrokerError('denied', 'mcp_unavailable', 'MCP manager is unavailable')
    }
    // J2Y/NEW-01 defensive binding: legacy tool-RPC MCP dispatch must carry
    // run_id + cat_id + workspace_path; otherwise fail closed without calling the bridge.
    const runId = typeof binding?.runId === 'string' ? binding.runId.trim() : ''
    const catId = typeof binding?.catId === 'string' ? binding.catId.trim() : ''
    if (!runId || !catId || !workspaceReal || !workspaceReal.trim()) {
      throw new BrokerError(
        'denied',
        'binding_required',
        'MCP tool dispatch requires run_id, cat_id, and workspace_path binding'
      )
    }
    const permissionMode = typeof binding?.permissionMode === 'string' ? binding.permissionMode.trim() : ''
    try {
      const result = await bridge.callTool(toolName, args, {
        workspaceRoot: workspaceReal,
        toolCallId,
        runId,
        catId,
        ...(permissionMode ? { permissionMode } : {}),
      })
      return truncateMcpResult(result)
    } catch (error) {
      if (error instanceof BrokerError) throw error
      throw new BrokerError(
        'error',
        'mcp_tool_error',
        error instanceof Error ? error.message : String(error)
      )
    }
  }

  async execute(rawReq: CatsToolRequest): Promise<CatsToolResult> {
    const requestId =
      rawReq && typeof rawReq.request_id === 'string' && rawReq.request_id.trim()
        ? rawReq.request_id.trim()
        : 'unknown'
    const auditId = `audit_${randomUUID()}`

    if (!rawReq || typeof rawReq !== 'object') {
      return {
        request_id: requestId,
        status: 'error',
        error: { code: 'invalid_request', message: 'request must be an object' },
        audit_id: auditId,
      }
    }

    const runId = typeof rawReq.run_id === 'string' ? rawReq.run_id.trim() : ''
    const catId = typeof rawReq.cat_id === 'string' ? rawReq.cat_id.trim() : ''
    const toolId = typeof rawReq.tool_id === 'string' ? rawReq.tool_id.trim() : ''

    if (!runId || !catId || !toolId) {
      return {
        request_id: requestId,
        status: 'error',
        error: { code: 'invalid_request', message: 'run_id, cat_id, and tool_id are required' },
        audit_id: auditId,
      }
    }

    const deadlineMs = parseDeadlineMs(rawReq.deadline)
    if (deadlineMs === null) {
      return {
        request_id: requestId,
        status: 'error',
        error: { code: 'invalid_deadline', message: 'deadline must be a valid ISO timestamp or epoch ms' },
        audit_id: auditId,
      }
    }
    if (this.nowFn() > deadlineMs) {
      return {
        request_id: requestId,
        status: 'error',
        error: { code: 'deadline_expired', message: 'tool request deadline has expired' },
        audit_id: auditId,
      }
    }

    const idempotencyKey =
      typeof rawReq.idempotency_key === 'string' && rawReq.idempotency_key.trim()
        ? rawReq.idempotency_key.trim()
        : ''
    const cacheKey = idempotencyKey ? `${catId}:${runId}:${toolId}:${idempotencyKey}` : ''
    if (cacheKey) {
      const cached = this.idempotencyCache.get(cacheKey)
      if (cached) {
        return { ...cached, request_id: requestId }
      }
    }

    const isMcpTool = toolId.startsWith('mcp__')
    let mcpTool: CatsMcpToolDescriptor | undefined
    let mcpToolPolicyMeta: CatsMcpToolPolicyMeta | undefined
    if (isMcpTool) {
      try {
        // Pin the first resolved MCP catalog + annotations/policy metadata for
        // this run_id so background server reconnects cannot drift policy
        // decisions mid-run. The snapshot is released on run terminal via
        // releaseRun(runId) or LRU-evicted beyond maxRunSnapshots.
        const resolved = await this.resolveRunMcpTool(runId, toolId)
        mcpTool = resolved?.descriptor
        mcpToolPolicyMeta = resolved?.policyMeta
      } catch (error) {
        return {
          request_id: requestId,
          status: 'denied',
          error: {
            code: 'mcp_unavailable',
            message: error instanceof Error ? error.message : String(error),
          },
          audit_id: auditId,
        }
      }
      if (!mcpTool) {
        const denied: CatsToolResult = {
          request_id: requestId,
          status: 'denied',
          error: {
            code: 'unknown_tool',
            message: `MCP tool '${toolId}' is not connected or not registered`,
          },
          audit_id: auditId,
        }
        this.storeIdempotent(cacheKey, denied)
        return denied
      }
    }

    const decision = mcpTool
      ? this.policy.evaluateMcp(
          rawReq.permission_mode,
          mcpToolPolicyMeta ?? mcpPolicyMeta(mcpTool),
          toolId
        )
      : this.policy.evaluate(rawReq.permission_mode, toolId)
    if (!decision.allowed && !decision.requiresApproval) {
      const denied: CatsToolResult = {
        request_id: requestId,
        status: 'denied',
        error: {
          code: decision.code ?? 'permission_denied',
          message: decision.reason ?? 'tool denied by permission policy',
        },
        audit_id: auditId,
      }
      this.storeIdempotent(cacheKey, denied)
      return denied
    }

    try {
      const hasRawWorkspace =
        typeof rawReq.workspace_path === 'string' && rawReq.workspace_path.trim().length > 0
      const workspaceReal =
        CONTROLLED_INTERACTIVE_TOOL_IDS.has(toolId) && !hasRawWorkspace
          ? ''
          : this.resolveWorkspaceRoot(rawReq.workspace_path)
      const args =
        rawReq.arguments && typeof rawReq.arguments === 'object' && !Array.isArray(rawReq.arguments)
          ? rawReq.arguments
          : {}

      this.validateToolBeforeDispatch(toolId, args, workspaceReal)

      let updatedInput: Record<string, unknown> | undefined
      if (decision.requiresApproval) {
        if (!this.approvalBridge) {
          if (toolId === 'AskUserQuestion') {
            const dispatchToolCallId =
              typeof rawReq.tool_call_id === 'string' ? rawReq.tool_call_id : undefined
            const result = await this.dispatchTool(toolId, args, workspaceReal, dispatchToolCallId)
            const ok: CatsToolResult = {
              request_id: requestId,
              status: 'ok',
              result,
              audit_id: auditId,
            }
            this.storeIdempotent(cacheKey, ok)
            return ok
          }
          throw new BrokerError(
            'denied',
            'approval_unavailable',
            `tool '${toolId}' requires user approval, but no approval bridge is configured`
          )
        }
        const mode = typeof rawReq.permission_mode === 'string' ? rawReq.permission_mode.trim() : ''
        const toolCallId =
          (typeof rawReq.tool_call_id === 'string' && rawReq.tool_call_id.trim()) ||
          idempotencyKey ||
          requestId
        const normalizedArgsHash = computeArgsHash(args)
        const argsPreview = buildArgsPreview(toolId, args)
        const approval = await this.approvalBridge.requestApproval(
          {
            run_id: runId,
            cat_id: catId,
            tool_call_id: toolCallId,
            tool_name: toolId,
            normalized_args_hash: normalizedArgsHash,
            workspace_path: workspaceReal,
            permission_mode: mode,
            args_preview: argsPreview,
            ...(toolId === 'AskUserQuestion' ? { tool_args: args } : {}),
          },
          this.approvalTimeoutMs
        )
        const verified = this.approvalBridge.verifyAndConsume(approval.approval_id, {
          run_id: runId,
          cat_id: catId,
          tool_call_id: toolCallId,
          tool_name: toolId,
          normalized_args_hash: normalizedArgsHash,
          workspace_path: workspaceReal,
          permission_mode: mode,
        })
        if (!verified.ok) {
          throw new BrokerError('denied', verified.code, verified.reason)
        }
        if (toolId === 'AskUserQuestion') {
          updatedInput = verified.approval.updated_input
        }
      }

      const mcpBinding = {
        runId,
        catId,
        permissionMode: typeof rawReq.permission_mode === 'string' ? rawReq.permission_mode.trim() : undefined,
      }
      const result = await this.dispatchTool(
        toolId,
        args,
        workspaceReal,
        typeof rawReq.tool_call_id === 'string' ? rawReq.tool_call_id : undefined,
        updatedInput,
        toolId.startsWith('mcp__') ? mcpBinding : undefined
      )
      const ok: CatsToolResult = {
        request_id: requestId,
        status: 'ok',
        result,
        audit_id: auditId,
      }
      this.storeIdempotent(cacheKey, ok)
      return ok
    } catch (error) {
      if (error instanceof BrokerError) {
        const failed: CatsToolResult = {
          request_id: requestId,
          status: error.status,
          error: { code: error.code, message: error.message },
          audit_id: auditId,
        }
        this.storeIdempotent(cacheKey, failed)
        return failed
      }
      return {
        request_id: requestId,
        status: 'error',
        error: {
          code: 'tool_execution_error',
          message: error instanceof Error ? error.message : String(error),
        },
        audit_id: auditId,
      }
    }
  }

  private storeIdempotent(cacheKey: string, result: CatsToolResult): void {
    if (!cacheKey) return
    if (this.idempotencyCache.size >= this.maxIdempotencyEntries && !this.idempotencyCache.has(cacheKey)) {
      const oldestKey = this.idempotencyCache.keys().next().value
      if (oldestKey !== undefined) {
        this.idempotencyCache.delete(oldestKey)
      }
    }
    this.idempotencyCache.set(cacheKey, result)
  }

  private resolveWorkspaceRoot(rawWorkspacePath: unknown): string {
    const workspacePath = typeof rawWorkspacePath === 'string' ? rawWorkspacePath.trim() : ''
    if (!workspacePath || workspacePath.includes('\0')) {
      throw new BrokerError('denied', 'workspace_required', 'workspace_path is required')
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(workspacePath)
    } catch {
      throw new BrokerError('error', 'workspace_not_found', 'workspace_path does not exist')
    }
    if (!stat.isDirectory()) {
      throw new BrokerError('error', 'workspace_not_directory', 'workspace_path is not a directory')
    }
    try {
      return fs.realpathSync(workspacePath)
    } catch {
      throw new BrokerError('error', 'workspace_not_found', 'workspace_path could not be resolved')
    }
  }

  private resolveInsideWorkspace(workspaceReal: string, rawTarget: unknown): { realPath: string; relPath: string } {
    const target = typeof rawTarget === 'string' ? rawTarget.trim() : ''
    const result = resolvePathBoundary(workspaceReal, rawTarget, {
      rejectUnc: true,
      allowRoot: true,
      trim: true,
      realpath: 'existing'
    })
    if (!result.ok) {
      if (result.reason === 'invalid') {
        throw new BrokerError('error', 'invalid_path', 'path must be a non-empty string')
      }
      if (result.reason === 'unc') {
        throw new BrokerError(
          'denied',
          'workspace_escape_denied',
          `path '${target}' escapes the bound workspace`
        )
      }
      if (result.reason === 'escape') {
        const message =
          result.failedAt === 'real'
            ? `resolved path '${target}' escapes the bound workspace`
            : `path '${target}' escapes the bound workspace`
        throw new BrokerError('denied', 'workspace_escape_denied', message)
      }
      throw new BrokerError('error', 'path_not_found', `path '${target}' does not exist`)
    }
    return { realPath: result.path, relPath: result.relPath }
  }

  private resolveWritableInsideWorkspace(
    workspaceReal: string,
    rawTarget: unknown
  ): { targetPath: string; relPath: string } {
    const target = typeof rawTarget === 'string' ? rawTarget.trim() : ''
    const result = resolvePathBoundary(workspaceReal, rawTarget, {
      rejectUnc: true,
      allowRoot: true,
      trim: true,
      realpath: 'parent-fallback'
    })
    if (!result.ok) {
      if (result.reason === 'invalid') {
        throw new BrokerError('error', 'invalid_path', 'path must be a non-empty string')
      }
      if (result.reason === 'unc') {
        throw new BrokerError(
          'denied',
          'workspace_escape_denied',
          `path '${target}' escapes the bound workspace`
        )
      }
      if (result.reason === 'escape') {
        const message =
          result.failedAt === 'ancestor'
            ? `resolved ancestor of '${target}' escapes the bound workspace`
            : result.failedAt === 'real'
              ? `resolved path '${target}' escapes the bound workspace`
              : `path '${target}' escapes the bound workspace`
        throw new BrokerError('denied', 'workspace_escape_denied', message)
      }
      if (result.reason === 'not_directory') {
        const message =
          result.failedAt === 'ancestor'
            ? `ancestor of '${target}' is not a directory`
            : `path '${target}' is not a directory`
        throw new BrokerError('error', 'invalid_path', message)
      }
      if (result.reason === 'io_error') {
        const message =
          result.failedAt === 'ancestor'
            ? `ancestor of '${target}' could not be resolved inside workspace`
            : result.failedAt === 'real'
              ? `resolved path '${target}' could not be verified inside workspace`
              : `path '${target}' could not be verified inside workspace`
        throw new BrokerError('denied', 'workspace_escape_denied', message)
      }
      throw new BrokerError('error', 'path_not_found', `path '${target}' does not exist`)
    }
    if (result.relPath === '.') {
      throw new BrokerError('error', 'not_a_file', `path '${target}' is a directory`)
    }
    if (result.existed) {
      let stat: fs.Stats
      try {
        stat = fs.statSync(result.path)
      } catch {
        throw new BrokerError(
          'denied',
          'workspace_escape_denied',
          `resolved path '${target}' could not be verified inside workspace`
        )
      }
      if (stat.isDirectory()) {
        throw new BrokerError('error', 'not_a_file', `path '${target}' is a directory`)
      }
    }
    return { targetPath: result.path, relPath: result.relPath }
  }

  private validateToolBeforeDispatch(
    toolId: string,
    args: Record<string, unknown>,
    workspaceReal: string
  ): void {
    if (toolId === 'AskUserQuestion') {
      const parsed = askUserQuestionTool.parameters.safeParse(args)
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`)
          .join('; ')
        throw new BrokerError('denied', 'invalid_args', detail || 'invalid AskUserQuestion arguments')
      }
      return
    }
    if (toolId === 'write_file') {
      this.resolveWritableInsideWorkspace(workspaceReal, args.path)
      if (typeof args.content !== 'string') {
        throw new BrokerError('error', 'invalid_arguments', 'content must be a string')
      }
      return
    }
    if (toolId === 'edit_file') {
      const { realPath, relPath } = this.resolveInsideWorkspace(workspaceReal, args.path)
      if (!fs.statSync(realPath).isFile()) {
        throw new BrokerError('error', 'not_a_file', `path '${relPath}' is not a file`)
      }
      if (typeof args.old_text !== 'string' || args.old_text.length === 0) {
        throw new BrokerError('error', 'invalid_arguments', 'old_text must be a non-empty string')
      }
      if (typeof args.new_text !== 'string') {
        throw new BrokerError('error', 'invalid_arguments', 'new_text must be a string')
      }
      return
    }
    if (toolId === 'delete_file') {
      const { realPath, relPath } = this.resolveInsideWorkspace(workspaceReal, args.path)
      if (!fs.statSync(realPath).isFile()) {
        throw new BrokerError('error', 'not_a_file', `path '${relPath}' is not a file`)
      }
    }
  }

  private async dispatchTool(
    toolId: string,
    args: Record<string, unknown>,
    workspaceReal: string,
    toolCallId?: string,
    updatedInput?: Record<string, unknown>,
    binding?: { runId?: string; catId?: string; permissionMode?: string }
  ): Promise<unknown> {
    if (toolId.startsWith('mcp__')) {
      return this.dispatchMcpTool(toolId, args, workspaceReal, toolCallId, binding)
    }
    switch (toolId) {
      case 'AskUserQuestion':
        return await askUserQuestionTool.execute(
          { ...args, ...(updatedInput ?? {}) },
          { workspaceRoot: workspaceReal, toolCallId }
        )
      case 'read_file':
        return this.runReadFile(args, workspaceReal)
      case 'list_dir':
        return this.runListDir(args, workspaceReal)
      case 'search_files':
        return this.runSearchFiles(args, workspaceReal)
      case 'git_status':
        return await this.runGitStatus(workspaceReal)
      case 'write_file':
        return this.runWriteFile(args, workspaceReal)
      case 'edit_file':
        return this.runEditFile(args, workspaceReal)
      case 'delete_file':
        return this.runDeleteFile(args, workspaceReal)
      default:
        throw new BrokerError('denied', 'unknown_tool', `unknown tool '${toolId}'`)
    }
  }

  private runWriteFile(args: Record<string, unknown>, workspaceReal: string): Record<string, unknown> {
    if (typeof args.content !== 'string') {
      throw new BrokerError('error', 'invalid_arguments', 'content must be a string')
    }
    const { targetPath, relPath } = this.resolveWritableInsideWorkspace(workspaceReal, args.path)
    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, args.content, 'utf8')
    return {
      path: relPath,
      bytes_written: Buffer.byteLength(args.content, 'utf8'),
    }
  }

  private runEditFile(args: Record<string, unknown>, workspaceReal: string): Record<string, unknown> {
    if (typeof args.old_text !== 'string' || args.old_text.length === 0) {
      throw new BrokerError('error', 'invalid_arguments', 'old_text must be a non-empty string')
    }
    if (typeof args.new_text !== 'string') {
      throw new BrokerError('error', 'invalid_arguments', 'new_text must be a string')
    }
    const { realPath, relPath } = this.resolveInsideWorkspace(workspaceReal, args.path)
    if (!fs.statSync(realPath).isFile()) {
      throw new BrokerError('error', 'not_a_file', `path '${relPath}' is not a file`)
    }
    const current = fs.readFileSync(realPath, 'utf8')
    const firstIdx = current.indexOf(args.old_text)
    if (firstIdx === -1) {
      throw new BrokerError('error', 'edit_target_not_found', `old_text not found in '${relPath}'`)
    }
    const replaceAll = args.replace_all === true
    if (!replaceAll && current.indexOf(args.old_text, firstIdx + args.old_text.length) !== -1) {
      throw new BrokerError(
        'error',
        'edit_target_not_unique',
        `old_text matches multiple locations in '${relPath}'`
      )
    }
    const updated = replaceAll
      ? current.split(args.old_text).join(args.new_text)
      : `${current.slice(0, firstIdx)}${args.new_text}${current.slice(firstIdx + args.old_text.length)}`
    fs.writeFileSync(realPath, updated, 'utf8')
    return {
      path: relPath,
      bytes_written: Buffer.byteLength(updated, 'utf8'),
    }
  }

  private runDeleteFile(args: Record<string, unknown>, workspaceReal: string): Record<string, unknown> {
    const { realPath, relPath } = this.resolveInsideWorkspace(workspaceReal, args.path)
    if (!fs.statSync(realPath).isFile()) {
      throw new BrokerError('error', 'not_a_file', `path '${relPath}' is not a file`)
    }
    fs.unlinkSync(realPath)
    return {
      path: relPath,
      deleted: true,
    }
  }

  private runReadFile(args: Record<string, unknown>, workspaceReal: string): Record<string, unknown> {
    const { realPath, relPath } = this.resolveInsideWorkspace(workspaceReal, args.path)
    const stat = fs.statSync(realPath)
    if (!stat.isFile()) {
      throw new BrokerError('error', 'not_a_file', `path '${relPath}' is not a file`)
    }
    if (stat.size > MAX_READ_FILE_BYTES && args.start_line === undefined && args.end_line === undefined) {
      // Read bounded prefix only.
      const fd = fs.openSync(realPath, 'r')
      try {
        const buf = Buffer.alloc(MAX_TOOL_OUTPUT_BYTES)
        const bytesRead = fs.readSync(fd, buf, 0, MAX_TOOL_OUTPUT_BYTES, 0)
        const content = buf.subarray(0, bytesRead).toString('utf8')
        return { path: relPath, content, truncated: true }
      } finally {
        fs.closeSync(fd)
      }
    }

    const raw = fs.readFileSync(realPath, 'utf8')
    const lines = raw.split(/\r?\n/)
    const totalLines = lines.length

    let slice = raw
    if (args.start_line !== undefined || args.end_line !== undefined) {
      const start =
        typeof args.start_line === 'number' && Number.isInteger(args.start_line) && args.start_line >= 1
          ? args.start_line
          : 1
      const end =
        typeof args.end_line === 'number' && Number.isInteger(args.end_line) && args.end_line >= start
          ? args.end_line
          : totalLines
      slice = lines.slice(start - 1, end).join('\n')
    }

    const { text, truncated } = truncateUtf8(slice, MAX_TOOL_OUTPUT_BYTES)
    return {
      path: relPath,
      content: text,
      total_lines: totalLines,
      truncated,
    }
  }

  private runListDir(args: Record<string, unknown>, workspaceReal: string): Record<string, unknown> {
    const target = args.path === undefined ? '.' : args.path
    const { realPath, relPath } = this.resolveInsideWorkspace(workspaceReal, target)
    const stat = fs.statSync(realPath)
    if (!stat.isDirectory()) {
      throw new BrokerError('error', 'not_a_directory', `path '${relPath}' is not a directory`)
    }

    const dirents = fs.readdirSync(realPath, { withFileTypes: true })
    dirents.sort((a, b) => a.name.localeCompare(b.name))

    const entries: Array<{ name: string; type: 'dir' | 'file' | 'symlink' }> = []
    let truncated = dirents.length > MAX_TOOL_ENTRIES
    let byteCount = 2

    for (const entry of dirents.slice(0, MAX_TOOL_ENTRIES)) {
      const item = {
        name: entry.name,
        type: entry.isDirectory() ? ('dir' as const) : entry.isSymbolicLink() ? ('symlink' as const) : ('file' as const),
      }
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
      if (byteCount + itemBytes > MAX_TOOL_OUTPUT_BYTES) {
        truncated = true
        break
      }
      byteCount += itemBytes
      entries.push(item)
    }

    return {
      path: relPath,
      entries,
      truncated,
    }
  }

  private runSearchFiles(args: Record<string, unknown>, workspaceReal: string): Record<string, unknown> {
    const rawQuery = typeof args.query === 'string' ? args.query : typeof args.pattern === 'string' ? args.pattern : ''
    const query = rawQuery.trim()
    if (!query) {
      throw new BrokerError('error', 'invalid_arguments', 'query must be a non-empty string')
    }
    const target = args.path === undefined ? '.' : args.path
    const { realPath, relPath } = this.resolveInsideWorkspace(workspaceReal, target)
    const needle = query.toLowerCase()

    const matches: Array<{ path: string; line: number; text: string }> = []
    let truncated = false
    let outputBytes = 2

    const scanFile = (fileReal: string): void => {
      if (truncated) return
      let stat: fs.Stats
      try {
        stat = fs.statSync(fileReal)
      } catch {
        return
      }
      if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) return
      let buf: Buffer
      try {
        buf = fs.readFileSync(fileReal)
      } catch {
        return
      }
      if (buf.includes(0)) return
      const content = buf.toString('utf8')
      const lines = content.split(/\r?\n/)
      const fileRel = path.relative(workspaceReal, fileReal).replace(/\\/g, '/')
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(needle)) {
          const entry = {
            path: fileRel,
            line: i + 1,
            text: lines[i].slice(0, 300),
          }
          const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
          if (matches.length >= MAX_TOOL_ENTRIES || outputBytes + entryBytes > MAX_TOOL_OUTPUT_BYTES) {
            truncated = true
            return
          }
          outputBytes += entryBytes
          matches.push(entry)
        }
      }
    }

    const walk = (dirReal: string): void => {
      if (truncated) return
      let dirents: fs.Dirent[]
      try {
        dirents = fs.readdirSync(dirReal, { withFileTypes: true })
      } catch {
        return
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of dirents) {
        if (truncated) return
        if (SKIP_SEARCH_DIRS.has(entry.name)) continue
        const child = path.join(dirReal, entry.name)
        let childReal: string
        try {
          childReal = fs.realpathSync(child)
        } catch {
          continue
        }
        if (!isPathWithinBoundary(workspaceReal, childReal, true)) continue
        if (entry.isDirectory()) {
          walk(childReal)
        } else if (entry.isFile()) {
          scanFile(childReal)
        }
      }
    }

    const rootStat = fs.statSync(realPath)
    if (rootStat.isFile()) {
      scanFile(realPath)
    } else if (rootStat.isDirectory()) {
      walk(realPath)
    }

    return {
      path: relPath,
      query,
      matches,
      truncated,
    }
  }

  private async runGitStatus(workspaceReal: string): Promise<Record<string, unknown>> {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1'], {
        cwd: workspaceReal,
        shell: false,
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
        },
      })
      const lines = stdout
        .split(/\r?\n/)
        .map(line => line.trimEnd())
        .filter(line => line.length > 0)
      const truncated = lines.length > MAX_TOOL_ENTRIES
      const entries = lines.slice(0, MAX_TOOL_ENTRIES).map(line => ({
        status: line.slice(0, 2).trim(),
        path: line.slice(3),
      }))
      const { text } = truncateUtf8(JSON.stringify(entries), MAX_TOOL_OUTPUT_BYTES)
      const boundedEntries = text.length < JSON.stringify(entries).length ? entries.slice(0, 50) : entries
      return {
        entries: boundedEntries,
        clean: lines.length === 0,
        truncated: truncated || boundedEntries.length < entries.length,
      }
    } catch (error) {
      throw new BrokerError(
        'error',
        'git_status_failed',
        error instanceof Error ? error.message : String(error)
      )
    }
  }
}
