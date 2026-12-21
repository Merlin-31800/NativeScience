// Cats control-plane API client锛圢ative Science Batch 2 路 Renderer IPC adapter锛?//
// 闆朵俊浠婚搧寰嬶細Owner Bearer / CSRF 鍑瘉鍙暀鍦?Electron 涓昏繘绋嬶紙CatsSidecarManager锛夊唴锛?// 娓叉煋杩涚▼涓嶆帴瑙︿换浣?token锛屼篃涓嶅啓 localStorage / sessionStorage / IndexedDB / document.cookie銆?// 鍏ㄩ儴璇锋眰涓?SSE 閮界粡 `window.electronAPI.cats` 鍐荤粨 IPC 妗ヤ唬鐞嗭紙ensureStarted / request /
// openSse / closeSse / onSseEvent / onSseError锛夈€?//
// 鏈枃浠跺繀椤讳繚鎸併€岄浂 node:* / fs 闈欐€佸鍏ラ棴鍖呫€嶁€斺€旀闈㈡覆鏌撹繘绋嬪彲瀹夊叏鎵撳寘銆?
import {
  BUILT_IN_CAT_TEMPLATES,
  DEFAULT_CAT_NOTIFICATION_PREFS,
  DEFAULT_CAT_PREFERENCES,
  type CatMetaRecord,
  type CatPreferences,
  type CatsTemplatesListResponse,
  type CustomCatTemplate,
  type GroupMetaRecord,
  type ReconcileOrphansResult,
  type SaveCustomTemplateInput,
  type UpdateCatPreferencesInput,
  type UploadAvatarBytesInput,
  type UploadAvatarInput,
  type UploadAvatarResult,
  type UpsertCatMetaInput,
  type UpsertGroupMetaInput,
} from '../../../shared/catsTemplates'
import type {
  CatsRelayBridge,
  GroupRelayMode,
  GroupRelayPrefs,
  GroupTurnRecord,
  GroupTurnStatus,
  SetGroupRelayPrefsInput,
  StartGroupTurnInput,
  StartMentionsTurnInput,
} from '../../../shared/catsRelay'

import type {
  CatsApprovalBridgeApi,
  CatsApprovalCancelResult,
  CatsApprovalDecideInput,
  CatsApprovalDecision,
  CatsApprovalHistoryItem,
  CatsApprovalUpdatedEvent,
  CatsPendingApproval,
} from '../../../shared/catsApproval'

import type {
  ArchiveCatsWorktreeInput,
  CatsWorktreeArchiveResult,
  CatsWorktreeBridgeApi,
  CatsWorktreeMergeResult,
  CatsWorktreePrepareResult,
  CatsWorktreeStatusInput,
  CatsWorktreeStatusResult,
  MergeCatsWorktreeInput,
  PrepareCatsWorktreeInput,
} from '../../../shared/catsWorktree'

// P2-D (B-ITEMS-UI): canonical Orca Items bridge types (18 typed IPC channels).
import type {
  AddItemInput,
  CancelItemInput,
  CatsItemsBridge,
  CheckedLink,
  CommentItemInput,
  DecideItemInput as CatsItemsDecideInput,
  DoneItemInput,
  ItemActor,
  ItemErrorCode,
  ItemEvent,
  ItemEventsPage,
  ItemEventsResponse,
  ItemIpcEnvelope,
  ItemLink,
  ItemLinkKind,
  ItemListCounts,
  ItemListQuery,
  ItemListResponse,
  ItemMutationResponse,
  ItemRecord,
  ItemShowPage,
  ItemShowResponse,
  ItemState,
  LinkItemInput,
  OpenedItemInput,
  OwedMailEntry,
  OwedMailQuery,
  OwedMailResponse,
  ReassignItemInput,
  ReopenItemInput,
  SetItemInput,
  SnoozeItemInput,
  UnlinkItemInput,
  UnsnoozeItemInput,
} from '../../../shared/catsItems'

export type {
  AddItemInput,
  CancelItemInput,
  CheckedLink,
  CommentItemInput,
  DoneItemInput,
  ItemActor,
  ItemErrorCode,
  ItemEvent,
  ItemEventsPage,
  ItemEventsResponse,
  ItemLink,
  ItemLinkKind,
  ItemListCounts,
  ItemListQuery,
  ItemListResponse,
  ItemMutationResponse,
  ItemRecord,
  ItemShowPage,
  ItemShowResponse,
  ItemState,
  LinkItemInput,
  OpenedItemInput,
  OwedMailEntry,
  OwedMailQuery,
  OwedMailResponse,
  ReassignItemInput,
  ReopenItemInput,
  SetItemInput,
  SnoozeItemInput,
  UnlinkItemInput,
  UnsnoozeItemInput,
}

export type {
  CatsApprovalBridgeApi,
  CatsApprovalCancelResult,
  CatsApprovalDecideInput,
  CatsApprovalDecision,
  CatsApprovalHistoryItem,
  CatsApprovalUpdatedEvent,
  CatsPendingApproval,
  ArchiveCatsWorktreeInput,
  CatsWorktreeArchiveResult,
  CatsWorktreeBridgeApi,
  CatsWorktreeMergeResult,
  CatsWorktreePrepareResult,
  MergeCatsWorktreeInput,
  CatsWorktreeStatusInput,
  CatsWorktreeStatusResult,
  PrepareCatsWorktreeInput,
  CatsRelayBridge,
  GroupRelayMode,
  GroupRelayPrefs,
  GroupTurnRecord,
  GroupTurnStatus,
  SetGroupRelayPrefsInput,
  StartGroupTurnInput,
  StartMentionsTurnInput,
}

import type {
  CatsBridge,
  CatsBridgeRequest,
  CatsBridgeResponse,
  CatsBridgeStatus,
  CatsHostPassthroughEnvelope,
  CatsHostRuntimeStatus,
  CatsMemoryBridge,
  CatsMemoryHistoryResult,
  CatsMemoryUndoResult,
  CatsMetaBridge,
  CatsRelayBridgeWithEvents,
  CatsSetCatPermissionModeResult,
  CatsTidyBridge,
  CatsTidyResult,
  CatsTidyRunsResponse,
} from '../../../shared/catsBridgeTypes'
import type { PermissionChoice } from '../../../shared/permissionModes'

export type {
  CatsBridgeState,
  CatsBridgeStatus,
  CatsBridgeRequest,
  CatsBridgeResponse,
  CatsBridgeErrorInfo,
  CatsBridgeSseEvent,
  CatsBridgeSseError,
  CatsBridge,
  CatsMetaBridge,
  CatsHostPassthroughEnvelope,
  CatsHostRuntimeStatus,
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
  CatsSetCatPermissionModeResult,
} from '../../../shared/catsBridgeTypes'

export type CatsEffort = 'low' | 'medium' | 'high' | 'max'

export type CatsPermissionMode = 'read_only' | 'controlled' | 'workspace_write'

export type CatsCatState = 'active' | 'paused' | 'retired'

export interface CatRecord {
  cat_id: string
  display_name: string
  state: CatsCatState
  soul_sha256: string | null
  provider: string | null
  provider_account_id: string | null
  model: string | null
  effort: CatsEffort | null
  permission_mode: CatsPermissionMode
  config_version: number
  created_at: string
  updated_at: string
  version: number
}

export interface CatsProviderInfo {
  provider: string
  // 涓庡悗绔?routes_cats.py 瀵归綈锛氳处鎴峰彲缂虹渷锛宯ull 涓庡瓧闈㈤噺 'default' 涓ユ牸鍖哄垎
  provider_account_id: string | null
  available: boolean
}

export interface CatsModelInfo {
  model: string
  display_name: string
  provider: string
  provider_account_id: string | null
  supported_efforts: CatsEffort[]
  supports_streaming: boolean
  supports_tools: boolean
  context_window: number
  available: boolean
}

export interface CatsModelsResponse {
  providers: CatsProviderInfo[]
  models: CatsModelInfo[]
  efforts: CatsEffort[]
  permission_modes: CatsPermissionMode[]
  trace: { correlation_id: string }
}

export interface CatsCatListResponse {
  items: CatRecord[]
  count: number
}

export interface CatsCatEnvelope {
  cat: CatRecord
  trace: { correlation_id?: string }
}

export interface CreateCatInput {
  display_name: string
  cat_id?: string
  provider?: string | null
  provider_account_id?: string | null
  model?: string | null
  effort?: CatsEffort | null
  permission_mode?: CatsPermissionMode
}

export interface CatConfigPatch {
  display_name?: string
  provider?: string | null
  provider_account_id?: string | null
  model?: string | null
  effort?: CatsEffort | null
  permission_mode?: CatsPermissionMode
  expected_config_version: number
}

// 鈥斺€?Home Chat 棰嗗煙妯″瀷锛圔atch B.2-ui锛屼笌鍚庣 routes_cats.py 鍐荤粨濂戠害瀵归綈锛?鈥斺€?
export type ChatMessageRole = 'user' | 'assistant' | 'system'

export type ChatMessageStatus = 'committed' | 'streaming' | 'completed' | 'interrupted' | 'failed'

export interface ChatMessageRecord {
  message_id: string
  cat_id: string
  generation: number
  role: ChatMessageRole
  client_message_id: string | null
  run_id: string | null
  status: ChatMessageStatus
  content: string
  checkpoint_seq: number
  created_at: string
  updated_at: string
}

export type CatRunStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancel_requested'
  | 'cancelled'

export interface CatRunRecord {
  run_id: string
  cat_id: string
  generation: number
  status: CatRunStatus
  provider: string | null
  model: string | null
  effort: string | null
  error_message: string | null
  interrupted_reason: string | null
  created_at: string
  updated_at: string
}

export interface ChatHistoryResponse {
  generation: number
  messages: ChatMessageRecord[]
  active_run: CatRunRecord | null
}

export interface SendChatInput {
  content: string
  /** Optional single-run workspace override (isolated Git worktree). */
  workspace_path_override?: string
  /** 骞傜瓑閿細鍚屼竴鏉℃秷鎭殑閲嶈瘯蹇呴』澶嶇敤鍚屼竴涓€硷紝闃叉鏈嶅姟绔噸澶嶈惤搴撱€?*/
  client_message_id: string
}

export interface SendChatResponse {
  user_message: ChatMessageRecord
  assistant_message: ChatMessageRecord
  run: CatRunRecord
}

export interface ForgetResponse {
  cat_id: string
  previous_generation: number
  generation: number
}

// Batch D2: Chat generation history (read-only recap of past generations).
// Contract with sidecar GET /api/cats/{cat_id}/chat/generations (C4):
//   { cat_id, generations: [ { generation, current, message_count,
//     first_user_preview, last_assistant_preview, state, created_at, updated_at } ] }
// ordered by generation descending; empty when the cat has no chat work yet.
export interface ChatGenerationSummary {
  generation: number
  current: boolean
  message_count: number
  first_user_preview: string | null
  last_assistant_preview: string | null
  state: string | null
  created_at: string | null
  updated_at: string | null
}

export interface ChatGenerationsResponse {
  cat_id: string
  generations: ChatGenerationSummary[]
}

// 鈥斺€?Slice C 棰嗗煙妯″瀷锛圔atch C.2-ui锛夛細Workspace Binding / Needs You / 鍙 Diff 鈥斺€?
export interface WorkspaceBindingRecord {
  binding_id: string
  cat_id: string
  repo_path: string
  base_ref: string | null
  created_at?: string
  updated_at?: string
}

export interface CreateWorkspaceBindingInput {
  repo_path: string
  base_ref?: string
}

export interface WorkspaceBindingListResponse {
  bindings: WorkspaceBindingRecord[]
}

export interface WorkspaceBindingEnvelope {
  binding: WorkspaceBindingRecord
}

export interface DeleteWorkspaceBindingResponse {
  deleted: boolean
  binding_id: string
}

export type DiffFileStatus = 'modified' | 'added' | 'deleted' | 'untracked'

export interface DiffFileEntry {
  path: string
  status: DiffFileStatus
  /** 琛岀骇 Unified Diff 绾枃鏈紱浠呭厑璁镐互鏂囨湰鑺傜偣娓叉煋锛屼弗绂?innerHTML銆?*/
  diff: string
}

export interface WorktreeDiffResponse {
  worktree_id: string
  files: DiffFileEntry[]
}

export type CatItemState = 'planned' | 'working' | 'waiting' | 'needs_you' | 'done' | 'canceled'

export interface CatItemRecord {
  item_uid: string
  cat_id: string
  title: string
  state: CatItemState
  status?: CatItemState
  version: number
  last_event_id?: string | number | null
  pending_question_uid?: string | null
  source?: string | null
  external_id?: string | null
  created_at?: string
  updated_at?: string
  terminal_at?: string | null
  closed_at?: string | null
  number?: number | null
  assignee_kind?: string
  description?: string
  done_means?: string | null
  chat_id?: string | null
  made_by?: ItemActor | null
  close_note?: string | null
  snoozed_until?: string | null
  snoozed?: boolean
  stale?: boolean
  last_activity_at?: string | null
  others_last_event_id?: string | number | null
  owner_opened_at?: string | null
  links?: ItemLink[]
  links_fingerprint?: string
  mail_summary?: { owed: number; sent: number; last_owed_event?: string | null }
  read_only?: boolean
  read_only_reason?: string | null
  // Legacy explicit-handoff projections (present on legacy payloads or when
  // canonical records are enriched for the ledger view).
  owner_kind?: 'cat' | 'group'
  owner_id?: string
  owner_name?: string
  source_cat_id?: string | null
  source_group_id?: string | null
  source_message_id?: string | null
  worktree_repo_root?: string | null
  worktree_path?: string | null
  worktree_branch?: string | null
  run_id?: string | null
  run_status?: string | null
  output_summary?: string | null
  failure_reason?: string | null
  effective_status?: ExplicitHandoffEffectiveStatus | 'waiting' | 'needs_you'
}

export interface CatsItemListResponse {
  items: CatItemRecord[]
  count: number
  cat_id?: string
  next_cursor?: string | null
  counts?: ItemListCounts & { snoozed?: number }
  read_only?: boolean
  read_only_reason?: string | null
}

export type ItemDecision = 'approve' | 'reject'

export interface DecideItemInput {
  decision: ItemDecision
  reason?: string
  checked_links?: CheckedLink[]
  /** 鍙€?CAS锛氱増鏈繃鏈熸椂鏈嶅姟绔繑鍥?409锛岄伩鍏嶅熀浜庨檲鏃у鎵瑰崱鐗囪鏀捐銆?*/
  expected_version?: number
}

export interface DecideItemResponse {
  item: CatItemRecord
  decision: ItemDecision
  approval_event_id: string | null
  action?: string | null
  version?: number
  event?: ItemEvent | null
  events?: ItemEvent[]
  links?: ItemLink[]
  links_fingerprint?: string
  read_only?: boolean
  read_only_reason?: string | null
}
/**

 * Batch N3: Explicit Handoff / Work Ledger types.

 */

export type ExplicitHandoffEffectiveStatus =

  | 'planned'

  | 'working'

  | 'completed'

  | 'failed'

  | 'blocked'

  | 'done'

  | 'canceled'

export interface ExplicitHandoffItem {

  item_uid: string

  cat_id: string

  title: string

  description: string

  state: CatItemState

  version: number

  owner_kind: 'cat' | 'group'

  owner_id: string

  owner_name: string

  source_cat_id: string | null

  source_group_id: string | null

  source_message_id: string | null

  worktree_repo_root: string | null

  worktree_path: string | null

  worktree_branch: string | null

  run_id: string | null

  run_status: string | null

  output_summary: string | null

  failure_reason: string | null

  effective_status: ExplicitHandoffEffectiveStatus

  created_at: string

  updated_at: string

  terminal_at: string | null

}

export interface ExplicitHandoffListResponse {

  items: ExplicitHandoffItem[]

  count: number

}

export interface CreateHandoffItemInput {

  cat_id: string

  title: string

  description: string

  owner_kind?: 'cat' | 'group'

  owner_id?: string

  owner_name?: string

  source_cat_id?: string

  source_group_id?: string

  source_message_id?: string

  worktree_repo_root?: string

  worktree_path?: string

  worktree_branch?: string

  run_id?: string

}

export interface HandoffItemMutationInput {

  expected_version: number

  reason?: string

}

// 鈥斺€?Slice D 棰嗗煙妯″瀷锛圔atch D.2-ui锛夛細鍥涚礆宸ュ叿/Skill 鎺堟潈 + 鍙 MCP 璇曡窇 鈥斺€?
export interface ToolsCatalogMcpTool {
  name: string
  description: string
  read_only: boolean
}

export interface ToolsCatalogMcpServer {
  name: string
  enabled: boolean
  tools: ToolsCatalogMcpTool[]
}

export interface ToolsCatalogSkill {
  name: string
  description: string
  source: string
}

export interface ToolsCatalogResponse {
  catalog_version: number | string
  mcp_servers: ToolsCatalogMcpServer[]
  skills: ToolsCatalogSkill[]
  trace?: { correlation_id?: string }
}

export type EffectiveToolEntry = string | Record<string, unknown>

export interface EffectiveToolPolicy {
  mcp_tools: EffectiveToolEntry[]
  skills: EffectiveToolEntry[]
}

export interface CatToolPolicy {
  cat_id: string
  allowed_mcp_servers: string[]
  allowed_mcp_tools: string[]
  allowed_skills: string[]
  policy_version: number
  updated_at: string
}

export interface CatToolPolicyEnvelope {
  policy: CatToolPolicy
  effective: EffectiveToolPolicy
  trace?: { correlation_id?: string }
}

export interface CatToolPolicyUpdatePayload {
  allowed_mcp_servers: string[]
  allowed_mcp_tools: string[]
  allowed_skills: string[]
  expected_policy_version?: number
}

export interface InvokeReadOnlyMcpInput {
  server: string
  tool: string
  arguments?: Record<string, unknown>
  idempotency_key?: string
}

export interface InvokeReadOnlyMcpResponse {
  tool_call_id: string
  status: string
  result: unknown
  redacted: boolean
  trace?: { correlation_id?: string }
}

// 鈥斺€?Slice E 棰嗗煙妯″瀷锛圔atch E.2-ui锛夛細璐︽埛绾?Usage / Look Around / PRWatch 鈥斺€?
export interface ProviderAccountUsage {
  provider_account_id: string
  provider?: string | null
  requests_used: number
  tokens_used: number
  in_cooldown: boolean
  cooldown_until?: string | null
}

export interface ProviderUsageResponse {
  accounts: ProviderAccountUsage[]
  trace?: { correlation_id?: string }
}

export interface CatScheduledJob {
  job_id: string
  cat_id?: string
  kind?: string
  status?: string
  interval_s?: number | null
  next_run_at?: string | null
  last_run_at?: string | null
  last_status?: string | null
  last_error?: string | null
}

export interface PrWatchRecord {
  watch_id?: string
  cat_id?: string
  repo: string
  pr_number: number
  interval_s?: number | null
  status?: string
  paused?: boolean
  paused_reason?: string | null
  next_check_at?: string | null
  last_checked_at?: string | null
  updated_at?: string | null
}

export interface CatAutomationsResponse {
  cat_id: string
  scheduled_jobs: CatScheduledJob[]
  pr_watches: PrWatchRecord[]
  trace?: { correlation_id?: string }
}

// Batch O2-Wire: Feishu / QQ Mail connectors + automations (sidecar schema in items.external_id).
export type CatConnectorType = 'feishu' | 'qq_mail'

export interface CatConnectorRecord {
  connector_id: string
  cat_id: string
  connector_type: CatConnectorType
  label: string
  enabled: boolean
  config: Record<string, unknown>
  created_at?: string | null
  updated_at?: string | null
}

export interface CatConnectorsListResponse {
  connectors: CatConnectorRecord[]
  count: number
}

export interface UpsertCatConnectorInput {
  connector_id?: string
  connector_type: CatConnectorType
  label?: string
  enabled?: boolean
  config: Record<string, unknown>
}

export interface CatConnectorEnvelope {
  connector: CatConnectorRecord
}

export interface CatConnectorTestResponse {
  ok: boolean
  detail: string
  connector_id?: string
  probe_status?: string
  app_enabled?: boolean
  group_msg_status?: string
}

// Batch O3-K: Feishu/Lark QR registration (official device-code flow) + who-can-ask whitelist.
export type FeishuRegion = 'feishu' | 'lark'

export interface FeishuQrStartResponse {
  session_id: string
  verification_uri_complete: string
  interval_sec: number
  expires_at: string
  expires_in_sec: number
  region: FeishuRegion
}

export interface FeishuQrPollResponse {
  status: 'pending' | 'denied' | 'expired' | 'domain_switched' | 'completed' | 'error'
  interval_sec?: number
  next_interval_sec?: number
  region?: FeishuRegion
  suggested_region?: FeishuRegion
  message?: string
  error?: string
  error_description?: string
  connector?: CatConnectorRecord
  owner_open_id?: string
  owner_name?: string
  tenant_name?: string
  probe_status?: string
  app_enabled?: boolean
  group_msg_status?: string
}

export interface CatConnectorMember {
  kind: 'person' | 'group'
  id: string
  name?: string
}

export interface PatchCatConnectorInput {
  label?: string
  enabled?: boolean
  owner_open_id?: string
  owner_name?: string
  allow_members?: CatConnectorMember[]
  add_members?: CatConnectorMember[]
  remove_members?: Array<CatConnectorMember | string>
}

export interface CatConnectorMembersResponse {
  connector_id: string
  owner_open_id: string
  owner_name: string
  allow_members: CatConnectorMember[]
}

export type CatAutomationScheduleType = 'daily' | 'cron' | 'interval' | 'event'

export interface CatMemorySummaryRecord {
  learned: number
  replaced: number
  filed: number
  moved: number
  merged: number
  row_id?: string | null
  at?: string | null
}

export interface CatMemoryHistoryRecord {
  id?: string
  row_id: string
  path?: string | null
  version?: number | null
  at?: string | null
  actor?: string | null
  op?: string | null
  kind?: string | null
  action?: string | null
  summary?: string | null
  source_ref?: string | null
  can_undo?: boolean
  undoable?: boolean
  restores_version?: number | null
}

export interface CatMemoryHistoryResponse {
  cat_id?: string
  items: CatMemoryHistoryRecord[]
  history?: CatMemoryHistoryRecord[]
  count?: number
  total?: number
}

export interface UndoCatMemoryResponse {
  ok: boolean
  row_id: string
  path?: string | null
  version?: number | null
  restored_version?: number | null
  new_version?: number | null
  action?: string | null
  at?: string | null
  automation?: CatAutomationRecord | null
}

export interface CatAutomationRecord {
  automation_id: string
  cat_id: string
  key: string
  name: string
  schedule_type: CatAutomationScheduleType
  schedule_expr: string
  prompt: string
  enabled: boolean
  builtin: boolean
  /** G-06: false when schedule_type=event is not wired to an event source yet. */
  trigger_supported?: boolean
  last_run_at?: string | null
  last_status?: string | null
  last_summary?: string | null
  last_summary_record?: CatMemorySummaryRecord | null
  created_at?: string | null
  updated_at?: string | null
}

export interface CatAutomationsListResponse {
  automations: CatAutomationRecord[]
  count: number
}

export interface CreateCatAutomationInput {
  name: string
  prompt: string
  schedule_type?: CatAutomationScheduleType
  schedule_expr?: string
  key?: string
  enabled?: boolean
}

export interface UpdateCatAutomationPatch {
  enabled?: boolean
  schedule_type?: CatAutomationScheduleType
  schedule_expr?: string
  name?: string
  prompt?: string
}

export interface CatAutomationEnvelope {
  automation: CatAutomationRecord
}

export interface DeleteCatAutomationResponse {
  deleted: boolean
  automation_id: string
}

export interface RunCatAutomationResponse {
  ok: boolean
  automation?: CatAutomationRecord | null
  mode?: string | null
  detail?: string | null
  summary_record?: CatMemorySummaryRecord | null
}

async function fetchCatAutomationsPayload(
  catId: string
): Promise<CatAutomationsListResponse | CatAutomationsResponse> {
  return request<CatAutomationsListResponse | CatAutomationsResponse>({
    path: `/api/cats/${encodeURIComponent(catId)}/automations`,
  })
}

export interface TriggerLookAroundInput {
  binding_id?: string
}

export interface LookAroundResponse {
  cat_id?: string
  binding_id?: string | null
  branch: string
  dirty_files: unknown[]
  recent_commits: unknown[]
  diff_stat: string
  redacted?: boolean
  trace?: { correlation_id?: string }
}

export type PrWatchAction = 'upsert' | 'pause' | 'resume'

export interface ManagePrWatchInput {
  repo: string
  pr_number: number
  interval_s?: number
  action?: PrWatchAction
}

export interface ManagePrWatchResponse {
  watch?: PrWatchRecord
  pr_watch?: PrWatchRecord
  action?: PrWatchAction
  trace?: { correlation_id?: string }
}

// 鈥斺€?Slice F 棰嗗煙妯″瀷锛圔atch F.2-ui锛夛細Groups / Mentions / 鍙楁帶鍗曞眰 Orchestration Dispatch 鈥斺€?
export type CatGroupState = 'active' | 'archived'

export interface CatGroup {
  group_id: string
  title: string
  max_hops: number
  allow_broadcast: boolean
  state: CatGroupState
  created_at: string
  updated_at: string
}

export interface CatGroupMember {
  group_id: string
  cat_id: string
  role: string
  state: string
  joined_at: string
  updated_at: string
}

export function isHumanGroupMessage(
  message: Pick<GroupMessage, 'message_id' | 'sender_role' | 'client_message_id'>,
  userMessageIds?: ReadonlySet<string> | readonly string[]
): boolean {
  if (message.sender_role === 'user') return true
  if (typeof message.client_message_id === 'string' && message.client_message_id.startsWith('group-user-')) {
    return true
  }
  if (!userMessageIds) return false
  if (Array.isArray(userMessageIds)) return userMessageIds.includes(message.message_id)
  return (userMessageIds as ReadonlySet<string>).has(message.message_id)
}

export interface GroupMessage {
  message_id: string
  group_id: string
  sender_cat_id: string
  /** Optional host/runtime semantic metadata (Batch G1). */
  sender_role?: string
  client_message_id?: string | null
  duration_ms?: number
  body: string
  mentions: string[]
  delivered_to: string[]
  hop_count: number
  lineage_id: string
  parent_message_id: string | null
  created_at: string
}

export interface GroupListResponse {
  groups: CatGroup[]
}

export interface CreateGroupInput {
  group_id: string
  title?: string
  max_hops?: number
  allow_broadcast?: boolean
  owner_cat_id?: string
}

export interface GroupEnvelope {
  group: CatGroup
}

export interface GroupDetailResponse {
  group: CatGroup
  members: CatGroupMember[]
  messages: GroupMessage[]
}

export interface AddGroupMemberInput {
  cat_id: string
  role?: 'member' | 'owner'
}

export interface GroupMemberEnvelope {
  member: CatGroupMember
}

export interface RemoveGroupMemberResponse {
  removed: boolean
  group_id: string
  cat_id: string
}

export interface PostGroupMessageInput {
  sender_cat_id: string
  body: string
  parent_message_id?: string | null
}

export interface GroupMessageBlocked {
  target_cat_id: string
  reason: string
}

export interface PostGroupMessageResponse {
  message: GroupMessage
  deliveries: unknown[]
  blocked: GroupMessageBlocked[]
}

export interface CatDispatchChildRun {
  run_id: string
  target_cat_id: string
  status: string
  error_message?: string | null
}

export interface CatDispatchSummary {
  dispatch_id: string
  parent_cat_id: string
  parent_run_id: string
  depth: number
  status: string
  task: string
  budget_tokens?: number | null
  used_tokens?: number
  child_runs: CatDispatchChildRun[]
  created_at: string
}

export interface CatDispatchListResponse {
  dispatches: CatDispatchSummary[]
}

export interface DispatchToCatsInput {
  target_cat_ids: string[]
  task: string
  max_tokens_budget?: number
  max_cost_usd?: number
}

export interface DispatchChildRunReceipt {
  run_id: string
  target_cat_id: string
  status: string
}

export interface DispatchToCatsResponse {
  dispatch_id: string
  parent_cat_id: string
  parent_run_id: string
  depth: number
  child_runs: DispatchChildRunReceipt[]
}

// 鈥斺€?Slice G 棰嗗煙妯″瀷锛圔atch G.2-ui锛夛細娲诲姩/瀹¤鍘嗗彶銆侀檮浠堕瑙堛€佽劚鏁?Memory & SOUL.md CAS 鍐欏叆 鈥斺€?
export interface CatAttachment {
  attachment_id: string
  filename: string
  mime_type: string
  size_bytes: number
  preview_url?: string | null
}

export interface CatAuditEvent {
  event_id: string
  event_type: string
  actor?: string
  summary: string
  created_at: string
  metadata?: Record<string, unknown>
}

export interface CatActivityRun {
  run_id: string
  status: string
  mode?: string
  prompt_preview?: string | null
  error_message?: string | null
  created_at: string
  finished_at?: string | null
  attachments?: CatAttachment[]
}

export interface CatActivityResponse {
  cat_id: string
  audit_events: CatAuditEvent[]
  runs: CatActivityRun[]
}

export interface CatsMemoryFile {
  text: string
  version: number
}

export interface CatsMemoryResponse {
  soul: string
  memory: string
  files: Record<string, CatsMemoryFile>
  facts: unknown[]
}

export interface CatFileEntry {
  name: string
  path: string
  kind: 'dir' | 'file'
  size: number
  mtime: number
}

export interface CatFileListResponse {
  cat_id: string
  path: string
  root: string
  entries: CatFileEntry[]
}

export interface CatFileReadResponse {
  cat_id: string
  path: string
  name: string
  content: string
  size: number
  truncated: boolean
  mtime: number
}

export interface WriteSoulInput {
  /** 鍙厑璁镐紶 text锛堜笌鍚庣浜掓枼瀛楁 content 浜岄€変竴锛屽墠绔亽涓嶅彂閫?content锛夈€?*/
  text: string
  expected_version?: number
  reason?: string
}

export interface WriteSoulResponse {
  soul: { version: number; [k: string]: unknown }
  version: number
}

export interface CatsChatDeltaEvent {
  cat_id: string
  run_id: string
  message_id: string
  delta: string
}

export interface CatsChatMessageEvent {
  cat_id: string
  run_id: string
  message: ChatMessageRecord
}

export interface CatsRunUpdatedEvent {
  cat_id: string
  run: CatRunRecord
}

export interface CatsTraceUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
}

export interface CatsToolStepTrace {
  id: string
  name: string
  arguments: Record<string, unknown>
  status: 'running' | 'completed' | 'error'
  result?: { content: string; isError?: boolean }
  /** Optional duration from backend (ms) or measured locally during live SSE. */
  duration_ms?: number
  /** Local-only start timestamp (ms) used to derive duration_ms on completion. */
  started_at_ms?: number
}

export interface CatsRunTrace {
  run_id: string
  thinking: string
  thinking_duration_ms: number
  usage?: CatsTraceUsage
  tool_steps?: CatsToolStepTrace[]
}

export interface CatsHostTraceEvent {
  cat_id: string
  run_id: string
  thinking_delta?: string
  thinking_done?: boolean
  thinking_duration_ms?: number
  usage?: CatsTraceUsage
  tool_step?: CatsToolStepTrace
}

export interface CatsEventHandlers {
  onOpen?: () => void
  onDelta?: (event: CatsChatDeltaEvent) => void
  onMessage?: (event: CatsChatMessageEvent) => void
  onRunUpdated?: (event: CatsRunUpdatedEvent) => void
  onHostTrace?: (event: CatsHostTraceEvent) => void
  onResyncRequired?: () => void
  onError?: (error: unknown) => void
}

export class CatsApiError extends Error {
  status: number
  code: string
  details?: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'CatsApiError'
    this.status = status
    this.code = code
    if (details !== undefined) this.details = details
  }
}

// —— 冻结 IPC 桥契约：类型统一来自 src/shared/catsBridgeTypes.ts（preload/renderer 单一事实源） —— //
interface CatsRequestSpec {
  path: string
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  headers?: Record<string, string>
  responseType?: 'json' | 'blob'
}

function getCatsBridge(): CatsBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return window.electronAPI?.cats
}

function requireCatsWorktreeBridge(): CatsWorktreeBridgeApi {
  if (typeof window === 'undefined') {
    throw new CatsApiError(503, 'cats_worktree_bridge_unavailable', 'Cats Worktree IPC bridge is not available')
  }
  const bridge = window.electronAPI?.catsWorktree
  if (!bridge) {
    throw new CatsApiError(
      503,
      'cats_worktree_bridge_unavailable',
      'Cats Worktree IPC bridge is not available (window.electronAPI.catsWorktree is not loaded)'
    )
  }
  return bridge
}

function requireCatsBridge(): CatsBridge {
  const bridge = getCatsBridge()
  if (!bridge) {
    throw new CatsApiError(
      503,
      'cats_bridge_unavailable',
      'Cats IPC bridge is not available (window.electronAPI.cats is not loaded)'
    )
  }
  return bridge
}

// ---- P2-D: typed Orca Items IPC bridge (`window.catsItems`) --------------- //
// Items calls go exclusively through the preload-exposed typed bridge. The
// renderer never builds `/api/cats/items*` paths or injects identity headers
// for Items; identity headers are injected by the main-process service only.

function getCatsItemsBridge(): CatsItemsBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const direct = (window as Window & { catsItems?: CatsItemsBridge }).catsItems
  if (direct && typeof direct.list === 'function') return direct
  const viaElectron = (window as unknown as { electronAPI?: { catsItems?: CatsItemsBridge } })
    .electronAPI?.catsItems
  if (viaElectron && typeof viaElectron.list === 'function') return viaElectron
  return undefined
}

/** True when the typed Orca Items preload bridge is exposed. */
export function isCatsItemsBridgeAvailable(): boolean {
  return Boolean(getCatsItemsBridge())
}

function requireCatsItemsBridge(): CatsItemsBridge {
  const bridge = getCatsItemsBridge()
  if (!bridge) {
    throw new CatsApiError(
      503,
      'cats_items_bridge_unavailable',
      'Cats Items IPC bridge is not available (window.catsItems is not loaded)'
    )
  }
  return bridge
}

async function invokeCatsItems<T>(
  invoke: (bridge: CatsItemsBridge) => Promise<ItemIpcEnvelope<T>>
): Promise<T> {
  const bridge = requireCatsItemsBridge()
  let envelope: ItemIpcEnvelope<T>
  try {
    envelope = await invoke(bridge)
  } catch (err) {
    throw new CatsApiError(
      503,
      'items_unavailable',
      err instanceof Error ? err.message : 'Cats Items IPC call failed'
    )
  }
  if (!envelope || typeof envelope !== 'object') {
    throw new CatsApiError(503, 'items_unavailable', 'Cats Items IPC returned an invalid response')
  }
  if (envelope.ok === true) {
    return envelope.data
  }
  const failure = (envelope as { error?: { code?: unknown; message?: unknown; status?: unknown; details?: unknown } })
    .error
  const code = typeof failure?.code === 'string' && failure.code.length > 0 ? failure.code : 'items_unavailable'
  const status =
    typeof failure?.status === 'number' && Number.isFinite(failure.status) ? failure.status : 500
  const message =
    typeof failure?.message === 'string' && failure.message.length > 0
      ? failure.message
      : `Items request failed (HTTP ${status})`
  throw new CatsApiError(status, code, message, failure?.details)
}

function omitUndefined<T extends Record<string, unknown>>(input: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value
  }
  return out as Partial<T>
}

function sidecarStatusError(status: CatsBridgeStatus): CatsApiError {
  const state = status?.state ?? 'error'
  const detail =
    status?.error && typeof status.error === 'string' && status.error.length > 0
      ? status.error
      : state === 'starting'
        ? 'Cats sidecar is still starting'
        : state === 'stopped'
          ? 'Cats sidecar is stopped'
          : 'Cats sidecar failed to start'
  const code = state === 'starting' ? 'cats_sidecar_starting' : state === 'stopped' ? 'cats_sidecar_stopped' : 'cats_sidecar_error'
  return new CatsApiError(503, code, detail)
}

// 棣栨浣跨敤鍓嶇‘淇濅晶杞﹀凡鎷夎捣锛況eady 鍚庣紦瀛橈紝閬垮厤姣忔璇锋眰閮借法 IPC 鎻℃墜銆
let sidecarReady = false

function resetSidecarReadyCache(): void {
  sidecarReady = false
}

/** 鍗曟祴涓撶敤锛氶噸缃?IPC 渚ц溅灏辩华缂撳瓨锛堜笉褰卞搷涓昏繘绋嬪嚟璇侊紝鍑瘉鏈氨涓嶅湪娓叉煋杩涚▼锛夈€?*/
export function clearCatsSessionForTests(): void {
  sidecarReady = false
}

function isRetryableBridgeFailure(err: unknown): boolean {
  return (
    err instanceof CatsApiError &&
    (err.code === 'cats_sidecar_down' ||
      err.code === 'cats_sidecar_stopped' ||
      err.code === 'cats_sidecar_error' ||
      err.code === 'cats_sidecar_unavailable' ||
      err.code === 'cats_bridge_unavailable' ||
      err.status === 502 ||
      err.status === 503)
  )
}

async function ensureSidecarReady(force = false): Promise<CatsBridgeStatus> {
  const bridge = requireCatsBridge()
  if (!force && sidecarReady) {
    return { state: 'ready' }
  }
  let status: CatsBridgeStatus
  try {
    status = await bridge.ensureStarted()
  } catch (err) {
    resetSidecarReadyCache()
    throw new CatsApiError(
      503,
      'cats_sidecar_unavailable',
      err instanceof Error ? err.message : 'Cats sidecar failed to start'
    )
  }
  if (!status || status.state !== 'ready') {
    resetSidecarReadyCache()
    throw sidecarStatusError(status ?? { state: 'error' })
  }
  sidecarReady = true
  return status
}

/**
 * 璇诲彇褰撳墠 Cats 渚ц溅鐘舵€侊紙涓嶅己鎷夎捣锛夛紱IPC 妗ョ己澶辨椂褰掍竴涓?error 鐘舵€佷緵 UI 灞曠ず閲嶈瘯鍏ュ彛銆? */
export async function getCatsSidecarStatus(): Promise<CatsBridgeStatus> {
  const bridge = getCatsBridge()
  if (!bridge) {
    return {
      state: 'error',
      error: 'Cats IPC bridge is not available (window.electronAPI.cats is not loaded)',
    }
  }
  try {
    const status = await bridge.getStatus()
    if (!status || typeof status.state !== 'string') {
      return { state: 'error', error: 'Cats bridge returned an invalid status payload' }
    }
    if (status.state === 'ready') sidecarReady = true
    else resetSidecarReadyCache()
    return status
  } catch (err) {
    resetSidecarReadyCache()
    return {
      state: 'error',
      error: err instanceof Error ? err.message : 'Failed to read Cats sidecar status',
    }
  }
}

function toApiError(res: CatsBridgeResponse): CatsApiError {
  const status = typeof res.status === 'number' ? res.status : 0
  const code =
    res.error && typeof res.error.code === 'string' && res.error.code.length > 0
      ? res.error.code
      : status === 0
        ? 'network_error'
        : 'http_error'
  const message =
    res.error && typeof res.error.message === 'string' && res.error.message.length > 0
      ? res.error.message
      : `HTTP ${status}`
  return new CatsApiError(status, code, message)
}

async function request<T>(spec: CatsRequestSpec): Promise<T> {
  const bridge = requireCatsBridge()
  await ensureSidecarReady(false)
  const req: CatsBridgeRequest = {
    method: spec.method ?? 'GET',
    path: spec.path,
  }
  if (spec.body !== undefined) req.body = spec.body
  if (spec.headers && Object.keys(spec.headers).length > 0) req.headers = spec.headers
  if (spec.responseType) req.responseType = spec.responseType

  let res: CatsBridgeResponse
  try {
    res = await bridge.request(req)
  } catch (err) {
    resetSidecarReadyCache()
    throw new CatsApiError(
      503,
      'cats_sidecar_unavailable',
      err instanceof Error ? err.message : 'Cats IPC request failed'
    )
  }

  if (!res || res.ok !== true) {
    const apiError = toApiError(res ?? { ok: false, status: 0 })
    if (isRetryableBridgeFailure(apiError)) resetSidecarReadyCache()
    throw apiError
  }
  if (res.data === undefined || res.data === null) return undefined as T
  return res.data as T
}

export const catsApi = {
  isAvailable: (): boolean => Boolean(getCatsBridge()),

  getModels: () => request<CatsModelsResponse>({ path: '/api/cats/models' }),

  listCats: () => request<CatsCatListResponse>({ path: '/api/cats' }),

  getCat: (catId: string) =>
    request<CatsCatEnvelope>({ path: `/api/cats/${encodeURIComponent(catId)}` }),

  createCat: (input: CreateCatInput) =>
    request<CatsCatEnvelope>({ path: '/api/cats', method: 'POST', body: input }),

  updateCatConfig: (catId: string, patch: CatConfigPatch) =>
    request<CatsCatEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}`,
      method: 'PATCH',
      // CAS: If-Match carries expected config_version; 409 on conflict.
headers: { 'If-Match': String(patch.expected_config_version) },
      body: patch,
    }),

  pauseCat: (catId: string) =>
    request<CatsCatEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/pause`,
      method: 'POST',
      body: {},
    }),

  resumeCat: (catId: string) =>
    request<CatsCatEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/resume`,
      method: 'POST',
      body: {},
    }),

  deleteCat: (catId: string) =>
    request<{ deleted: boolean; cat_id: string; state?: string }>({
      path: `/api/cats/${encodeURIComponent(catId)}`,
      method: 'DELETE',
    }),

  // Batch D2: optional generation selector. Only a positive integer appends
  // `?generation=N`; omitted / invalid values keep the legacy request (current
  // generation). Backend errors (404 chat_generation_not_found, 422
  // invalid_generation, 503 chat_generations_unavailable) propagate unchanged
  // as CatsApiError with status/code preserved by request()/toApiError().
  getChatMessages: (catId: string, generation?: number | null) => {
    const base = `/api/cats/${encodeURIComponent(catId)}/chat/messages`
    const gen =
      typeof generation === 'number' && Number.isInteger(generation) && generation > 0
        ? generation
        : null
    return request<ChatHistoryResponse>({
      path: gen === null ? base : `${base}?generation=${gen}`,
    })
  },

  // Batch D2: list persisted chat generations for read-only recap (C4 route).
  getChatGenerations: (catId: string) =>
    request<ChatGenerationsResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/chat/generations`,
    }),

  getHostTraces: (catId: string) =>
    request<{ traces: Record<string, CatsRunTrace> }>({
      path: `/api/cats/${encodeURIComponent(catId)}/host-traces`,
    }),

  sendChatMessage: (catId: string, input: SendChatInput) =>
    request<SendChatResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/chat`,
      method: 'POST',
      body: input,
    }),

  cancelRun: (catId: string, runId: string, reason?: string) =>
    request<{ run: CatRunRecord }>({
      path: `/api/cats/${encodeURIComponent(catId)}/runs/${encodeURIComponent(runId)}/cancel`,
      method: 'POST',
      body: reason ? { reason } : {},
    }),

  forgetCat: (catId: string) =>
    request<ForgetResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/forget`,
      method: 'POST',
      body: {},
    }),

  listWorkspaceBindings: (catId: string) =>
    request<WorkspaceBindingListResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/workspaces`,
    }),

  createWorkspaceBinding: (catId: string, input: CreateWorkspaceBindingInput) =>
    request<WorkspaceBindingEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/workspaces`,
      method: 'POST',
      body: input,
    }),

  deleteWorkspaceBinding: (catId: string, bindingId: string) =>
    request<DeleteWorkspaceBindingResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/workspaces/${encodeURIComponent(bindingId)}`,
      method: 'DELETE',
    }),

  getWorktreeDiff: (catId: string, worktreeId: string) =>
    request<WorktreeDiffResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/worktrees/${encodeURIComponent(worktreeId)}/diff`,
    }),

  discardWorktree: (catId: string, worktreeId: string) =>
    request<{ discarded: boolean; worktree_id?: string }>({
      path: `/api/cats/${encodeURIComponent(catId)}/worktrees/${encodeURIComponent(worktreeId)}/discard`,
      method: 'POST',
      body: {},
    }),

  // ---- Orca Items: typed preload IPC (`window.catsItems`) ----------------- //
  // P2-D: every Items read/write goes through the typed bridge below; no
  // `/api/cats/items*` path building or header assembly happens in renderer.

  listItems: async (
    catId?: string,
    state?: CatItemState,
    options?: Partial<ItemListQuery>
  ): Promise<CatsItemListResponse> => {
    const query: ItemListQuery = { limit: 50 }
    const merged = { ...options }
    if (catId && merged.cat_id === undefined) merged.cat_id = catId
    if (state && merged.state === undefined && merged.status === undefined) merged.state = state
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined) (query as Record<string, unknown>)[key] = value
    }
    return invokeCatsItems<ItemListResponse>(bridge => bridge.list(query)) as Promise<CatsItemListResponse>
  },

  showItem: (itemUid: string, page?: ItemShowPage): Promise<ItemShowResponse> =>
    invokeCatsItems(bridge => bridge.show(itemUid, page)),

  decideItem: async (itemUid: string, input: DecideItemInput): Promise<DecideItemResponse> => {
    const payload: CatsItemsDecideInput = {
      decision: input.decision,
      expected_version: input.expected_version as number,
      ...omitUndefined({
        reason: input.reason,
        checked_links: input.checked_links,
      }),
    }
    const res = await invokeCatsItems<ItemMutationResponse>(bridge =>
      bridge.decide(itemUid, payload)
    )
    return {
      ...res,
      item: res.item as unknown as CatItemRecord,
      decision: (res.decision ?? input.decision) as ItemDecision,
      approval_event_id: res.approval_event_id ?? null,
      version: res.version ?? res.item?.version,
    }
  },

  addItem: (input: AddItemInput, idempotencyKey?: string): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.add(input, idempotencyKey)),

  setItem: (itemUid: string, input: SetItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.set(itemUid, input)),

  commentItem: (itemUid: string, input: CommentItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.comment(itemUid, input)),

  doneItem: (itemUid: string, input: DoneItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.done(itemUid, input)),

  cancelItem: (itemUid: string, input: CancelItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.cancel(itemUid, input)),

  linkItem: (itemUid: string, input: LinkItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.link(itemUid, input)),

  unlinkItem: (itemUid: string, input: UnlinkItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.unlink(itemUid, input)),

  reassignItem: (itemUid: string, input: ReassignItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.reassign(itemUid, input)),

  snoozeItem: (itemUid: string, input: SnoozeItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.snooze(itemUid, input)),

  unsnoozeItem: (itemUid: string, input: UnsnoozeItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.unsnooze(itemUid, input)),

  reopenItem: (itemUid: string, input: ReopenItemInput): Promise<ItemMutationResponse> =>
    invokeCatsItems(bridge => bridge.reopen(itemUid, input)),

  markOpened: (itemUid: string, input?: OpenedItemInput): Promise<ItemRecord> =>
    invokeCatsItems(bridge => bridge.opened(itemUid, input)),

  listItemEvents: (itemUid: string, page?: ItemEventsPage): Promise<ItemEventsResponse> =>
    invokeCatsItems(bridge => bridge.events(itemUid, page)),

  listOwedMail: (query?: OwedMailQuery): Promise<OwedMailResponse> =>
    invokeCatsItems(bridge => bridge.listOwedMail(query)),

  markMailSent: (eventId: string) =>
    invokeCatsItems(bridge => bridge.markMailSent(eventId)),

  /**
   * @deprecated P2-D: legacy explicit-handoff shell kept for compatibility
   * only. New code must use the canonical typed Items methods (`listItems`,
   * `doneItem`, `cancelItem`, ...) backed by `window.catsItems`.
   */
  listHandoffItems: async (catId?: string) => {

    // SEC-2 CATS-012: the owner renderer must not pass ?cat_id= (those calls now
    // require a trusted X-Cats-Call-Cat-Id Cat identity). Fetch the owner-wide
    // ledger and filter for the requested Cat locally.

    const res = await request<ExplicitHandoffListResponse>({ path: '/api/cats/handoff/items' })

    if (!catId) return res

    const items = (res.items ?? []).filter(item => item.cat_id === catId)

    return { ...res, cat_id: catId, items, count: items.length }

  },

  /** @deprecated P2-D: legacy handoff shell; prefer `addItem` (typed IPC). */
  createHandoffItem: (input: CreateHandoffItemInput) =>

    request<{ item: ExplicitHandoffItem }>({

      path: '/api/cats/handoff/items',

      method: 'POST',

      body: input,

    }),

  /** @deprecated P2-D: legacy handoff shell; prefer `doneItem` (typed IPC). */
  completeHandoffItem: (itemUid: string, input: HandoffItemMutationInput) =>

    request<{ item: ExplicitHandoffItem }>({

      path: `/api/cats/handoff/items/${encodeURIComponent(itemUid)}/complete`,

      method: 'POST',

      body: input,

    }),

  /** @deprecated P2-D: legacy handoff shell; prefer `cancelItem` (typed IPC). */
  cancelHandoffItem: (itemUid: string, input: HandoffItemMutationInput) =>

    request<{ item: ExplicitHandoffItem }>({

      path: `/api/cats/handoff/items/${encodeURIComponent(itemUid)}/cancel`,

      method: 'POST',

      body: input,

    }),

  prepareWorktree: (input: PrepareCatsWorktreeInput): Promise<CatsWorktreePrepareResult> =>
    requireCatsWorktreeBridge().prepare(input),

  archiveWorktree: (input: ArchiveCatsWorktreeInput): Promise<CatsWorktreeArchiveResult> =>
    requireCatsWorktreeBridge().archive(input),

  getWorktreeStatus: (input: CatsWorktreeStatusInput): Promise<CatsWorktreeStatusResult> =>
    requireCatsWorktreeBridge().status(input),

  mergeWorktree: (input: MergeCatsWorktreeInput): Promise<CatsWorktreeMergeResult> =>
    requireCatsWorktreeBridge().mergeWorktree(input),

  getToolsCatalog: () =>
    request<ToolsCatalogResponse>({
      path: '/api/cats/tools/catalog',
    }),

  getCatToolPolicy: (catId: string) =>
    request<CatToolPolicyEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/tool-policy`,
    }),

  updateCatToolPolicy: (catId: string, payload: CatToolPolicyUpdatePayload, expectedPolicyVersion: number) =>
    request<CatToolPolicyEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/tool-policy`,
      method: 'PUT',
      // CAS: If-Match carries expected policy_version; 409 on conflict.
headers: { 'If-Match': `"${expectedPolicyVersion}"` },
      body: { ...payload, expected_policy_version: expectedPolicyVersion },
    }),

  invokeReadOnlyMcpTool: (catId: string, payload: InvokeReadOnlyMcpInput) =>
    request<InvokeReadOnlyMcpResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/tools/mcp-call`,
      method: 'POST',
      body: payload,
    }),

  getProviderUsage: () =>
    request<ProviderUsageResponse>({
      path: '/api/cats/usage',
    }),

  
  listCatConnectors: (catId: string) =>
    request<CatConnectorsListResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors`,
    }),

  upsertCatConnector: (catId: string, input: UpsertCatConnectorInput) =>
    request<CatConnectorEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors`,
      method: 'POST',
      body: input,
    }),

  deleteCatConnector: (catId: string, connectorId: string) =>
    request<{ deleted: boolean; connector_id: string }>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors/${encodeURIComponent(connectorId)}`,
      method: 'DELETE',
    }),

  testCatConnector: (catId: string, connectorId: string) =>
    request<CatConnectorTestResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors/${encodeURIComponent(connectorId)}/test`,
      method: 'POST',
      body: {},
    }),

  patchCatConnector: (catId: string, connectorId: string, patch: PatchCatConnectorInput) =>
    request<CatConnectorEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors/${encodeURIComponent(connectorId)}`,
      method: 'PATCH',
      body: patch,
    }),

  getCatConnectorMembers: (catId: string, connectorId: string) =>
    request<CatConnectorMembersResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors/${encodeURIComponent(connectorId)}/members`,
    }),

  startCatFeishuQr: (catId: string, region: FeishuRegion) =>
    request<FeishuQrStartResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors/feishu/qr/start`,
      method: 'POST',
      body: { region },
    }),

  pollCatFeishuQr: (catId: string, sessionId: string) =>
    request<FeishuQrPollResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors/feishu/qr/poll`,
      method: 'POST',
      body: { session_id: sessionId },
    }),

  cancelCatFeishuQr: (catId: string, sessionId: string) =>
    request<{ status: string; cancelled: boolean; session_id: string }>({
      path: `/api/cats/${encodeURIComponent(catId)}/connectors/feishu/qr/cancel`,
      method: 'POST',
      body: { session_id: sessionId },
    }),

  listCatAutomations: async (catId: string): Promise<CatAutomationsListResponse> => {
    const raw = await fetchCatAutomationsPayload(catId)
    if ('automations' in raw && Array.isArray(raw.automations)) {
      return raw
    }
    return { automations: [], count: 0 }
  },

  createCatAutomation: (catId: string, input: CreateCatAutomationInput) =>
    request<CatAutomationEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/automations`,
      method: 'POST',
      body: input,
    }),

  updateCatAutomation: (catId: string, automationId: string, patch: UpdateCatAutomationPatch) =>
    request<CatAutomationEnvelope>({
      path: `/api/cats/${encodeURIComponent(catId)}/automations/${encodeURIComponent(automationId)}`,
      method: 'PATCH',
      body: patch,
    }),

  deleteCatAutomation: (catId: string, automationId: string) =>
    request<DeleteCatAutomationResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/automations/${encodeURIComponent(automationId)}`,
      method: 'DELETE',
    }),

  runCatAutomation: (catId: string, automationId: string) =>
    request<RunCatAutomationResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/automations/${encodeURIComponent(automationId)}/run`,
      method: 'POST',
      body: {},
    }),

  // Batch G-04: recent memory change history + byte-exact undo (owner session).
  listCatMemoryHistory: (catId: string, limit = 20) => {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
    return request<CatMemoryHistoryResponse | CatMemoryHistoryRecord[]>({
      path: `/api/cats/${encodeURIComponent(catId)}/memory/history?limit=${safeLimit}`,
    })
  },

  undoCatMemory: (catId: string, rowId: string) =>
    request<UndoCatMemoryResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/memory/undo`,
      method: 'POST',
      body: { row_id: rowId },
    }),

  triggerLookAround: (catId: string, payload?: TriggerLookAroundInput) =>
    request<LookAroundResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/look-around`,
      method: 'POST',
      body: payload ?? {},
    }),

  managePrWatch: (catId: string, payload: ManagePrWatchInput) =>
    request<ManagePrWatchResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/pr-watch`,
      method: 'POST',
      body: payload,
    }),

  // 鈥斺€?Slice F 路 Batch F.2-ui锛欸roups / Mentions / 鍙楁帶鍗曞眰 Dispatch 鈥斺€?
  listGroups: (state?: CatGroupState) =>
    request<GroupListResponse>({
      path: state ? `/api/cats/groups?state=${encodeURIComponent(state)}` : '/api/cats/groups',
    }),

  createGroup: (payload: CreateGroupInput) =>
    request<GroupEnvelope>({
      path: '/api/cats/groups',
      method: 'POST',
      body: payload,
    }),

  getGroupDetail: (groupId: string) =>
    request<GroupDetailResponse>({
      path: `/api/cats/groups/${encodeURIComponent(groupId)}`,
    }),

  archiveGroup: (groupId: string) =>
    request<GroupEnvelope>({
      path: `/api/cats/groups/${encodeURIComponent(groupId)}/archive`,
      method: 'POST',
      body: {},
    }),

  addGroupMember: (groupId: string, payload: AddGroupMemberInput) =>
    request<GroupMemberEnvelope>({
      path: `/api/cats/groups/${encodeURIComponent(groupId)}/members`,
      method: 'POST',
      body: payload,
    }),

  removeGroupMember: (groupId: string, catId: string) =>
    request<RemoveGroupMemberResponse>({
      path: `/api/cats/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(catId)}`,
      method: 'DELETE',
    }),

  // Batch E0: upstream auto-dispatches a second `group_mention` model run whenever
  // the POST body carries an explicit `mentions` field. The type no longer allows it,
  // and the request body is rebuilt here defensively so a stray runtime `mentions`
  // property from a caller bypassing types is stripped before it reaches the host.
  postGroupMessage: (groupId: string, payload: PostGroupMessageInput) => {
    const safePayload: PostGroupMessageInput = {
      sender_cat_id: payload.sender_cat_id,
      body: payload.body,
    }
    if (payload.parent_message_id !== undefined) {
      safePayload.parent_message_id = payload.parent_message_id
    }
    return request<PostGroupMessageResponse>({
      path: `/api/cats/groups/${encodeURIComponent(groupId)}/messages`,
      method: 'POST',
      body: safePayload,
    })
  },

  listCatDispatches: (catId: string) =>
    request<CatDispatchListResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/dispatches`,
    }),

  dispatchToCats: (catId: string, payload: DispatchToCatsInput) =>
    request<DispatchToCatsResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/dispatch`,
      method: 'POST',
      body: payload,
    }),

  // Batch O3-B: read-only Cat home file tree + safe text preview.
  listCatFiles: (catId: string, relPath?: string) => {
    const query = new URLSearchParams()
    if (typeof relPath === 'string' && relPath.length > 0) query.set('path', relPath)
    const suffix = query.toString() ? `?${query.toString()}` : ''
    return request<CatFileListResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/files${suffix}`,
    })
  },

  readCatFile: (catId: string, relPath: string) =>
    request<CatFileReadResponse>({
      path: `/api/cats/${encodeURIComponent(catId)}/files/read?path=${encodeURIComponent(relPath)}`,
    }),

  getCatsMemory: () => request<CatsMemoryResponse>({ path: '/api/cats/memory' }),

  writeSoul: (payload: WriteSoulInput) => {
    // Strict whitelist payload: only text and optional fields.
const body: { text: string; expected_version?: number; reason?: string } = { text: payload.text }
    if (typeof payload.expected_version === 'number' && Number.isFinite(payload.expected_version)) {
      body.expected_version = payload.expected_version
    }
    if (typeof payload.reason === 'string' && payload.reason.length > 0) {
      body.reason = payload.reason
    }
    return request<WriteSoulResponse>({
      path: '/api/cats/memory/soul',
      method: 'POST',
      body,
    })
  },

  getCatActivity: (catId: string, limit?: number) => {
    const base = `/api/cats/${encodeURIComponent(catId)}/activity`
    const query =
      typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? `?limit=${limit}` : ''
    return request<CatActivityResponse>({ path: `${base}${query}` })
  },
}

// 鈥斺€?Slice G 杩斿伐锛圥1-2锛夛細璁よ瘉闄勪欢棰勮锛堢粡涓昏繘绋?IPC 浠ｇ悊鍙栧洖 Blob锛岀粷涓嶈８ <img src="/api/cats/...">锛?鈥斺€?
const PREVIEW_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
const SAFE_ATTACHMENT_PATH_PATTERN = /^\/api\/cats\/[A-Za-z0-9._~%\-/]+$/
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/

function normalizeContentMime(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return (raw.split(';')[0] ?? '').trim().toLowerCase()
}

/**
 * 鍚屾簮闄勪欢璺緞鐧藉悕鍗曪紙涓庨潰鏉?safePreviewUrl 鍚屽彛寰勭殑绾垫繁闃插尽锛夛細
 * 浠?`/api/cats/...`锛屾嫆缁?`..`/`.` 娈点€佺紪鐮佺┛瓒娿€乣//`銆佸弽鏂滄潬銆佺┖鐧姐€佹帶鍒剁涓?`%25` 鍙岀紪鐮併€? */
export function isSafeCatsAttachmentPath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  if (CONTROL_CHAR_PATTERN.test(raw)) return false
  const url = raw.trim()
  if (url.length === 0 || url !== raw) return false
  if (!url.startsWith('/api/cats/')) return false
  if (url.includes('//') || url.includes('\\') || /\s/.test(url)) return false
  if (CONTROL_CHAR_PATTERN.test(url)) return false
  if (/%25/i.test(url)) return false
  if (!SAFE_ATTACHMENT_PATH_PATTERN.test(url)) return false
  let decoded: string
  try {
    decoded = decodeURIComponent(url)
  } catch {
    return false
  }
  if (CONTROL_CHAR_PATTERN.test(decoded) || decoded.includes('\\') || /\s/.test(decoded) || decoded.includes('//')) {
    return false
  }
  if (decoded.split('/').some(segment => segment === '..' || segment === '.')) return false
  return true
}

function decodeBase64Bytes(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const buffer = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return buffer
}

/**
 * 閫氳繃涓昏繘绋?IPC 妗ユ媺鍙?`/api/cats/...` 闄勪欢骞朵互 `blob:` object URL 杩斿洖銆? * - 涓昏繘绋嬭嚜鍔ㄩ檮甯?`Authorization: Bearer`锛堟覆鏌撹繘绋嬩笉鎺ヨЕ token锛夛紱
 * - 鍝嶅簲 `ok` 蹇呴』涓虹湡锛沗contentType`锛堣嫢瀛樺湪锛変笌鐪熷疄 `blob.type` 閮藉繀椤诲睘浜庣櫧鍚嶅崟瀹夊叏鍥剧墖 MIME锛? *   鏈嶅姟鍣ㄨ繑鍥?`image/svg+xml` 鍗充究闄勪欢澹扮О png 涔熶竴寰嬫嫆缁濓紱
 * - 璋冪敤鏂硅礋璐ｅ湪鍏抽棴棰勮/鍗歌浇鏃?`URL.revokeObjectURL(...)`銆? */
export async function fetchAuthorizedAttachmentBlobUrl(path: string): Promise<string> {
  if (!isSafeCatsAttachmentPath(path)) {
    throw new CatsApiError(400, 'unsafe_attachment_path', 'attachment path must be a same-origin /api/cats/ path')
  }
  const bridge = requireCatsBridge()
  await ensureSidecarReady(false)

  let res: CatsBridgeResponse
  try {
    res = await bridge.request({ method: 'GET', path, responseType: 'blob' })
  } catch (err) {
    resetSidecarReadyCache()
    throw new CatsApiError(
      503,
      'cats_sidecar_unavailable',
      err instanceof Error ? err.message : 'Cats IPC request failed'
    )
  }
  if (!res || res.ok !== true) {
    const apiError = toApiError(res ?? { ok: false, status: 0 })
    if (isRetryableBridgeFailure(apiError)) resetSidecarReadyCache()
    throw apiError
  }

  const headerMime = normalizeContentMime(res.contentType)
  if (headerMime.length > 0 && !PREVIEW_IMAGE_MIMES.has(headerMime)) {
    throw new CatsApiError(415, 'unsafe_attachment_type', `attachment content type '${headerMime}' is not an allowed image`)
  }

  let blob: Blob
  try {
    if (typeof Blob !== 'undefined' && res.data instanceof Blob) {
      blob = res.data
    } else if (typeof res.base64 === 'string') {
      const buffer = decodeBase64Bytes(res.base64)
      blob = new Blob([buffer], { type: headerMime })
    } else {
      throw new Error('attachment response carries neither blob nor base64 payload')
    }
  } catch {
    throw new CatsApiError(502, 'attachment_read_failed', 'attachment response body is not readable')
  }
  const blobMime = normalizeContentMime(blob && typeof blob === 'object' ? blob.type : '')
  if (!PREVIEW_IMAGE_MIMES.has(blobMime)) {
    throw new CatsApiError(415, 'unsafe_attachment_type', `attachment blob type '${blobMime || 'unknown'}' is not an allowed image`)
  }

  let objectUrl: string
  try {
    objectUrl = URL.createObjectURL(blob)
  } catch {
    throw new CatsApiError(500, 'attachment_preview_failed', 'failed to create object URL for attachment preview')
  }
  if (typeof objectUrl !== 'string' || !objectUrl.startsWith('blob:')) {
    throw new CatsApiError(500, 'attachment_preview_failed', 'object URL creation returned an invalid URL')
  }
  return objectUrl
}

function parseSsePayload(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {}
  if (raw.length === 0) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

/**
 * 璁よ瘉鎬?SSE 閫氶亾锛圚ome Chat 鐨勫敮涓€鎺ㄩ€佸叆鍙ｏ級銆? *
 * Native Science 妗岄潰绔敱涓昏繘绋?CatsSidecarManager 缁存姢甯?Bearer 鐨?SSE 涓婃父杩炴帴锛? * 鍐嶇粡 `onSseEvent` / `onSseError` 鎸?`subId` 鎶曢€掑埌娓叉煋杩涚▼锛? * - `openSse({ subId, catId, lastEventId })` 寤虹珛璁㈤槄锛沗closeSse(subId)` 閲婃斁锛? * - 杩炴帴鐢熷懡鍛ㄦ湡瀹屽叏鐢辫皟鐢ㄦ柟 AbortSignal 鎺у埗锛氱粍浠跺嵏杞?/ 鍒囨崲 Cat 蹇呴』 abort锛岄浂杩炴帴娉勬紡锛? * - open 澶辫触 / 涓昏繘绋嬩笂鎶?onSseError锛堝崟娆″嵆缁堟锛屼富杩涚▼涓嶄細鑷姩閲嶈繛锛夋椂绔嬪嵆鍏抽棴璁㈤槄骞舵妸閿欒浜ょ粰 UI锛坥nError锛夛紝涓嶉潤榛樻浜★紱
 * - SSE 鍙仛閫氱煡锛岀姸鎬佺湡鍊间粛浠?REST 涓哄噯锛坮esync_required 鈫?璋冪敤鏂归噸鎷?/chat/messages锛夈€? */
export async function openCatsEventStream(
  catId: string,
  handlers: CatsEventHandlers,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return
  const bridge = requireCatsBridge()
  try {
    await ensureSidecarReady(false)
  } catch (err) {
    handlers.onError?.(err instanceof Error ? err : new Error('cats_sidecar_unavailable'))
    return
  }
  if (signal.aborted) return

  const subId = `cats-${catId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  let lastEventId: string | undefined
  let closed = false
  let resolveDone: (() => void) | null = null

  const cleanup = (): void => {
    if (closed) return
    closed = true
    offEvent()
    offError()
    signal.removeEventListener('abort', onAbort)
    try {
      void Promise.resolve(bridge.closeSse(subId)).catch(() => {})
    } catch {
      // closeSse failure must not block unmount.
    }
    resolveDone?.()
  }
  const onAbort = (): void => cleanup()

  const offEvent = bridge.onSseEvent(payload => {
    if (closed || !payload || payload.subId !== subId) return
    if (typeof payload.id === 'string' && payload.id.length > 0) lastEventId = payload.id
    const eventName = typeof payload.event === 'string' ? payload.event : ''
    if (!eventName) return
    const data = parseSsePayload(payload.data)
    switch (eventName) {
      case 'chat.delta':
        if (typeof data === 'object' && data !== null && typeof (data as CatsChatDeltaEvent).cat_id === 'string' && (data as CatsChatDeltaEvent).cat_id !== catId) return
        handlers.onDelta?.(data as CatsChatDeltaEvent)
        break
      case 'chat.message':
        if (typeof data === 'object' && data !== null && typeof (data as CatsChatMessageEvent).cat_id === 'string' && (data as CatsChatMessageEvent).cat_id !== catId) return
        handlers.onMessage?.(data as CatsChatMessageEvent)
        break
      case 'run.updated':
        if (typeof data === 'object' && data !== null && typeof (data as CatsRunUpdatedEvent).cat_id === 'string' && (data as CatsRunUpdatedEvent).cat_id !== catId) return
        handlers.onRunUpdated?.(data as CatsRunUpdatedEvent)
        break
      case 'host.trace':
        if (typeof data === 'object' && data !== null && typeof (data as CatsHostTraceEvent).cat_id === 'string' && (data as CatsHostTraceEvent).cat_id !== catId) return
        handlers.onHostTrace?.(data as CatsHostTraceEvent)
        break
      case 'resync_required':
        handlers.onResyncRequired?.()
        break
      default:
        break
    }
  })

  const offError = bridge.onSseError(payload => {
    if (closed || !payload || payload.subId !== subId) return
    // 涓昏繘绋嬬殑涓婃父 SSE 鏄崟娆＄敓鍛藉懆鏈燂細onSseError 涓婃姤鍗宠〃绀鸿繛鎺ュ凡缁堟涓斾笉浼氳嚜鍔ㄩ噸杩烇紱
    // 鍥犳棣栨鏀跺埌閿欒灏卞叧闂湰璁㈤槄骞堕€氱煡 UI锛堢敱鐢ㄦ埛閲嶆柊杩涘叆 Home Chat / 鍒囨崲 Tab 閲嶈瘯锛夈€
    const error = new Error(typeof payload.error === 'string' && payload.error.length > 0 ? payload.error : 'cats_sse_error')
    handlers.onError?.(error)
    cleanup()
  })

  signal.addEventListener('abort', onAbort, { once: true })

  const done = new Promise<void>(resolve => {
    resolveDone = resolve
  })

  try {
    const opened = await bridge.openSse({
      subId,
      catId,
      ...(lastEventId !== undefined ? { lastEventId } : {}),
    })
    if (!opened || opened.ok !== true) {
      const message = opened && typeof opened.error === 'string' && opened.error.length > 0 ? opened.error : 'cats_sse_open_failed'
      handlers.onError?.(new Error(message))
      cleanup()
      return
    }
    if (closed || signal.aborted) {
      cleanup()
      return
    }
    handlers.onOpen?.()
  } catch (err) {
    handlers.onError?.(err instanceof Error ? err : new Error('cats_sse_open_failed'))
    cleanup()
    return
  }

  if (signal.aborted) {
    cleanup()
    return
  }
  await done
}

// 鈥斺€?Phase 2 Slice P2-1锛欻ost-owned Cat Meta / Templates / Content-Hashed Avatars IPC 閫傞厤 鈥斺€?
function getCatsMetaBridge(): CatsMetaBridge | null {
  if (typeof window === 'undefined') return null
  return window.electronAPI?.catsMeta ?? null
}

/**
 * Central compatibility resolver for bridge methods that older preload builds
 * or partial test mocks may not expose. `CatsMetaBridge` declares all methods
 * as required (matching current preload); only this helper downgrades a
 * missing runtime method into a null result so business methods keep their
 * historical fallback behavior without scattering `typeof` checks.
 */
function resolveCatsMetaOptional<K extends keyof CatsMetaBridge>(method: K): CatsMetaBridge[K] | null {
  const bridge = getCatsMetaBridge()
  if (!bridge) return null
  const candidate = (bridge as unknown as Record<string, unknown>)[method]
  if (typeof candidate !== 'function') return null
  return candidate.bind(bridge) as unknown as CatsMetaBridge[K]
}

export const catsMetaApi = {
  isAvailable: (): boolean => Boolean(getCatsMetaBridge()),

  listTemplates: async (): Promise<CatsTemplatesListResponse> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) return { builtIn: BUILT_IN_CAT_TEMPLATES, custom: [] }
    return bridge.listTemplates()
  },

  saveCustomTemplate: async (input: SaveCustomTemplateInput): Promise<CustomCatTemplate> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) throw new Error('Cats metadata bridge is unavailable.')
    return bridge.saveCustomTemplate(input)
  },

  deleteCustomTemplate: async (templateId: string): Promise<boolean> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) throw new Error('Cats metadata bridge is unavailable.')
    return bridge.deleteCustomTemplate(templateId)
  },

  listCatMeta: async (): Promise<CatMetaRecord[]> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) return []
    return bridge.listCatMeta()
  },

  getCatMeta: async (catId: string): Promise<CatMetaRecord | null> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) return null
    return bridge.getCatMeta(catId)
  },

  upsertCatMeta: async (input: UpsertCatMetaInput): Promise<CatMetaRecord> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) throw new Error('Cats metadata bridge is unavailable.')
    return bridge.upsertCatMeta(input)
  },

  uploadAvatar: async (input: UploadAvatarInput): Promise<UploadAvatarResult> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) throw new Error('Cats metadata bridge is unavailable.')
    return bridge.uploadAvatar(input)
  },

  uploadAvatarBytes: async (input: UploadAvatarBytesInput): Promise<UploadAvatarResult> => {
    const fn = resolveCatsMetaOptional('uploadAvatarBytes')
    if (!fn) throw new Error('Cats metadata bridge is unavailable.')
    return fn(input)
  },

  getAvatarDataUrl: async (hash: string): Promise<string | null> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) return null
    return bridge.getAvatarDataUrl(hash)
  },

  deleteCatMeta: async (catId: string): Promise<boolean> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) return false
    return bridge.deleteCatMeta(catId)
  },

  reconcileOrphans: async (liveCatIds: string[]): Promise<ReconcileOrphansResult> => {
    const bridge = getCatsMetaBridge()
    if (!bridge) return { deletedCatIds: [], removedAvatars: [] }
    return bridge.reconcileOrphans(liveCatIds)
  },

  listGroupMeta: async (): Promise<GroupMetaRecord[]> => {
    const fn = resolveCatsMetaOptional('listGroupMeta')
    if (!fn) return []
    return fn()
  },

  upsertGroupMeta: async (input: UpsertGroupMetaInput): Promise<GroupMetaRecord> => {
    const fn = resolveCatsMetaOptional('upsertGroupMeta')
    if (!fn) throw new Error('Cats metadata bridge is unavailable.')
    return fn(input)
  },

  deleteGroupMeta: async (groupId: string): Promise<boolean> => {
    const fn = resolveCatsMetaOptional('deleteGroupMeta')
    if (!fn) return false
    return fn(groupId)
  },

  getCatPreferences: async (catId: string): Promise<CatPreferences> => {
    const fn = resolveCatsMetaOptional('getCatPreferences')
    if (!fn) {
      return {
        cat_id: catId,
        ...DEFAULT_CAT_PREFERENCES,
        notifications: { ...DEFAULT_CAT_NOTIFICATION_PREFS },
        updated_at: '',
      }
    }
    return fn(catId)
  },

  updateCatPreferences: async (input: UpdateCatPreferencesInput): Promise<CatPreferences> => {
    const fn = resolveCatsMetaOptional('updateCatPreferences')
    if (!fn) throw new Error('Cats metadata bridge is unavailable.')
    return fn(input)
  },

  markGroupUserMessage: async (groupId: string, messageId: string): Promise<void> => {
    const fn = resolveCatsMetaOptional('markGroupUserMessage')
    if (!fn) return
    await fn(groupId, messageId)
  },

  listGroupUserMessages: async (groupId: string): Promise<string[]> => {
    const fn = resolveCatsMetaOptional('listGroupUserMessages')
    if (!fn) return []
    return fn(groupId)
  },

  listGroupMessageDurations: async (groupId: string): Promise<Record<string, number>> => {
    const fn = resolveCatsMetaOptional('listGroupMessageDurations')
    if (!fn) return {}
    try {
      const result = await fn(groupId)
      return result && typeof result === 'object' ? result : {}
    } catch {
      return {}
    }
  },

  listGroupMessageRuns: async (groupId: string): Promise<Record<string, string>> => {
    const fn = resolveCatsMetaOptional('listGroupMessageRuns')
    if (!fn) return {}
    try {
      const result = await fn(groupId)
      return result && typeof result === 'object' ? result : {}
    } catch {
      return {}
    }
  },
}

// 鈥斺€?Phase 2 Slice P2-3a锛欸roupTurn Relay IPC 閫傞厤 鈥斺€?
function getCatsRelayBridge(): CatsRelayBridgeWithEvents | null {
  if (typeof window === 'undefined') return null
  return window.electronAPI?.catsRelay ?? null
}

export const catsRelayApi = {
  isAvailable: (): boolean => Boolean(getCatsRelayBridge()),

  getPrefs: async (groupId: string): Promise<GroupRelayPrefs> => {
    const bridge = getCatsRelayBridge()
    if (!bridge) {
      return {
        group_id: groupId,
        relay_mode: 'off',
        max_steps: 4,
        token_budget: null,
        updated_at: '',
      }
    }
    return bridge.getPrefs(groupId)
  },

  setPrefs: async (input: SetGroupRelayPrefsInput): Promise<GroupRelayPrefs> => {
    const bridge = getCatsRelayBridge()
    if (!bridge) throw new Error('Cats relay bridge is unavailable.')
    return bridge.setPrefs(input)
  },

  startTurn: async (input: StartGroupTurnInput): Promise<GroupTurnRecord> => {
    const bridge = getCatsRelayBridge()
    if (!bridge) throw new Error('Cats relay bridge is unavailable.')
    if (typeof bridge.startTurn === 'function') {
      return bridge.startTurn(input)
    }
    return bridge.startMentionsTurn(input)
  },

  startMentionsTurn: async (input: StartMentionsTurnInput): Promise<GroupTurnRecord> => {
    const bridge = getCatsRelayBridge()
    if (!bridge) throw new Error('Cats relay bridge is unavailable.')
    return bridge.startMentionsTurn(input)
  },

  cancelTurn: async (turnId: string): Promise<GroupTurnRecord | null> => {
    const bridge = getCatsRelayBridge()
    if (!bridge) return null
    return bridge.cancelTurn(turnId)
  },

  listTurns: async (groupId: string, limit?: number): Promise<GroupTurnRecord[]> => {
    const bridge = getCatsRelayBridge()
    if (!bridge) return []
    return bridge.listTurns(groupId, limit)
  },

  onTurnUpdated: (listener: (turn: GroupTurnRecord) => void): (() => void) => {
    const bridge = getCatsRelayBridge()
    if (!bridge || typeof bridge.onTurnUpdated !== 'function') return () => {}
    return bridge.onTurnUpdated(listener)
  },
}

// 鈥斺€?Phase 2 Slice P2-4b锛歂eeds You Tool Approval IPC 閫傞厤 鈥斺€?
function getCatsApprovalBridge(): CatsApprovalBridgeApi | null {
  if (typeof window === 'undefined') return null
  return window.electronAPI?.catsApproval ?? null
}

export const catsApprovalApi = {
  isAvailable: (): boolean => Boolean(getCatsApprovalBridge()),

  listPending: async (catId?: string): Promise<CatsPendingApproval[]> => {
    const bridge = getCatsApprovalBridge()
    if (!bridge) return []
    return bridge.listPending(catId)
  },

  listHistory: async (catId?: string): Promise<CatsApprovalHistoryItem[]> => {
    const bridge = getCatsApprovalBridge()
    if (!bridge || typeof bridge.listHistory !== 'function') return []
    return bridge.listHistory(catId)
  },

  decide: async (input: CatsApprovalDecideInput): Promise<CatsPendingApproval | null> => {
    const bridge = getCatsApprovalBridge()
    if (!bridge) return null
    return bridge.decide(input)
  },

  cancel: async (approvalId: string): Promise<CatsApprovalCancelResult> => {
    const bridge = getCatsApprovalBridge()
    if (!bridge || typeof bridge.cancel !== 'function') {
      return { ok: false, error: 'approval_bridge_unavailable' }
    }
    return bridge.cancel(approvalId)
  },

  onUpdated: (callback: (payload: CatsApprovalUpdatedEvent) => void): (() => void) => {
    const bridge = getCatsApprovalBridge()
    if (!bridge) return () => {}
    return bridge.onUpdated(callback)
  },
}

// ── Wave 6A B-PRELOAD-UI: tidy / memory / host status / cat permission ─────
// Typed wrappers over the preload `cats.tidy` / `cats.memory` / `cats.host` /
// `cats.setCatPermissionMode` surface. Gated passthrough routes answer with
// `{ ok, status, data?, error? }`; failures are normalised into CatsApiError
// with the original code/status preserved (details keeps the raw payload).

function catsIpcErrorFromUnknown(
  err: unknown,
  fallbackCode: string,
  fallbackStatus: number,
  fallbackMessage: string
): CatsApiError {
  if (err instanceof CatsApiError) return err
  const source = (err ?? {}) as { code?: unknown; status?: unknown; message?: unknown }
  const code = typeof source.code === 'string' && source.code.length > 0 ? source.code : fallbackCode
  const status =
    typeof source.status === 'number' && Number.isFinite(source.status) ? source.status : fallbackStatus
  const message =
    typeof source.message === 'string' && source.message.length > 0 ? source.message : fallbackMessage
  return new CatsApiError(status, code, message)
}

async function invokeCatsPassthrough<T>(
  label: string,
  invoke: (bridge: CatsBridge) => Promise<CatsHostPassthroughEnvelope<T>> | undefined
): Promise<T> {
  let envelope: CatsHostPassthroughEnvelope<T>
  try {
    const bridge = requireCatsBridge()
    const pending = invoke(bridge)
    if (!pending) {
      throw new CatsApiError(503, 'cats_host_bridge_unavailable', `${label} is not exposed by the preload bridge`)
    }
    envelope = await pending
  } catch (err) {
    throw catsIpcErrorFromUnknown(err, 'cats_ipc_failed', 503, `${label} IPC call failed`)
  }
  if (!envelope || typeof envelope !== 'object') {
    throw new CatsApiError(503, 'cats_ipc_invalid_response', `${label} IPC returned an invalid response`)
  }
  if (envelope.ok === true) {
    return envelope.data as T
  }
  const status =
    typeof envelope.status === 'number' && Number.isFinite(envelope.status) ? envelope.status : 500
  const code =
    typeof envelope.error?.code === 'string' && envelope.error.code.length > 0
      ? envelope.error.code
      : 'cats_request_failed'
  const message =
    typeof envelope.error?.message === 'string' && envelope.error.message.length > 0
      ? envelope.error.message
      : `${label} failed (HTTP ${status})`
  throw new CatsApiError(status, code, message, envelope.data as Record<string, unknown> | undefined)
}

async function invokeCatsBridgeCall<T>(
  label: string,
  call: (bridge: CatsBridge) => Promise<T> | undefined
): Promise<T> {
  let result: T
  try {
    const bridge = requireCatsBridge()
    const pending = call(bridge)
    if (!pending) {
      throw new CatsApiError(503, 'cats_host_bridge_unavailable', `${label} is not exposed by the preload bridge`)
    }
    result = await pending
  } catch (err) {
    throw catsIpcErrorFromUnknown(err, 'cats_ipc_failed', 503, `${label} IPC call failed`)
  }
  // Gated handlers may encode refusals as `{ ok: false, status?, error: { code, message } }`.
  const maybeEnvelope = result as unknown as
    | { ok?: unknown; status?: unknown; error?: { code?: unknown; message?: unknown } }
    | null
  if (
    maybeEnvelope &&
    typeof maybeEnvelope === 'object' &&
    maybeEnvelope.ok === false &&
    maybeEnvelope.error &&
    typeof maybeEnvelope.error === 'object'
  ) {
    const code =
      typeof maybeEnvelope.error.code === 'string' && maybeEnvelope.error.code.length > 0
        ? maybeEnvelope.error.code
        : 'cats_request_failed'
    const status =
      typeof maybeEnvelope.status === 'number' && Number.isFinite(maybeEnvelope.status)
        ? maybeEnvelope.status
        : 500
    const message =
      typeof maybeEnvelope.error.message === 'string' && maybeEnvelope.error.message.length > 0
        ? maybeEnvelope.error.message
        : `${label} failed (HTTP ${status})`
    throw new CatsApiError(status, code, message)
  }
  return result
}

function normalizeHostRuntimeStatus(raw: unknown): CatsHostRuntimeStatus {
  const source = (raw ?? {}) as { readOnly?: unknown; schemaVersion?: unknown }
  const readOnly = source.readOnly === true
  const schemaVersion =
    typeof source.schemaVersion === 'number' && Number.isFinite(source.schemaVersion)
      ? source.schemaVersion
      : null
  return { readOnly, schemaVersion }
}

function getCatsTidyBridge(): CatsTidyBridge | undefined {
  let bridge: CatsBridge | undefined
  try {
    bridge = getCatsBridge()
  } catch {
    return undefined
  }
  const tidy = bridge?.tidy
  return tidy && typeof tidy === 'object' ? tidy : undefined
}

function getCatsMemoryBridge(): CatsMemoryBridge | undefined {
  let bridge: CatsBridge | undefined
  try {
    bridge = getCatsBridge()
  } catch {
    return undefined
  }
  const memory = bridge?.memory
  return memory && typeof memory === 'object' ? memory : undefined
}

function getCatsHostBridge(): CatsBridge['host'] | undefined {
  let bridge: CatsBridge | undefined
  try {
    bridge = getCatsBridge()
  } catch {
    return undefined
  }
  const host = bridge?.host
  return host && typeof host === 'object' ? host : undefined
}

export const catsTidyApi = {
  isAvailable: (): boolean => Boolean(getCatsTidyBridge()),

  get: (catId: string, limit?: number): Promise<CatsTidyRunsResponse> =>
    invokeCatsPassthrough('tidy-up get', bridge =>
      typeof bridge.tidy?.get === 'function' ? bridge.tidy.get(catId, limit) : undefined
    ),

  runs: (catId: string, limit?: number): Promise<CatsTidyRunsResponse> =>
    invokeCatsPassthrough('tidy-up runs', bridge =>
      typeof bridge.tidy?.runs === 'function' ? bridge.tidy.runs(catId, limit) : undefined
    ),

  now: (catId: string, payload?: Record<string, unknown>): Promise<CatsTidyResult> =>
    invokeCatsPassthrough('tidy-up now', bridge =>
      typeof bridge.tidy?.now === 'function' ? bridge.tidy.now(catId, payload) : undefined
    ),

  undo: (catId: string, payload?: Record<string, unknown>): Promise<CatsTidyResult> =>
    invokeCatsPassthrough('tidy-up undo', bridge =>
      typeof bridge.tidy?.undo === 'function' ? bridge.tidy.undo(catId, payload) : undefined
    ),
}

export const catsMemoryApi = {
  isAvailable: (): boolean => Boolean(getCatsMemoryBridge()),

  history: (catId: string, limit?: number): Promise<CatsMemoryHistoryResult> =>
    invokeCatsPassthrough('memory history', bridge =>
      typeof bridge.memory?.history === 'function' ? bridge.memory.history(catId, limit) : undefined
    ),

  undo: (
    catId: string,
    payload: { row_id: string } & Record<string, unknown>
  ): Promise<CatsMemoryUndoResult> =>
    invokeCatsPassthrough('memory undo', bridge =>
      typeof bridge.memory?.undo === 'function' ? bridge.memory.undo(catId, payload) : undefined
    ),
}

export const catsHostApi = {
  isAvailable: (): boolean => Boolean(getCatsHostBridge()),

  getStatus: async (): Promise<CatsHostRuntimeStatus> => {
    const raw = await invokeCatsBridgeCall('host status', bridge =>
      typeof bridge.host?.getStatus === 'function' ? bridge.host.getStatus() : undefined
    )
    return normalizeHostRuntimeStatus(raw)
  },

  onStatusChanged: (callback: (status: CatsHostRuntimeStatus) => void): (() => void) => {
    const host = getCatsHostBridge()
    if (!host || typeof host.onStatusChanged !== 'function') return () => {}
    try {
      const unsubscribe = host.onStatusChanged(payload => callback(normalizeHostRuntimeStatus(payload)))
      return typeof unsubscribe === 'function' ? unsubscribe : () => {}
    } catch {
      return () => {}
    }
  },

  setCatPermissionMode: (
    catId: string,
    permissionMode: PermissionChoice | null
  ): Promise<CatsSetCatPermissionModeResult> =>
    invokeCatsBridgeCall('set cat permission mode', bridge =>
      typeof bridge.setCatPermissionMode === 'function'
        ? bridge.setCatPermissionMode(catId, permissionMode)
        : undefined
    ),
}


