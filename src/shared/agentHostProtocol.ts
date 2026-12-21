import { z } from 'zod'
import type { AgentEvent, CronRun, ProviderConfig, ReasoningEffort, ToolContentBlock } from './types'
import { LaunchPermissionSchema, type LaunchPermission } from './permissionModes'
import { PERSON_DETAIL_MAX_LENGTH, formatPersonDetail } from './clientErrorRedaction'

/** Strict launch patch (WP3): unknown/reserved keys, NULs and over-limit values are rejected. */
export { LaunchPermissionSchema, type LaunchPermission }

export const HOST_PROTOCOL_VERSION = 1
export type HostSessionPersistence = 'native' | 'external'
export type HostSessionIndexing = 'native' | 'disabled'
export type HostWorkspaceContext = 'none' | 'bound'
export type HostCatsPermissionMode = 'read_only' | 'controlled' | 'workspace_write'

export type HostSystemPromptProfile =
  | { kind: 'native' }
  | {
      kind: 'cats'
      catName?: string
      soulPrompt?: string
      capabilitySummary?: string
    }

export interface HostLLMImage {
  dataUrl: string
  mimeType: string
  name?: string
}

export interface HostLLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string
  toolContent?: ToolContentBlock[]
  images?: HostLLMImage[]
  name?: string
  tool_call_id?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: {
      name: string
      arguments: string
    }
  }>
}

/** T5: structured MCP tool grant shared by Cats sidecar -> runner -> AgentHost. */
export interface HostAllowedMcpTool {
  server: string
  tool: string
  readOnly?: boolean
}

export interface HostTurnSubmission {
  workspaceId?: string
  sessionId: string
  prompt: string
  displayPrompt?: string
  workspace?: string
  providerConfig?: ProviderConfig
  permissionMode?: 'auto' | 'ask'
  writeAccess?: 'readonly' | 'allow'
  maxTurns?: number
  timeoutMs?: number
  reasoningEffort?: ReasoningEffort
  sessionTitle?: string
  restrictFileWrites?: boolean
  cronWriteRoots?: string[]
  sessionPersistence?: HostSessionPersistence
  sessionIndexing?: HostSessionIndexing
  workspaceContext?: HostWorkspaceContext
  initialMessages?: HostLLMMessage[]
  executionScopeId?: string
  /** Sidecar run id for Cat Mail provenance (from_cat_id/run_id tool context). */
  executionRunId?: string
  systemPromptProfile?: HostSystemPromptProfile
  toolAllowlist?: string[]
  catsPermissionMode?: HostCatsPermissionMode
  /** T5: normalized structured MCP grants (always present for Cats runs, even when empty). */
  allowedMcpTools?: HostAllowedMcpTool[]
  /** T5: normalized skill name allowlist (always present for Cats runs, even when empty). */
  allowedSkills?: string[]
  /** WP3: agent identity used by CatsPermissionResolver ('native' | 'cats' | ...). */
  agentType?: string
  /** WP3: raw launch permission patch; validated strictly by LaunchPermissionSchema. */
  launchPermission?: LaunchPermission
  /** WP3: explicit bot cat id (falls back to executionScopeId for Cats runs). */
  catId?: string
  /** WP3: home-session picked tier / Orca homePermissionFollowed hint (validated by resolver). */
  homePickedMode?: string
  homePermissionFollowed?: string
  /** WP5: background turn kind. 'tidy-up' runs with an empty tool allowlist and no approvals. */
  turnKind?: HostTurnKind
}
export type HostTurnKind = 'tidy-up' | 'look-around'
/** Bind a delayed mutation to the turn the caller actually observed. */
export interface HostRunTarget {
  sessionId?: string
  expectedRunId?: string
}
export interface AcceptedTurn {
  runId: string
  userMessageId: string
  assistantMessageId: string
  timestamp: number
}
export interface HostInit {
  sessionDir: string
  indexDir: string
  workspaceRoot: string
  providerConfig: ProviderConfig
  memoryConfigDir?: string
  composerHistoryPath?: string
  /** WP3: host_meta.db directory (defaults to `<indexDir>/../cats`). */
  catsDataDir?: string
}
export interface HostError { code: string; message: string; status?: number }
export interface HostEventEnvelope {
  prevSeq?: number
  sessionId: string
  runId?: string
  hostEpoch: string
  seq: number
  event: AgentEvent
}

export const hostRequestSchema = z.object({
  type: z.literal('request'),
  protocolVersion: z.literal(HOST_PROTOCOL_VERSION),
  hostEpoch: z.string().min(1),
  requestId: z.string().min(1),
  method: z.string().min(1),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  params: z.unknown().optional(),
})
export type HostRequest = z.infer<typeof hostRequestSchema>
export type HostMessage =
  | HostRequest
  | { type: 'response'; hostEpoch: string; requestId: string; result?: unknown; error?: HostError }
  | { type: 'events'; hostEpoch: string; batch: HostEventEnvelope[] }
  | { type: 'process'; hostEpoch: string; action: 'spawn' | 'exit'; pid: number }
  | { type: 'log'; hostEpoch: string; level: 'info' | 'error'; code: string; requestId?: string; sessionId?: string; runId?: string }
  | { type: 'cron-run'; hostEpoch: string; run: CronRun }
  /**
   * WP5: text draft produced by a tool-less tidy-up / look-around turn. Entry has
   * no sidecar compile endpoint, so it publishes the draft here; the main process
   * is expected to forward it to the Cats sidecar compiler.
   */
  | HostTidyDraftMessage

export interface HostTidyDraftMessage {
  type: 'tidy-draft'
  hostEpoch: string
  sessionId: string
  runId: string
  turnKind: HostTurnKind
  /** True when the tidy-up session is bound to a bot (catId present). */
  botOfTidyUp: boolean
  status: 'draft' | 'failed'
  draft?: string
  code?: 'tidyUpNoDraft' | 'tidyUpUnfinished'
  error?: string
}

const HOST_ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/

/**
 * WP3 / T27: the host error boundary never forwards raw secrets, credentials,
 * JWTs, e-mails or absolute filesystem paths to clients; details are capped at
 * 512 characters and redaction is idempotent.
 */
export function serializeHostError(error: unknown): HostError {
  const e = error as { code?: unknown; message?: unknown; status?: number }
  const rawCode = typeof e?.code === 'string' ? e.code : ''
  const code = HOST_ERROR_CODE_RE.test(rawCode)
    ? rawCode
    : e?.status === 409
      ? 'CONFLICT'
      : 'HOST_ERROR'
  const rawMessage = typeof e?.message === 'string' && e.message.length > 0
    ? e.message
    : error === undefined || error === null
      ? 'Error'
      : String(error)
  const message = formatPersonDetail(rawMessage, { maxLength: PERSON_DETAIL_MAX_LENGTH }).slice(0, PERSON_DETAIL_MAX_LENGTH) || 'Error'
  return {
    code,
    message,
    ...(typeof e?.status === 'number' ? { status: e.status } : {}),
  }
}
