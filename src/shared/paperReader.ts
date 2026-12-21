import { z } from 'zod'
const id = z.string().regex(/^[\w.-]{1,128}$/)
const index = z.number().int().nonnegative().max(1000000)
const page0 = index.max(1999)
const unit = z.number().finite().min(0).max(1)
const rect = z.tuple([unit, unit, unit, unit])
const key = { page0, blockId: id }
const point = z.object({ ...key, offset: index }).strict()
const part = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('range'),
      from: point,
      to: point,
      continueColumns: z.boolean().optional(),
      margins: z.boolean().optional(),
    })
    .strict(),
  z.object({ kind: z.literal('block'), ...key }).strict(),
  z
    .object({
      kind: z.literal('table'),
      page0,
      tableId: id,
      row: index.optional(),
      col: index.optional(),
    })
    .strict(),
  z.object({ kind: z.literal('region'), page0, rect }).strict(),
])
const base = { version: z.literal(1), requestId: id }
const start = { ...base, generation: z.literal(0), revision: z.literal('') }
const scope = {
  ...base,
  generation: index.positive(),
  revision: id,
  handle: id,
}
const note = {
  ...scope,
  opId: id,
  snapshotId: id,
  noteId: id,
  expectedNoteRev: index,
  body: z.string().max(16000),
}
export const paperSchema = z.discriminatedUnion('op', [
  z
    .object({
      ...start,
      op: z.literal('authorize'),
      entry: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      ...start,
      op: z.literal('open'),
      grant: id,
      password: z.string().max(255).optional(),
    })
    .strict(),
  z
    .object({
      ...scope,
      op: z.literal('getPage'),
      page0,
      scale: z.number().finite().min(0.05).max(8),
      rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
    })
    .strict(),
  z.object({ ...scope, op: z.literal('capabilities') }).strict(),
  z
    .object({
      ...scope,
      op: z.literal('vision'),
      page0,
      regionSnapshotId: id.optional(),
    })
    .strict(),
  z.object({ ...scope, op: z.literal('hit'), page0, u: unit, v: unit }).strict(),
  z
    .object({
      ...scope,
      op: z.literal('freeze'),
      parts: z.array(part).min(1).max(64),
      separator: z.enum(['\n', '\n\n', ' ']),
    })
    .strict(),
  z
    .object({
      ...scope,
      op: z.literal('copy'),
      snapshotId: id,
      format: z.enum(['raw', 'tsv']),
      opId: id,
      userAction: z.literal(true),
    })
    .strict(),
  z
    .object({
      ...scope,
      op: z.literal('ask'),
      mode: z.enum(['lookup', 'summary', 'compare']),
      question: z.string().max(1000),
      source: z.union([z.literal('document'), z.array(id).min(1).max(16)]),
    })
    .strict(),
  z
    .object({
      ...scope,
      op: z.literal('readHistory'),
      previousRevision: z.string().regex(/^[a-f0-9]{64}$/),
      previousNoteId: id,
    })
    .strict(),
  z.object({ ...scope, op: z.literal('resolve'), snapshotId: id }).strict(),
  z.object({ ...note, op: z.literal('saveNote') }).strict(),
  z
    .object({
      ...note,
      op: z.literal('rebind'),
      previousRevision: id,
      previousNoteId: id,
      confirmed: z.literal(true),
    })
    .strict(),
  z
    .object({
      ...scope,
      op: z.literal('listNotes'),
      cursor: index.optional(),
      history: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      op: z.literal('cancel'),
      generation: index,
      revision: z.string().max(128),
      handle: id.optional(),
      target: id,
    })
    .strict(),
  z.object({ ...scope, op: z.literal('close') }).strict(),
])
export type PaperRequest = z.infer<typeof paperSchema>
export type RequestFor<K> = Extract<PaperRequest, { op: K }>
export type Part = RequestFor<'freeze'>['parts'][number]
export type Box = [number, number, number, number]
export type Point = [number, number]
export type Quad = [Point, Point, Point, Point]
export interface Frame {
  page0: number
  label: string
  mediaBox: Box
  cropBox: Box
  view: Box
  userUnit: number
  rotate: number
}
export interface Identity {
  workspaceId: string
  libraryId: string
  sha256: string
  revision: string
  parser: string
  layout: string
  segmenter: string
}
export interface Cell {
  tableId: string
  row: number
  col: number
  rowSpan: number
  colSpan: number
  headers: string[]
  rowLabel: string
  unit: string
  footnotes: string[]
}
export interface Block {
  blockId: string
  kind: 'text' | 'margin' | 'caption' | 'figure' | 'cell' | 'region'
  column: number
  text: string
  quad: Quad
  breaks: number[]
  cell?: Cell
  confidence: 'estimated' | 'grid' | 'region'
}
export interface Page extends Frame {
  blocks: Block[]
  /** Ordered adjacent visible runs with a verified omission. Response only. */
  omissionLinks?: Array<{ fromBlockId: string; toBlockId: string }>
  state: 'ready' | 'blank' | 'visual' | 'mixed' | 'restricted'
  width: number
  height: number
  png: Uint8Array
  transform: number[]
}
export interface Fragment extends Omit<Block, 'breaks'> {
  frame: Frame
  start: number
  end: number
  before: string
  after: string
  source: 'native' | 'area'
  separator: string
}
export interface Snapshot extends Identity {
  snapshotId: string
  parts: Part[]
  separator: string
  raw: string
  tsv?: string
  fragments: Fragment[]
  /** Zero-based in final fragment order. The display marker is not original text. */
  omissions?: Array<{ beforeFragment: number }>
  joined: string
}
export interface Note {
  noteId: string
  noteRev: number
  body: string
  snapshot: Snapshot
  previous?: { revision: string; noteId: string }
}
// Display-only historical data. Deliberately no snapshot, block IDs or geometry.
export type HistoryReview =
  | {
      status: 'available'
      trusted: false
      revision: string
      noteId: string
      noteRev: number
      body: string
      excerpt: string
      pages0: number[]
      layout: string
      parser: string
      segmenter: string
    }
  | { status: 'missing'; reason: 'NOT_FOUND' }
  | {
      status: 'restricted'
      reason: 'DOCUMENT_CHANGED' | 'CURRENT_REVISION' | 'UNVERIFIED'
    }
export interface Coverage {
  page0: number
  read: string[]
  pending: string[]
  reason?: 'visual' | 'partial' | 'failed' | 'truncated' | 'blank'
}
export interface Answer {
  facts: { text: string; kind: 'quote' | 'difference'; references: number[] }[]
  citations: { number: number; snapshot: Snapshot }[]
  coverage: Coverage[]
  complete: boolean
  refusal?: string
}
export type VisionStatus = 'unconfigured' | 'unsupported' | 'unauthorized' | 'local' | 'failed'
export interface VisionInput {
  sha256: string
  revision: string
  page0: number
  quad: Quad
  regionSnapshotId?: string
}
export interface VisionResult extends VisionInput {
  source: 'local-vision'
  modelId: string
  modelVersion: string
  uncertainty: string
  description: string
  verified: false
}
export interface Capabilities {
  visionStatus: VisionStatus
  modelConfigured: boolean
  model: '无已验证的本机模型'
  vision: '视觉模型未配置'
  structure: 'native-grid' | 'restricted'
  image: 'view-only'
  local: 'extractive' | 'restricted'
}
export interface PaperResults {
  authorize: { grant: string }
  open: Identity & {
    handle: string
    generation: number
    pages: number
    extract: boolean
    protected: boolean
    capabilities: Capabilities
  }
  capabilities: Capabilities
  vision: VisionResult
  getPage: Page
  hit: { page0: number; blockId: string; offset: number }
  freeze: Snapshot
  resolve: Snapshot
  copy: { copied: true }
  ask: Answer
  saveNote: Pick<Note, 'noteRev' | 'noteId' | 'previous'>
  rebind: Pick<Note, 'noteRev' | 'noteId' | 'previous'>
  readHistory: HistoryReview
  listNotes: {
    notes: Note[]
    next?: number
    history: { revision: string; noteId: string; noteRev: number }[]
    historyIssues?: { revision: string; reason: 'UNVERIFIED' }[]
    recovered: boolean
  }
  cancel: { cancelled: boolean }
  close: { closed: true }
}
export type PaperError =
  | 'INVALID'
  | 'DENIED'
  | 'EXPIRED'
  | 'CHANGED'
  | 'PASSWORD'
  | 'BAD_PASSWORD'
  | 'DAMAGED'
  | 'BAD_PAGE'
  | 'LIMIT'
  | 'BUSY'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'NOT_READY'
  | 'AMBIGUOUS'
  | 'CONFLICT'
  | 'REPLAY'
  | 'REPAIR'
  | 'IO'
  | 'VISION_UNAVAILABLE'
  | 'UNSUPPORTED'
export type Envelope = Pick<PaperRequest, 'requestId' | 'generation' | 'revision' | 'version'>
export type PaperReply<K extends keyof PaperResults> = Envelope &
  (
    | { ok: true; result: PaperResults[K] }
    | {
        ok: false
        error: {
          code: PaperError
          message: string
          retry: boolean
          currentRev?: number
        }
      }
  )
export type PaperProgress = Envelope & { done: number; total: number }
export interface PaperAPI {
  invoke<R extends PaperRequest>(request: R): Promise<PaperReply<R['op']>>
  onProgress(listener: (event: PaperProgress) => void): () => void
}
