// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
// Native Science DW-001. Read-only story navigation and versioned decisions.
// A story's run index is never a position in the body.
import type { DocRef } from '@shared/docxWriting'
import type { Editor } from '@tiptap/core'
import type { StoryRevision } from './revisions'

export function sameVersion(a: DocRef | null, b: DocRef | null): boolean {
  return !!a && !!b && a.docId === b.docId && a.workspaceId === b.workspaceId &&
    a.sessionId === b.sessionId && a.generation === b.generation && a.revision === b.revision &&
    a.sideRevision === b.sideRevision && a.diskHash === b.diskHash
}

/** Locate only unambiguous anchors. Keep the body selection and editing mode intact. */
export function revealStory(editor: Editor, target: StoryRevision, sections: number, edgeVariant: string) {
  const root = editor.view.dom.closest('.app')
  if (!root || editor.isDestroyed) return false
  const s = target.story
  let el: Element | null | undefined
  if (s.hf) {
    const {section, kind, variant} = s.hf
    const edge = kind === 'header' ? section === 0 : section === sections - 1
    const strip = edge && variant === edgeVariant
      ? root.querySelector('.page-hf-' + kind + ':not(.page-gap-hf)')
      : variant === 'default' ? root.querySelector('.page-gap-hf.page-hf-' + kind +
        '[data-section-index="' + section + '"]') : null
    el = strip?.querySelectorAll('.page-hf-para')[s.para]
    if (s.cell) el = el?.querySelectorAll('.page-hf-cell')[s.cell[0]]?.querySelectorAll('.page-hf-cell-para')[s.cell[1]]
    if (!s.text || !el?.textContent?.replace(/\s+/g,' ').includes(s.text)) return false
  } else if (s.noteId) {
    const node = editor.state.doc.nodeAt(target.from)
    if (node?.type.name !== 'docNoteRef' || node.attrs.id !== s.noteId || node.attrs.kind !== s.kind) return false
    el = editor.view.nodeDOM(target.from) as Element | null
  } else if (s.textbox) {
    const anchor = editor.view.nodeDOM(s.textbox.pos)
    if (anchor instanceof Element) el = anchor.querySelectorAll('.doc-textbox')[s.textbox.box]
    if (!s.text || !el?.textContent?.replace(/\s+/g,' ').includes(s.text)) return false
  }
  if (!(el instanceof HTMLElement) || !el.isConnected || !el.getClientRects().length) return false
  el.scrollIntoView({ block: 'center', inline: 'nearest' })
  el.animate([{outline:'2px solid Highlight'}, {outline:'2px solid transparent'}], {duration:1600})
  return true
}

import type { DocState, HfVariantsState } from '../doc-state'
import type { SectionInfo } from '@genoffice/docx-engine'

// The editor module also runs in Node. The renderer owns the file lease and
// the single dispatch. Inject them per command without importing renderer UI.
type WritingStoryState = {
  header: HeaderFooter | null
  footer: HeaderFooter | null
  headerDirty: boolean
  footerDirty: boolean
  hfVariants: HfVariantsState
  hfVariantsDirty: HfVariantKey[]
  sectionHfEdits: Record<string, HeaderFooter>
  footnotes: NoteInfo[]
  endnotes: NoteInfo[]
  notesDirty: boolean
}
type StoryContext = WritingStoryState & { editor: Editor | null; doc: DocState | null; sections: SectionInfo[] }
type StoryHost = StoryContext & {
  currentRef: () => DocRef | null
  commit: (ref: DocRef, patch: Partial<WritingStoryState>, tr: Transaction) => boolean
}
import { hfFromPart, type HfVariantKey } from '../doc-state'
import { collectStoryRevisions, planBodyRevisions } from './revisions'
import type { RevisionBatch } from '../ai/story-review'
import type { Transaction } from '@tiptap/pm/state'
type StoryLocation = StoryRevision['story']
type StoryRevisionType = StoryLocation['type']
type AnyRun = Run | NoteRun
type ScopeKey = { section: number; kind: 'header' | 'footer'; variant: 'default' | 'first' | 'even' }

function slot(c: StoryContext, hf: ScopeKey) {
  const { section, kind, variant } = hf
  const sec = c.sections[section]
  const part = sec && (kind === 'header' ? sec.headerRefs : sec.footerRefs)[variant]
  if (!part || !sec || !c.doc?.parsed.hfParts?.[part]) return null
  const key = sec.lastBlockIndex + ':' + kind + (variant === 'default' ? '' : ':' + variant)
  const final = section === c.sections.length - 1
  const name = (kind + (variant === 'first' ? 'First' : 'Even')) as HfVariantKey
  const pending = !final ? c.sectionHfEdits[key] :
    variant === 'default' ? (c[kind === 'header' ? 'headerDirty' : 'footerDirty'] ? c[kind] : null)
    : c.hfVariantsDirty.includes(name) ? c.hfVariants[name] : null
  return { key, name, final, part, pending, value: pending ?? hfFromPart(c.doc.parsed.hfParts[part]) }
}

/** WR owns enumeration. Supply the actual edited slot for each shared part. */
export function readStories(c: StoryContext): StoryRevision[] {
  if (!c.doc || !c.editor || c.editor.isDestroyed) return []
  const parsed = c.doc.parsed
  const hfParts = { ...parsed.hfParts }
  c.sections.forEach((_, section) => {
    for (const kind of ['header','footer'] as const)
      for (const variant of ['default','first','even'] as const) {
        const found = slot(c, { section, kind, variant })
        if (found?.pending) hfParts[found.part] = { ...hfParts[found.part], paras: found.pending.paras ?? [] }
      }
  })
  return collectStoryRevisions(c.editor.state.doc, { ...parsed, hfParts }, c.footnotes, c.endnotes)
}

export function commitStories(c: StoryHost, expected: DocRef, targets: StoryRevision[],
  mode: Mode, tr?: Transaction, turn?: string) {
  const ed = c.editor
  if (!ed || ed.isDestroyed || !ed.isEditable || !sameVersion(expected, c.currentRef()) ||
      !targets.length || (tr && tr.before !== ed.state.doc)) return false
  const all = readStories(c)
  const matches = new Set(targets.map(t => t.story.id))
  if (matches.size !== targets.length) return false
  for (const target of targets) {
    const t = target.story
    const found = all.filter(r => r.story.id === t.id)
    if (found.length !== 1 || !t.reviewSource || !t.record.id || JSON.stringify(found[0]) !== JSON.stringify(target)) return false
    // One XML id may cover several runs. Never include another unchecked location.
    if (all.some(r => r.story.kind === t.kind && r.story.partKey === t.partKey &&
      r.story.record.id === t.record.id && !matches.has(r.story.id))) return false
  }
  const patch: Partial<WritingStoryState> = {}
  const loc = targets.map(t => t.story)
  const plan = tr ?? ed.state.tr
  for (const kind of ['footnote','endnote'] as const) {
    const mine = loc.filter(t => t.kind === kind)
    if (!mine.length) continue
    const field = kind === 'footnote' ? 'footnotes' : 'endnotes'
    if (mine.some(t => !c[field].find(n => n.id === t.noteId)?.reviewSource)) return false
    patch[field] = resolveNotes(c[field], mine, mode)
    patch.notesDirty = true
  }
  for (const part of new Set(loc.filter(t => t.hf).map(t => t.partKey))) {
    const mine = loc.filter(t => t.hf && t.partKey === part)
    const hf = mine[0].hf!
    const own = slot(c, hf)
    if (!own?.value?.paras || own.part !== part ||
        mine.some(t => !own.value?.paras?.[t.para]?.reviewSource)) return false
    const next = resolveHfValue(own.value, mine, mode, !!own.pending)
    // Multiple explicit references to the same part are one decision. Reject
    // conflicting local edits rather than selecting one by section order.
    for (let section=0; section<c.sections.length; section++) {
      for (const variant of ['default','first','even'] as const) {
        const slotRef = slot(c, { section, variant, kind: hf.kind })
        if (!slotRef || slotRef.part !== part) continue
        if (slotRef.pending && JSON.stringify(slotRef.pending) !== JSON.stringify(own.value)) return false
        if (!slotRef.final) {
          patch.sectionHfEdits = { ...(patch.sectionHfEdits ?? c.sectionHfEdits), [slotRef.key]: next }
        } else if (variant === 'default') {
          patch[hf.kind] = next
          patch[hf.kind === 'header' ? 'headerDirty' : 'footerDirty'] = true
        } else {
          patch.hfVariants = { ...(patch.hfVariants ?? c.hfVariants), [slotRef.name]: next }
          patch.hfVariantsDirty = [...new Set([...(patch.hfVariantsDirty ?? c.hfVariantsDirty), slotRef.name])]
        }
      }
    }
  }
  for (const pos of new Set(loc.flatMap(t => t.textbox ? [t.textbox.pos] : []))) {
    const mapped = plan.mapping.mapResult(pos)
    const node = mapped.deleted ? null : plan.doc.nodeAt(mapped.pos)
    const boxes = node?.attrs.textboxes as TextboxDisplay[] | undefined
    const mine = loc.filter(t => t.textbox?.pos === pos)
    if (!node || !boxes || mine.some(t => !boxes[t.textbox!.box]?.reviewSource ||
        boxes[t.textbox!.box].reviewSource !== ed.state.doc.nodeAt(pos)?.attrs.textboxes?.[t.textbox!.box]?.reviewSource)) return false
    plan.setNodeMarkup(mapped.pos, undefined, { ...node.attrs, textboxes: resolveTextboxes(boxes, mine, mode) })
  }
  if (turn) plan.setMeta('writingTurnId', turn)
  return c.commit(expected, patch, plan)
}

export function commitBatch(c: StoryHost, targets: RevisionBatch, action: Mode, expected: DocRef, turn: string) {
  if (!c.editor || !turn || !sameVersion(expected, c.currentRef())) return 0
  const tr = targets.body.length ? planBodyRevisions(c.editor, targets.body, action) : undefined
  if (targets.body.length && !tr?.docChanged) return 0
  const ok = targets.stories.length ? commitStories(c, expected, targets.stories, action, tr, turn)
    : tr && c.commit(expected, {}, tr.setMeta('writingTurnId', turn))
  return ok ? targets.body.length + targets.stories.length : 0
}

import type {
  HeaderFooter,
  HfParagraph,
  NoteInfo,
  NoteRun,
  ParaFormat,
  RevisionResolution,
  Run,
  TextboxDisplay,
} from '@genoffice/docx-engine'
type ParaLike = Pick<HfParagraph, 'runs' | 'cells'> & {
  pPrChangeInfo?: { id?: string; author?: string; date?: string }
  pPrChangeOld?: ParaFormat
  pPrResolved?: 'accept' | 'reject'
}
type Mode = 'accept' | 'reject'

function resolveRun<T extends AnyRun>(run: T, types: Set<StoryRevisionType>, mode: Mode): T | null {
  let next: T = run
  const strip = (field: 'ins' | 'del' | 'rPrChange') => {
    const { [field]: _gone, ...rest } = next as Run
    next = rest as T
  }
  if (types.has('ins')) {
    if (mode === 'reject') return null
    strip('ins')
  }
  if (types.has('del')) {
    if (mode === 'accept') return null
    strip('del')
  }
  if (types.has('rPrChange') && (next as Run).rPrChange) {
    const old = (next as Run).rPrChange!.old
    strip('rPrChange')
    if (mode === 'reject' && old) {
      const restored = { ...(next as Run) } as Record<string, unknown>
      for (const key of ['bold', 'italic', 'underline', 'strike'] as const) {
        if (old[key]) restored[key] = true
        else delete restored[key]
      }
      for (const key of [
        'color',
        'sizeHalfPoints',
        'font',
        'fontAscii',
        'charSpacingTwips',
        'charScalePct',
        'highlight',
        'vertAlign',
        'styleId',
      ] as const) {
        if (old[key] !== undefined) restored[key] = old[key]
        else delete restored[key]
      }
      next = restored as unknown as T
    }
  }
  return next
}

/** the run list after the given revisions (all located in it) are accepted / rejected */
export function resolveRuns<T extends AnyRun>(
  runs: readonly T[],
  targets: readonly StoryLocation[],
  mode: Mode,
): T[] {
  const out: T[] = []
  runs.forEach((run, i) => {
    const types = new Set<StoryRevisionType>()
    for (const t of targets) if (i >= t.runs[0] && i < t.runs[1]) types.add(t.type)
    const next = types.size ? resolveRun(run, types, mode) : run
    if (next) out.push(next)
  })
  return out
}

/** structure keys of a textbox display paragraph: everything else came out of
 *  the pPr's modeled formatting, so a reject's restore may reset them */
const TXBX_STRUCTURE_KEYS = new Set([
  'reviewSource',
  'runs',
  'styleId',
  'listMarker',
  'cells',
  'row',
  'emptyRunSizeHalfPoints',
])

function resolvePara<P extends ParaLike>(
  para: P,
  targets: readonly StoryLocation[],
  mode: Mode,
): P {
  const direct = targets.filter((t) => !t.cell)
  let next: P = direct.length ? { ...para, runs: resolveRuns(para.runs, direct, mode) } : para
  // the paragraph-property revision: accept keeps the current formatting and
  // drops the record; reject restores the record's old formatting in the
  // model — modeled keys the old state doesn't carry fall back to unset
  // (the save-side patch swaps the whole pPr from the original bytes)
  if (para.pPrChangeInfo && direct.some((t) => t.type === 'pPrChange')) {
    const { pPrChangeInfo: _rec, pPrChangeOld: _old, ...rest } = next as Record<string, unknown>
    if (mode === 'reject' && para.pPrChangeOld) {
      const merged: Record<string, unknown> = { ...rest }
      for (const key of Object.keys(merged)) if (!TXBX_STRUCTURE_KEYS.has(key)) delete merged[key]
      Object.assign(merged, para.pPrChangeOld)
      next = { ...merged, pPrResolved: 'reject' } as P
    } else {
      next = { ...rest, pPrResolved: 'accept' } as P
    }
  }
  if (!para.cells || targets.every((t) => !t.cell)) return next
  return {
    ...next,
    cells: para.cells.map((cell, ci) => {
      const mine = targets.filter((t) => t.cell?.[0] === ci)
      if (!mine.length) return cell
      return {
        ...cell,
        rewrite: true as const,
        paras: cell.paras.map((runs, pi) =>
          resolveRuns(
            runs,
            mine.filter((t) => t.cell![1] === pi),
            mode,
          ),
        ),
      }
    }),
  }
}

/** how the save path replays the decision on the part bytes */
export function resolutionOf(
  targets: readonly StoryLocation[],
  mode: Mode,
  all = false,
): RevisionResolution[] {
  if (all) return [{ mode }]
  const ids = targets.map((t) => t.record.id).filter((id): id is string => !!id)
  const out: RevisionResolution[] = []
  if (ids.length) out.push({ mode, filter: { ids: [...new Set(ids)] } })
  if (ids.length !== targets.length) throw Error('STORY_REVIEW_UNAVAILABLE')
  return out
}

const noteText = (richParas: NoteRun[][]) =>
  richParas
    .map((runs) =>
      runs
        .filter((r) => !r.del)
        .map((r) => r.text)
        .join(''),
    )
    .join('\n')

export function resolveNotes(
  notes: readonly NoteInfo[],
  targets: readonly StoryLocation[],
  mode: Mode,
  all = false,
): NoteInfo[] {
  return notes.map((note) => {
    const mine = targets.filter((t) => t.noteId === note.id)
    if (!mine.length || !note.richParas) return note
    const richParas = note.richParas.map((runs, pi) =>
      resolveRuns(
        runs,
        mine.filter((t) => t.para === pi),
        mode,
      ),
    )
    return {
      ...note,
      richParas,
      text: noteText(richParas),
      revisionsResolved: [...(note.revisionsResolved ?? []), ...resolutionOf(mine, mode, all)],
    }
  })
}

/** `pending`: the value is already an unsaved edit (regenerates on save); else the part bytes are kept */
export function resolveHfValue(
  value: HeaderFooter,
  targets: readonly StoryLocation[],
  mode: Mode,
  pending: boolean,
  all = false,
): HeaderFooter {
  if (!value.paras) return value
  const paras = value.paras.map((para, pi) =>
    resolvePara(
      para,
      targets.filter((t) => t.para === pi),
      mode,
    ),
  )
  const text = paras
    .filter((p) => !p.cells)
    .map((p) => p.runs.map((r) => r.text).join(''))
    .join('')
  return {
    ...value,
    text,
    paras,
    revisionsResolved: [...(value.revisionsResolved ?? []), ...resolutionOf(targets, mode, all)],
    ...(!pending || value.keepContent ? { keepContent: true as const } : {}),
  }
}

export function resolveTextboxes(
  boxes: readonly TextboxDisplay[],
  targets: readonly StoryLocation[],
  mode: Mode,
): TextboxDisplay[] {
  return boxes.map((box, bi) => {
    const mine = targets.filter((t) => t.textbox?.box === bi)
    if (!mine.length) return box
    return {
      ...box,
      revisionsResolved: [...(box.revisionsResolved ?? []), ...resolutionOf(mine, mode, false)],
      paras: box.paras.map((para, pi) =>
        resolvePara(
          para,
          mine.filter((t) => t.para === pi),
          mode,
        ),
      ),
    }
  })
}
