export interface MemoryPolicy {
  autoMemoryEnabled?: boolean
  /** Trusted user configuration; repository project settings cannot set this directory. */
  autoMemoryDirectory?: string
  extractMemoriesEnabled?: boolean
  autoDreamEnabled?: boolean
  /** Codex memories.disable_on_external_context 对齐：会话启用 MCP 等外部上下文时跳过抽取/整合（防污染），注入不受影响。 */
  disableOnExternalContext?: boolean
}

export interface MemoryProject {
  id: string
  label: string
  memoryDir: string
  exists: boolean
  fileCount: number
  isCurrent: boolean
}

export interface MemoryFile {
  path: string
  name: string
  title: string
  bytes: number
  updatedAt: string
  type?: string
  description?: string
  isIndex: boolean
}

export interface MemoryFileContent {
  path: string
  content: string
  bytes: number
  updatedAt: string
}

export interface MemoryWriteInput {
  projectId: string
  path: string
  content: string
  expectedUpdatedAt?: string
  expectedBytes?: number
}

// Electron contextBridge copies Error.message but drops custom Error fields.
// Keep the status in that supported wire field and restore it in the renderer.
export function encodeMemoryApiError(status: number, message: string): string {
  return `[NEXUS_MEMORY_STATUS:${status}] ${message}`
}
export function decodeMemoryApiError(error: unknown): Error & { status?: number } {
  const original = error as Error & { status?: number }
  const message = original?.message ?? String(error)
  const match = message.match(/\[NEXUS_MEMORY_STATUS:(\d{3})\] ([\s\S]*)/)
  return match ? Object.assign(new Error(match[2]), { status: Number(match[1]) }) : original
}
