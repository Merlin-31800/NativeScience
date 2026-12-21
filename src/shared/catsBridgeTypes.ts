/**
 * Shared Cats preload/renderer bridge contracts (type-only).
 *
 * This module is intentionally runtime-free: it contains only interfaces,
 * type aliases and type-only imports so both preload (Node) and renderer
 * (browser bundle) can import it without pulling Electron/preload code into
 * the renderer bundle.
 */
import type {
  CatMetaRecord,
  CatPreferences,
  CatsTemplatesListResponse,
  CustomCatTemplate,
  GroupMetaRecord,
  ReconcileOrphansResult,
  SaveCustomTemplateInput,
  UpdateCatPreferencesInput,
  UploadAvatarBytesInput,
  UploadAvatarInput,
  UploadAvatarResult,
  UpsertCatMetaInput,
  UpsertGroupMetaInput,
} from './catsTemplates'
import type { CatsRelayBridge, GroupTurnRecord } from './catsRelay'
import type { CatsApprovalBridgeApi } from './catsApproval'
import type { CatsAutomationBridgeApi } from './catsAutomation'
import type { CatsWorktreeBridgeApi } from './catsWorktree'
import type { PermissionChoice } from './permissionModes'

export type CatsBridgeState = 'stopped' | 'starting' | 'ready' | 'error'

export interface CatsBridgeStatus {
  state: CatsBridgeState
  port?: number
  baseUrl?: string
  error?: string
}

export type CatsHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface CatsBridgeRequest {
  method: CatsHttpMethod
  path: string
  body?: unknown
  headers?: Record<string, string>
  responseType?: 'json' | 'blob'
}

export interface CatsBridgeErrorInfo {
  code: string
  message: string
}

export interface CatsBridgeResponse<T = unknown> {
  ok: boolean
  status: number
  data?: T
  base64?: string
  contentType?: string
  error?: CatsBridgeErrorInfo
}

export interface CatsSseOpenParams {
  subId: string
  catId?: string
  lastEventId?: string
}

export interface CatsSseEventPayload {
  subId: string
  id?: string
  event: string
  data: unknown
}

export interface CatsSseErrorPayload {
  subId: string
  error: string
}

/** @deprecated Use `CatsSseEventPayload` (kept as an alias for existing imports). */
export type CatsBridgeSseEvent = CatsSseEventPayload
/** @deprecated Use `CatsSseErrorPayload` (kept as an alias for existing imports). */
export type CatsBridgeSseError = CatsSseErrorPayload

// ── Wave 6A B-PRELOAD-UI: tidy / memory / host status / cat permission ──
// Types mirror the main-process channel shapes in `src/main/index.ts`
// (B-INDEX Wave 5B L1670-L1773 / Wave 6A). `cats-tidy:*` and `cats-memory:*`
// resolve with the main passthrough envelope (HTTP failures are encoded as
// `{ ok: false, status, error: { code, message } }`); `cats-host:status`
// resolves with the status payload and `cats-meta:set-cat-permission-mode`
// resolves with the updated cat permission (or rejects with a coded error).

/** Envelope returned by main's `cats-tidy:*` / `cats-memory:*` passthrough IPC. */
export interface CatsHostPassthroughEnvelope<T = unknown> {
  ok: boolean
  status: number
  data?: T
  error?: CatsBridgeErrorInfo
}

export interface CatsTidyErrorDetail {
  kind?: string
  stage?: string
  code?: string
  failure_code?: string
  detail_code?: string
  reason?: string
  message?: string
  [key: string]: unknown
}

export interface CatsTidyWriteRecord {
  path?: string
  kind?: string
  version_before?: number
  version_after?: number
  bytes?: number
  [key: string]: unknown
}

/** Result object shared by `/tidy-up/now`, `/tidy-up/draft` and `/tidy-up/undo`. */
export interface CatsTidyResult {
  ok?: boolean
  applied?: boolean
  status?: 'applied' | 'unchanged' | 'failed' | 'disabled' | 'undone' | 'not_found' | string
  mode?: string
  protocol?: string
  code?: string | null
  failure_code?: string | null
  summary?: string
  summary_record?: Record<string, unknown>
  run_id?: string | null
  writes?: CatsTidyWriteRecord[]
  error?: CatsTidyErrorDetail | string | null
  audience?: string
  [key: string]: unknown
}

export interface CatsTidyRunRecord {
  run_id?: string
  event?: string
  status?: string
  undoable?: boolean
  code?: string | null
  error?: CatsTidyErrorDetail | null
  summary?: string
  writes?: CatsTidyWriteRecord[]
  [key: string]: unknown
}

export interface CatsTidyRunsResponse {
  ok?: boolean
  cat_id?: string
  runs?: CatsTidyRunRecord[]
  history?: CatsTidyRunRecord[]
  count?: number
  tidyUp?: {
    runs?: CatsTidyRunRecord[]
    through?: string | null
    offeredAt?: string | null
    checkedAt?: string
    audience?: string
    [key: string]: unknown
  }
  audience?: string
  [key: string]: unknown
}

export interface CatsMemoryHistoryRecordView {
  id?: string
  row_id?: string
  path?: string
  version?: number
  at?: string
  actor?: string
  actor_kind?: string
  action?: string
  summary?: string
  can_undo?: boolean
  undoable?: boolean
  [key: string]: unknown
}

export interface CatsMemoryHistoryResult {
  cat_id?: string
  items?: CatsMemoryHistoryRecordView[]
  history?: CatsMemoryHistoryRecordView[]
  count?: number
  total?: number
  [key: string]: unknown
}

export interface CatsMemoryUndoResult {
  ok?: boolean
  row_id?: string
  path?: string
  version?: number
  restored_version?: number
  new_version?: number
  action?: string
  at?: string
  automation?: Record<string, unknown> | null
  [key: string]: unknown
}

/** `cats-host:status` payload and `cats-host:status-changed` push payload. */
export interface CatsHostRuntimeStatus {
  readOnly: boolean
  schemaVersion: number | null
}

export interface CatsSetCatPermissionModeResult {
  ok: boolean
  cat_id?: string
  permission_mode?: PermissionChoice | null
  [key: string]: unknown
}

export interface CatsTidyBridge {
  get: (catId: string, limit?: number) => Promise<CatsHostPassthroughEnvelope<CatsTidyRunsResponse>>
  runs: (catId: string, limit?: number) => Promise<CatsHostPassthroughEnvelope<CatsTidyRunsResponse>>
  now: (catId: string, payload?: Record<string, unknown>) => Promise<CatsHostPassthroughEnvelope<CatsTidyResult>>
  undo: (catId: string, payload?: Record<string, unknown>) => Promise<CatsHostPassthroughEnvelope<CatsTidyResult>>
}

export interface CatsMemoryBridge {
  history: (catId: string, limit?: number) => Promise<CatsHostPassthroughEnvelope<CatsMemoryHistoryResult>>
  undo: (
    catId: string,
    payload: { row_id: string } & Record<string, unknown>
  ) => Promise<CatsHostPassthroughEnvelope<CatsMemoryUndoResult>>
}

export interface CatsHostBridge {
  getStatus: () => Promise<CatsHostRuntimeStatus>
  /** Subscribe to `cats-host:status-changed`; returns the unsubscribe function. */
  onStatusChanged: (callback: (payload: CatsHostRuntimeStatus) => void) => () => void
}

export interface CatsBridge {
  getStatus: () => Promise<CatsBridgeStatus>
  ensureStarted: () => Promise<CatsBridgeStatus>
  /** Proxied through the Electron main process; returns sanitized responses. */
  request: <T = unknown>(req: CatsBridgeRequest) => Promise<CatsBridgeResponse<T>>
  openSse: (params: CatsSseOpenParams) => Promise<{ ok: boolean; error?: string }>
  closeSse: (subId: string) => Promise<void>
  onSseEvent: (callback: (payload: CatsSseEventPayload) => void) => () => void
  onSseError: (callback: (payload: CatsSseErrorPayload) => void) => () => void
  /** Wave 6A: RPC_META-gated tidy-up / memory / host status / cat permission surface. */
  tidy: CatsTidyBridge
  memory: CatsMemoryBridge
  host: CatsHostBridge
  setCatPermissionMode: (
    catId: string,
    permissionMode: PermissionChoice | null
  ) => Promise<CatsSetCatPermissionModeResult>
}

export interface CatsRelayBridgeWithEvents extends CatsRelayBridge {
  /** Subscribe to main-process GroupTurn state transitions (`cats:group-turn-updated`). */
  onTurnUpdated?: (callback: (turn: GroupTurnRecord) => void) => () => void
}

/**
 * Canonical host-owned Cats metadata bridge contract.
 *
 * `src/preload/index.ts` implements every method below unconditionally, so
 * none of them are optional here. Runtime compatibility with an older preload
 * or partial test mocks is handled centrally by `resolveCatsMetaOptional` in
 * `catsApi.ts`, not by marking individual methods optional in this contract.
 */
export interface CatsMetaBridge {
  listTemplates: () => Promise<CatsTemplatesListResponse>
  saveCustomTemplate: (input: SaveCustomTemplateInput) => Promise<CustomCatTemplate>
  deleteCustomTemplate: (templateId: string) => Promise<boolean>
  listCatMeta: () => Promise<CatMetaRecord[]>
  getCatMeta: (catId: string) => Promise<CatMetaRecord | null>
  upsertCatMeta: (input: UpsertCatMetaInput) => Promise<CatMetaRecord>
  uploadAvatar: (input: UploadAvatarInput) => Promise<UploadAvatarResult>
  uploadAvatarBytes: (input: UploadAvatarBytesInput) => Promise<UploadAvatarResult>
  getAvatarDataUrl: (hash: string) => Promise<string | null>
  deleteCatMeta: (catId: string) => Promise<boolean>
  reconcileOrphans: (liveCatIds: string[]) => Promise<ReconcileOrphansResult>
  listGroupMeta: () => Promise<GroupMetaRecord[]>
  upsertGroupMeta: (input: UpsertGroupMetaInput) => Promise<GroupMetaRecord>
  deleteGroupMeta: (groupId: string) => Promise<boolean>
  getCatPreferences: (catId: string) => Promise<CatPreferences>
  updateCatPreferences: (input: UpdateCatPreferencesInput) => Promise<CatPreferences>
  markGroupUserMessage: (groupId: string, messageId: string) => Promise<void>
  listGroupUserMessages: (groupId: string) => Promise<string[]>
  listGroupMessageDurations: (groupId: string) => Promise<Record<string, number>>
  listGroupMessageRuns: (groupId: string) => Promise<Record<string, string>>
}

// Surface the Cats IPC bridges on the single global `IElectronAPI` contract so
// renderer code can read `window.electronAPI.cats*` without `window as unknown
// as ...` casts. Properties stay optional because preload/test windows may not
// expose every bridge at runtime; availability is guarded at every call site.
declare module './types' {
  interface IElectronAPI {
    cats?: CatsBridge
    catsMeta?: CatsMetaBridge
    catsRelay?: CatsRelayBridgeWithEvents
    catsApproval?: CatsApprovalBridgeApi
    catsAutomation?: CatsAutomationBridgeApi
    catsWorktree?: CatsWorktreeBridgeApi
  }
}