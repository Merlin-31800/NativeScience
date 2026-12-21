export type BrowserTaskMode = 'read' | 'write'

export type BrowserTaskStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'waiting_user'
  | 'cancelled'
  | 'completed'
  | 'partial'
  | 'blocked'
  | 'failed'

export type BrowserHandoffReason = 'LOGIN_REQUIRED' | 'CAPTCHA' | 'MFA' | 'PAYMENT' | 'CONSENT' | 'AMBIGUITY'

export interface BrowserHandoff {
  reason: BrowserHandoffReason
  message: string
}

export interface BrowserTaskPolicy {
  allowedDomains?: string[]
  maxSteps?: number
  timeoutSeconds?: number
  readOnly?: boolean
}

export interface BrowserStartRequest {
  goal: string
  mode?: BrowserTaskMode
  policy?: BrowserTaskPolicy
  model?: string
  taskId?: string
}

export interface BrowserFrameMetadata {
  deviceWidth?: number
  deviceHeight?: number
  pageScaleFactor?: number
  offsetTop?: number
  scrollOffsetX?: number
  scrollOffsetY?: number
  timestamp?: number
}

export interface BrowserFrame {
  data: string
  metadata?: BrowserFrameMetadata
}

export interface BrowserEvidence {
  url: string
  quote?: string | null
  screenshot_ref?: string | null
}

export interface BrowserTaskResult {
  status: string
  summary?: string
  data?: unknown
  evidence?: BrowserEvidence[]
  unverified?: string[]
  blocked_reason?: string | null
}

export type BrowserInputEvent =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'move'; x: number; y: number }
  | { type: 'wheel'; x: number; y: number; deltaX?: number; deltaY?: number }
  | { type: 'key'; key: string; code?: string; text?: string; modifiers?: number }
  | { type: 'text'; text: string }

export interface BrowserHostState {
  status: BrowserTaskStatus
  runId?: string
  /** CDP target the visible pane is mirroring (used by cleanup tooling). */
  targetId?: string
  url?: string
  title?: string
  /** Site icon as a data URL, resolved by the main process. */
  favicon?: string
  error?: string
  frame?: BrowserFrame
  result?: BrowserTaskResult
  handoff?: BrowserHandoff
  /** An approved write plan is executing; the browser slot is locked. */
  planRunning?: boolean
}

export interface BrowserTargetInfo {
  id: string
  url: string
  title: string
  active: boolean
}

export interface BrowserDownloadInfo {
  name: string
  path: string
  size: number
  mtime: number
}

export interface BrowserCacheConfig {
  enabled: boolean
  ttlSearchMs: number
  ttlListMs: number
  ttlStaticMs: number
}

export interface BrowserCacheStats extends BrowserCacheConfig {
  entries: number
  hits: number
  misses: number
  staleHits: number
  hitRate: number
}

export interface BrowserAgentAPI {
  start(request: BrowserStartRequest): Promise<{ runId: string }>
  cancel(): Promise<boolean>
  input(event: BrowserInputEvent): Promise<void>
  state(): Promise<BrowserHostState>
  resume(): Promise<{ runId: string }>
  navigate(url: string): Promise<{ url: string }>
  targets(): Promise<BrowserTargetInfo[]>
  activateTarget(id: string): Promise<void>
  closeTarget(id: string): Promise<void>
  newTab(url?: string): Promise<{ id: string }>
  listDownloads(): Promise<BrowserDownloadInfo[]>
  uploadFile(path: string): Promise<{ name: string; size: number }>
  pickUpload(): Promise<{ name: string; size: number } | null>
  openDownloads(): Promise<string>
  setModel(model: string): Promise<boolean>
  setViewport(size: { width: number; height: number; deviceScaleFactor?: number }): Promise<void>
  reload(): Promise<void>
  goBack(): Promise<void>
  goForward(): Promise<void>
  shutdown(): Promise<void>
  cacheState(): Promise<BrowserCacheStats | null>
  setCacheConfig(patch: Partial<BrowserCacheConfig>): Promise<BrowserCacheStats | null>
  clearCache(): Promise<BrowserCacheStats | null>
  onFrame(callback: (frame: BrowserFrame) => void): () => void
  onEvent(callback: (event: { runId: string; type: string; [key: string]: unknown }) => void): () => void
  onState(callback: (state: BrowserHostState) => void): () => void
  onStarted(callback: (payload: { runId: string; url?: string }) => void): () => void
}
