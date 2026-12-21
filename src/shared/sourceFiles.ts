import type { RemoteDirectory, RemoteFile, RemoteFileListInput } from './remoteFiles'

export const SOURCE_EDIT_LIMIT = 1024 * 1024
export const SOURCE_VIEW_LIMIT = 2 * SOURCE_EDIT_LIMIT
export const SOURCE_COPY_LIMIT = 16 * SOURCE_EDIT_LIMIT

export type SourceTarget = { workspace: string; path: string }
export type SourceSave = SourceTarget & { content: string; baseline: string | null }
export type SourceCopy = SourceTarget & { destination: string }
export type SourceText = {
  kind: 'text'
  path: string
  bytes: number
  editable: boolean
  content: string
  baseline: string
}
export type SourceFile = SourceText | Extract<RemoteFile, { kind: 'image' }>
  | { kind: 'unsupported'; path: string; bytes: number; reason: 'large' | 'binary' }

export type SourceError = 'CONFLICT' | 'FORBIDDEN' | 'NOT_FOUND' | 'TOO_LARGE' | 'EXISTS' | 'IO'
export type SourceResult<T> = { ok: true; value: T } | { ok: false; error: SourceError }

/** Local desktop only. A null baseline always means exclusive creation. */
export interface SourceFileApi {
  list(input: RemoteFileListInput): Promise<SourceResult<RemoteDirectory>>
  read(input: SourceTarget): Promise<SourceResult<SourceFile>>
  save(input: SourceSave): Promise<SourceResult<SourceText>>
  copy(input: SourceCopy): Promise<SourceResult<void>>
  watch(input: SourceTarget, onChange: () => void): () => void
}
