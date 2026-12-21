import type { Node as PmNode } from '@tiptap/pm/model'
import type {
  NoteInfo,
  SectionSettings,
  SectionInfo,
  Block,
  NoteProps,
  NoteKind,
} from '@genoffice/docx-engine'
import type { BlockBox, PageSlice, PageNoteItem } from './pagination-types'
import { pageAt } from './pagination-slices'
import { assignNoteNumbers, noteMarkText, type NoteRefSite } from './note-format'

/** Scans all runs where note references may appear: paragraph runs, table cells and nested tables */
export function blockNoteScanRuns(b: Block): NonNullable<Block['runs']> {
  const out: NonNullable<Block['runs']> = []
  if (b.runs) out.push(...b.runs)
  const walkTable = (table: NonNullable<Block['table']> | undefined): void => {
    for (const row of table?.rows ?? []) {
      for (const cell of row) {
        for (const p of cell.richParas ?? []) out.push(...p.runs)
        for (const nested of cell.nestedTables ?? []) walkTable(nested)
      }
    }
  }
  if (b.table) walkTable(b.table)
  return out
}

/** Rebuild only on a note-list change. Parsed runs predate an AI insertion or deletion. */
export function liveNoteRefs(doc?: PmNode) {
  const byBlock = new Map<number, string[]>()
  const byId = new Map<string, { num: number; fmt?: string; mark?: string }>()
  doc?.forEach((block) => {
    const ids: string[] = []
    block.descendants((node) => {
      if (node.type.name !== 'docNoteRef') return true
      const { kind, id, num, fmt, mark } = node.attrs
      const key = kind + ':' + id
      if (!byId.has(key)) byId.set(key, { num, fmt, mark })
      if (kind === 'footnote') ids.push(String(id))
      return false
    })
    // Protected blocks can keep the marks in XML, outside the live tree.
    if (ids.length && typeof block.attrs.docxIndex === 'number')
      byBlock.set(block.attrs.docxIndex, ids)
  })
  return {
    byId,
    marker(kind: NoteKind, id: string, no: number) {
      const ref = byId.get(kind + ':' + id)
      return ref?.mark ?? noteMarkText(kind, no, ref?.fmt)
    },
    footnotes(b: Block) {
      return (
        (b.docxIndex == null ? undefined : byBlock.get(b.docxIndex)) ??
        blockNoteScanRuns(b)
          .filter((r) => r.noteRef?.kind === 'footnote')
          .map((r) => r.noteRef!.id)
      )
    },
  }
}

export interface ResolvePageFootnotesOptions {
  live?: ReturnType<typeof liveNoteRefs>
  section?: SectionSettings
  sections?: SectionInfo[]
  docFootnoteProps?: NoteProps
  blockByDocxIndex?: Map<number, Block>
  noteRenderInfoOf?: (
    fn: NoteInfo | undefined,
    no: number,
    sec: SectionSettings,
    kind: NoteKind,
  ) => { height: number; lineHeightPx?: number; fontSizePt?: number; fontFamily?: string }
  fallbackNoteNo?: (id: string, index: number) => number
}

/**
 * Resolves footnotes to each physical page slice and applies Word-compatible
 * numbering rules, including `numRestart="eachPage"` per-page numbering restarts.
 */
export function resolvePageFootnotes(
  blocks: BlockBox[],
  slices: PageSlice[],
  footnotes: NoteInfo[],
  options: ResolvePageFootnotesOptions,
): PageNoteItem[][] {
  const out: PageNoteItem[][] = slices.map(() => [])
  if (slices.length === 0 || footnotes.length === 0 || !options.section) {
    return out
  }

  const {
    section,
    sections = [],
    docFootnoteProps,
    blockByDocxIndex = new Map(),
    noteRenderInfoOf,
    fallbackNoteNo,
  } = options

  const defaultNoOf = new Map(
    footnotes.map((f, i) => [f.id, fallbackNoteNo ? fallbackNoteNo(f.id, i) : i + 1]),
  )

  const live = options.live ?? liveNoteRefs()
  const seen = new Set<string>()
  const sites: NoteRefSite[] = []
  const rule = (index: number) => {
    const sec = sections[index]?.settings ?? section
    const props = { ...docFootnoteProps, ...sec.footnotePr }
    return {
      start: props.numStart ?? 1,
      restart: props.numRestart ?? ('continuous' as const),
      fmt: props.numFmt ?? 'decimal',
    }
  }
  for (const b of blocks) {
    const pb = b.docxIndex === undefined ? undefined : blockByDocxIndex.get(b.docxIndex)
    // Unsaved paragraphs have no docxIndex yet. Use their own live DOM marks.
    const ids = pb
      ? live.footnotes(pb)
      : Array.from(
          b.el?.querySelectorAll<HTMLElement>('[data-note-kind="footnote"][data-note-ref]') ?? [],
          (el) => el.dataset.noteRef!,
        )
    if (ids.length === 0) continue

    const blockPage = Math.max(0, pageAt(slices, b.top + 0.5) - 1)
    const index = b.docxIndex
    const sectionIndex =
      index === undefined
        ? (b.section ?? 0)
        : Math.max(
            0,
            sections.findIndex((s) => index >= s.firstBlockIndex && index <= s.lastBlockIndex),
          )
    const sec = sections[sectionIndex]?.settings ?? section

    for (let ri = 0; ri < ids.length; ri++) {
      const id = ids[ri]
      const fn = footnotes.find((f) => f.id === id)
      if (!fn || seen.has(id)) continue

      const band = b.noteBands?.length === ids.length ? b.noteBands[ri] : undefined
      const page = band
        ? Math.max(0, pageAt(slices, b.top + (b.spaceBeforePx ?? 0) + band.offset + 0.5) - 1)
        : blockPage

      if (page >= slices.length) continue

      seen.add(id)
      if (live.byId.get('footnote:' + id)?.mark == null)
        sites.push({ id, page, section: sectionIndex })
      const initialNo = live.byId.get('footnote:' + id)?.num ?? defaultNoOf.get(id) ?? ri + 1
      const info = noteRenderInfoOf ? noteRenderInfoOf(fn, initialNo, sec, 'footnote') : undefined

      out[page]?.push({
        no: initialNo,
        ...(options.live ? { marker: live.marker('footnote', id, initialNo) } : {}),
        id,
        text: fn.text,
        ...(fn.richParas ? { richParas: fn.richParas } : {}),
        ...(fn.noRefMark ? { noRefMark: true as const } : {}),
        height: info?.height ?? 20,
        ...(info?.lineHeightPx ? { lineHeightPx: info.lineHeightPx } : {}),
        ...(info?.fontSizePt ? { fontSizePt: info.fontSizePt } : {}),
        ...(info?.fontFamily ? { fontFamily: info.fontFamily } : {}),
      })
    }
  }

  // A continuous section break can share a page with another section. Count
  // by the section of the actual reference, not the section of the page top.
  if (sites.some((site) => rule(site.section).restart === 'eachPage')) {
    const shown = assignNoteNumbers(sites, rule)
    const bySite = new Map(sites.map((site) => [site.id, site]))
    for (const items of out) {
      for (const item of items) {
        const assigned = shown.get(item.id)
        if (!assigned || assigned.num === item.no) continue
        item.no = assigned.num
        if (options.live) item.marker = live.marker('footnote', item.id, item.no)
        if (noteRenderInfoOf) {
          const sec = sections[bySite.get(item.id)!.section]?.settings ?? section
          const fn = footnotes.find((f) => f.id === item.id)
          const info = noteRenderInfoOf(fn, item.no, sec, 'footnote')
          item.height = info.height
          if (info.lineHeightPx) item.lineHeightPx = info.lineHeightPx
          if (info.fontSizePt) item.fontSizePt = info.fontSizePt
          if (info.fontFamily) item.fontFamily = info.fontFamily
        }
      }
    }
  }

  return out
}

/**
 * Synchronizes body text superscript note reference markers (<sup class="doc-note-ref">)
 * with the page-calculated note numbers so in-body marks match the page bottom numbering.
 */
export function syncNoteRefSupDisplay(
  rootEl: { querySelectorAll: (selector: string) => Iterable<any> },
  pageNotes: PageNoteItem[][],
): void {
  const noteNoById = new Map<string, number>()
  for (const items of pageNotes) {
    for (const item of items) {
      noteNoById.set(item.id, item.no)
    }
  }

  const sups = rootEl.querySelectorAll('sup[data-note-ref], [data-note-ref]')
  for (const sup of sups) {
    // The two parts have independent id spaces. A footnote must never
    // overwrite an endnote with the same numeric id.
    if (sup.dataset?.noteKind === 'endnote' || sup.dataset?.noteCustom === '1') continue
    const refId = sup.dataset?.noteRef
    if (!refId || !noteNoById.has(refId)) continue
    const targetNo = noteNoById.get(refId)!
    const displayMark = noteMarkText('footnote', targetNo, sup.dataset?.noteFmt)
    if (sup.textContent !== displayMark) sup.textContent = displayMark
    if (sup.dataset) {
      sup.dataset.pageNoteNo = String(targetNo)
    }
  }
}
