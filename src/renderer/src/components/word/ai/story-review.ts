// GenOffice Docs 0688a850 (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science DW-001, 2026-12-20. Bind revision choices to a document
// generation and an exact story location. A story offset is never a PM range.
import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import type { DocRef } from '@shared/docxWriting'
import type { RevisionRange, StoryRevision } from '../editor/revisions'
import {
  coversStoryRecords,
  listRevisionEntries,
  validateSelector,
  type RevisionType,
} from './revision-ops'
import { check, digest } from './writing-range'

const areas = ['body', 'header', 'footer', 'footnote', 'endnote', 'textbox'] as const
type Area = (typeof areas)[number]
export type StoryKind = Exclude<Area, 'body'>
export type { StoryRevision } from '../editor/revisions'
export interface RevisionBatch {
  body: RevisionRange[]
  stories: StoryRevision[]
  /** Only the unfiltered whole-document action may resolve unlisted records. */
  all: boolean
}
export interface ScopedRevision {
  id: string
  area: Area
  range: RevisionRange | StoryRevision
  kind: RevisionRange['kind']
  type: RevisionType
  author: string
  date?: string
  text: string
  change?: string
  blockIndex?: number
}
export interface RevisionSnapshot {
  ref: DocRef
  entries: ScopedRevision[]
}

const keys = new WeakMap<object, string>()
function key(value: Editor | Node) {
  let id = keys.get(value)
  if (!id) {
    id = crypto.randomUUID()
    keys.set(value, id)
  }
  return id
}
const index = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0
function validateStory(r: StoryRevision) {
  const s = r.story
  check(
    s && areas.includes(s.kind) && String(s.kind) !== 'body' && s.id?.trim() && s.partKey?.trim(),
    'STALE_RANGE',
  )
  check(
    s.record && r.author === s.record.author && r.date === s.record.date && typeof s.text === 'string',
    'STALE_RANGE',
  )
  check(
    index(s.para) &&
      s.runs?.length === 2 &&
      s.runs.every(index) &&
      (s.runs[0] < s.runs[1] || (s.type === 'pPrChange' && s.runs[0] === s.runs[1])),
    'STALE_RANGE',
  )
  if (s.cell) check(s.cell.length === 2 && s.cell.every(index), 'STALE_RANGE')
  if (s.kind === 'header' || s.kind === 'footer') {
    check(
      s.hf &&
        s.hf.kind === s.kind &&
        index(s.hf.section) &&
        ['default', 'first', 'even'].includes(s.hf.variant),
      'STALE_RANGE',
    )
  } else if (s.kind === 'textbox') {
    check(index(s.textbox?.pos) && index(s.textbox?.box), 'STALE_RANGE')
  } else check(s.noteId?.trim(), 'STALE_RANGE')
  check(
    s.type === r.kind ||
      (s.type === 'ins' && r.kind === 'moveTo') ||
      (s.type === 'del' && r.kind === 'moveFrom'),
    'STALE_RANGE',
  )
}
function storyType(r: StoryRevision): RevisionType {
  if (r.kind === 'moveTo' || r.kind === 'moveFrom') return 'move'
  if (r.kind === 'ins') return 'insertion'
  if (r.kind === 'del') return 'deletion'
  return 'formatting'
}
function enumerate(editor: Editor, ref: DocRef, stories: readonly StoryRevision[]) {
  check(
    !editor.isDestroyed && ref?.docId && ref.workspaceId && Array.isArray(stories),
    'WRONG_DOCUMENT',
  )
  const doc = editor.state.doc
  const scope = digest([
    key(editor),
    key(doc),
    ref,
    stories.map((r) => [r.story.partKey, r.story.reviewSource]),
  ])
  const entries: ScopedRevision[] = listRevisionEntries(doc).map((e) => {
    const { kind, author, date, from, to, type, blockIndex, text, change } = e
    const range = { from, to, kind, author, ...(date ? { date } : {}) }
    return {
      id: 'body:' + digest([scope, range, text]),
      area: 'body',
      range,
      kind,
      author,
      date,
      type,
      blockIndex,
      text,
      change,
    }
  })
  const sites = new Set<string>()
  for (const range of stories) {
    validateStory(range)
    const { story, author, kind, date } = range
    const site = digest([story.kind, story.partKey, story.para, story.cell, story.runs, story.type])
    check(!sites.has(site), 'STALE_RANGE')
    sites.add(site)
    entries.push({
      id: story.kind + ':' + digest([scope, range]),
      area: story.kind,
      range,
      kind,
      author: author || 'unknown',
      date,
      type: storyType(range),
      text: story.text,
    })
  }
  check(new Set(entries.map((e) => e.id)).size === entries.length, 'STALE_RANGE')
  return entries
}
const snapshots = new WeakMap<RevisionSnapshot, string>()
export function snapshotRevisions(
  editor: Editor,
  ref: DocRef,
  stories: readonly StoryRevision[],
): RevisionSnapshot {
  const result = structuredClone({ ref, entries: enumerate(editor, ref, stories) })
  snapshots.set(result, digest(result))
  return result
}

/** Re-read every target. A stale or ambiguous ID aborts the complete batch. */
export function selectRevisionTargets(
  editor: Editor,
  ref: DocRef,
  stories: readonly StoryRevision[],
  snapshot: RevisionSnapshot,
  selector: Record<string, unknown>,
): RevisionBatch {
  check(
    snapshots.get(snapshot) === digest(snapshot) && digest(snapshot.ref) === digest(ref),
    'STALE_REVISION',
  )
  const live = enumerate(editor, ref, stories)
  check(digest(live) === digest(snapshot.entries), 'STALE_RANGE')
  // Re-parsing identical bytes creates a different set of XML record owners.
  // The absence of a source must never allow a partial whole-document action.
  check(
    stories.every((r) => typeof r.story.reviewSource === 'string' && r.story.reviewSource.trim()),
    'STALE_RANGE',
  )
  const { area, ...input } = selector
  if (area !== undefined) check(areas.some((a) => a === area))
  const all = selector.all === true
  if (all) check(Object.keys(selector).length === 1)
  const match = area !== undefined && !Object.keys(input).length ? {} : validateSelector(input)
  check(!('error' in match) && Object.keys(input).length === Object.keys(match).length)
  const ids = match.ids && new Set(match.ids)
  if (ids) check(ids.size > 0 && ids.size === match.ids!.length)
  const body: RevisionRange[] = [],
    selected: StoryRevision[] = []
  for (const e of live) {
    if (ids && !ids.has(e.id)) continue
    if (area !== undefined && area !== e.area) continue
    if (match.author !== undefined && match.author.toLowerCase() !== e.author.toLowerCase()) continue
    if (match.type !== undefined && match.type !== e.type) continue
    if (match.blockIndex !== undefined && match.blockIndex !== e.blockIndex) continue
    if (
      match.blockRange &&
      (e.blockIndex === undefined ||
        e.blockIndex < match.blockRange[0] ||
        e.blockIndex > match.blockRange[1])
    )
      continue
    if (match.before && !(e.date && Date.parse(e.date) < Date.parse(match.before))) continue
    if ('story' in e.range) {
      const loc = e.range.story
      check(loc.record.id?.trim(), 'STALE_RANGE')
      if (loc.hf) check(!['default', 'first', 'even'].includes(loc.partKey), 'STALE_RANGE')
      selected.push(e.range)
    } else body.push(e.range)
  }
  const count = body.length + selected.length
  check(count && (!ids || ids.size === count), 'STALE_RANGE')
  check(coversStoryRecords(stories, selected), 'STALE_RANGE')
  return { body, stories: selected, all }
}
