/**
 * Word-style margin annotations, drawn as an absolute overlay on the page wrap
 * (same pattern as .page-cut-overlays: zero layout height, rebuilt after each
 * pagination remeasure, cleared wholesale).
 *
 * - Comment bubbles: one bubble per open thread in a markup column right of the
 *   paper, top-aligned to its anchor line, stacked downward on overlap, with a
 *   dashed leader from the anchor. The wrap gains `has-markup-area` +
 *   `--markup-w` so the column takes real width (screenshots/regression capture
 *   the wrap box); percentage-centered wrap overlays are re-centered in CSS.
 * - Revision bubbles (balloon mode): "Deleted:"/"Formatted:" balloons for
 *   tracked deletions and format changes, which leave the text flow in that
 *   mode (Word's All Markup balloons). Bubbles stack per page and overflow
 *   past a page bottom is dropped, like Word's overflow pane.
 * - Change bars: vertical segments in the left page margin covering every line
 *   that carries a tracked revision (Word's changed-line marks).
 */
import type { CommentInfo } from '@genoffice/docx-engine'
import type { EditorView } from '@tiptap/pm/view'
import type { Mark as PmMark, Node as PmNode } from '@tiptap/pm/model'
import { getLang, t } from '../i18n/locale'
// Native Science DW-001: use the same author and change-kind filters for bars and balloons.
import type { RevisionFilter } from './revisions'
import { addCardActions, collectDrafts, type MarginAction } from './margin-comment-actions'
import { revisionAuthorVars } from './rev-colors'

export const MARKUP_AREA_W = 260
const CARD_W = MARKUP_AREA_W - 28
const REV_AREA_W = 200
const BUBBLE_W = 168
const BUBBLE_ENTRY_X = 12
const COMMENT_ENTRY_X = 14
const BALLOON_ICON_X = 48
const BALLOON_ICON_W = 18
const BUBBLE_STACK_GAP = 6
const CHANGE_BAR_X = 24
const REV_TEXT_MAX = 220

const REV_SELECTOR =
  '.doc-ins, .doc-del, .has-move-from, .has-move-to, .has-rpr-change, .has-ppr-change'

const SVG_NS = 'http://www.w3.org/2000/svg'

type Seg = { top: number; bottom: number; author?: string }

function mergeSegs(segs: Seg[]): Seg[] {
  segs.sort((a, b) => a.top - b.top)
  const out: Seg[] = []
  for (const s of segs) {
    const last = out[out.length - 1]
    if (last && s.top <= last.bottom + 3) {
      last.bottom = Math.max(last.bottom, s.bottom)
      // Word TRK-03: a merged bar keeps the first revision's author color
      if (!last.author && s.author) last.author = s.author
    } else out.push({ ...s })
  }
  return out
}

function flashEls(targets: HTMLElement[]): void {
  targets[0]?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  for (const t of targets) {
    t.classList.remove('doc-comment-flash')
    void t.offsetWidth
    t.classList.add('doc-comment-flash')
  }
}

function flashAnchors(pm: HTMLElement, id: string): void {
  flashEls(
    [...pm.querySelectorAll<HTMLElement>('.doc-comment')].filter((s) =>
      (s.dataset.commentIds ?? '').split(' ').includes(id),
    ),
  )
}

export interface MarginThread {
  id?: string
  scope: number
  act?: (rootId: string, action: MarginAction) => boolean
}

// Card identity and glyph adapted from GenOffice Docs 0688a850, Apache-2.0.
/** stable avatar colour per author name, drawn from the revision ink cycle */
function authorInk(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  const palette = ['#b91c1c', '#1d4ed8', '#15803d', '#7e22ce', '#0e7490', '#c2410c', '#be185d', '#4d7c0f']
  const index = h % palette.length
  const key = index ? '--docs-paper-rev-ink-' + index : '--docs-paper-rev-ink'
  return 'var(' + key + ', ' + palette[index] + ')'
}

function authorInitials(c: Pick<CommentInfo, 'author' | 'initials'>): string {
  if (c.initials) return c.initials.slice(0, 2)
  const words = (c.author ?? '').trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const raw = words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[words.length - 1][0]
  return raw.toUpperCase()
}

function commentWhen(date: string | null | undefined): string {
  if (!date) return ''
  const ms = Date.parse(date)
  if (Number.isNaN(ms)) return ''
  const lang = getLang()
  const diffMin = Math.round((ms - Date.now()) / 60000)
  const abs = Math.abs(diffMin)
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
  if (abs < 1) return rtf.format(0, 'minute')
  if (abs < 60) return rtf.format(diffMin, 'minute')
  if (abs < 60 * 24) return rtf.format(Math.round(diffMin / 60), 'hour')
  if (abs < 60 * 24 * 7) return rtf.format(Math.round(diffMin / (60 * 24)), 'day')
  return new Date(ms).toLocaleDateString(lang)
}

function makeBalloonIcon(c: CommentInfo, on: boolean): HTMLElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `comment-balloon${on ? ' on' : ''}`
  btn.setAttribute('aria-pressed', on ? 'true' : 'false')
  btn.title = `${c.author}\n${c.text.split('\n')[0] ?? ''}`
  btn.dataset.commentId = c.id
  btn.innerHTML =
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M 2.99 3.91 h 10.01 v 6.83 h -5.46 L 4.81 13.46 v -2.73 h -1.82 z"/><path d="M 5.27 6.18 h 5.46 M 5.27 8.46 h 3.64"/></svg>'
  btn.setAttribute('aria-label', btn.title)
  return btn
}

function makeBubble(
  root: CommentInfo,
  replies: CommentInfo[],
  onJump: () => void,
  drafts: ReturnType<typeof collectDrafts>,
  restack: () => void,
  thread?: MarginThread,
): HTMLElement {
  const bubble = document.createElement('div')
  bubble.className = 'comment-bubble'
  bubble.dataset.commentId = root.id
  const addEntry = (c: CommentInfo, cls?: string) => {
    const entry = document.createElement('div')
    entry.className = cls ?? 'comment-entry'
    entry.dataset.entryId = c.id
    const author = document.createElement('div')
    author.className = 'comment-bubble-author'
    const name = c.author || t('appUnknownAuthor')
    author.textContent = name
    const text = document.createElement('div')
    text.className = 'comment-bubble-text'
    text.textContent = c.text
    const head = document.createElement('div')
    head.className = 'margin-comment-head'
    const avatar = document.createElement('span')
    avatar.className = 'comment-avatar'
    avatar.style.background = authorInk(name)
    avatar.textContent = authorInitials(c)
    const meta = document.createElement('span')
    meta.className = 'comment-meta'
    meta.appendChild(author)
    head.append(avatar, meta)
    if (c.date) {
      const date = new Date(c.date)
      if (Number.isFinite(date.getTime())) {
        const when = document.createElement('time')
        when.title = date.toLocaleString()
        when.textContent = commentWhen(c.date)
        meta.appendChild(when)
      }
    }
    entry.append(head, text)
    if (thread?.act) {
      const act = thread.act
      addCardActions({
        bubble, head, text, comment: c, root, replyCount: replies.length,
        act: action => bubble.isConnected && act(root.id, action), drafts, restack,
      })
    }
    bubble.appendChild(entry)
  }
  addEntry(root)
  for (const r of replies) addEntry(r, 'comment-bubble-reply')
  if (thread?.id === root.id) {
    bubble.classList.add('active')
    const reply = thread.act
    if (reply) {
      const input = document.createElement('input')
      input.className = 'comment-reply-input'
      input.dataset.scope = String(thread.scope)
      input.placeholder = t('appReplyPlaceholder')
      input.setAttribute('aria-label', t('appReply'))
      input.addEventListener('click', (e) => e.stopPropagation())
      input.addEventListener('keydown', (e) => {
        e.stopPropagation()
        if (e.isComposing || e.keyCode === 229) return
        if (e.key === 'Escape') input.blur()
        if (e.key !== 'Enter' || e.shiftKey) return
        e.preventDefault()
        const text = input.value.trim()
        if (text && input.isConnected && reply(root.id, { type: 'reply', text })) input.value = ''
      })
      bubble.appendChild(input)
    }
  }
  bubble.addEventListener('click', onJump)
  return bubble
}

function makeRevBubble(kind: 'del' | 'fmt', text: string, author: string): HTMLElement {
  const bubble = document.createElement('div')
  bubble.className = `comment-bubble rev-bubble rev-bubble-${kind}`
  // Word TRK-03: the author's color drives the border and label (light/dark twins)
  bubble.setAttribute('style', revisionAuthorVars(author))
  const label = document.createElement('span')
  label.className = 'rev-bubble-label'
  label.textContent = `${t(kind === 'del' ? 'editorRevDeleted' : 'editorRevFormatted')}: `
  const body = document.createElement('span')
  body.className = 'rev-bubble-text'
  body.textContent = text.length > REV_TEXT_MAX ? `${text.slice(0, REV_TEXT_MAX)}…` : text
  bubble.append(label, body)
  if (author) bubble.title = author
  return bubble
}

/** "Formatted:" balloon text: the changed run props' new values (Word describes what the run became) */
function fmtDesc(old: Record<string, unknown>, marks: readonly PmMark[]): string {
  const ts = marks.find((m) => m.type.name === 'docTextStyle')
  const bold = marks.some((m) => m.type.name === 'bold')
  const italic = marks.some((m) => m.type.name === 'italic')
  const parts: string[] = []
  const fontBits: string[] = []
  const newFont = (ts?.attrs.fontAscii ?? ts?.attrs.font) as string | null | undefined
  const oldFont = (old.fontAscii ?? old.font) as string | undefined
  if (newFont && newFont !== oldFont) fontBits.push(newFont)
  const newSz = ts?.attrs.sizeHalfPoints as number | null | undefined
  if (newSz && newSz !== old.sizeHalfPoints) fontBits.push(`${newSz / 2} pt`)
  if (fontBits.length > 0) parts.push(`${t('editorRevFont')}: ${fontBits.join(', ')}`)
  if (bold !== !!old.bold) parts.push(t(bold ? 'editorRevBold' : 'editorRevNotBold'))
  if (italic !== !!old.italic) parts.push(t(italic ? 'editorRevItalic' : 'editorRevNotItalic'))
  const newHl = (ts?.attrs.highlight as string | null | undefined) ?? null
  if (newHl !== (((old.highlight as string | undefined) ?? null) as string | null)) {
    parts.push(t('editorRevHighlight'))
  }
  return parts.join(', ') || t('editorFormatRevision')
}

export type RevItem = {
  kind: 'del' | 'fmt'
  from: number
  to: number
  text: string
  /** Word TRK-03: the change's author, for per-author balloon coloring */
  author: string
}

/** JSON string attr {author,date?,id?} → its author ('' when absent) */
function authorOfJsonAttr(value: unknown): string {
  if (typeof value !== 'string' || !value) return ''
  try {
    const parsed = JSON.parse(value) as { author?: unknown }
    return typeof parsed?.author === 'string' ? parsed.author : ''
  } catch {
    return ''
  }
}

/**
 * Tracked revisions that live in balloons, in document order, merged over
 * contiguous positions. A deleted paragraph mark bridges [end-1, end+1], so a
 * fully deleted paragraph chains with the next paragraph's leading deletion
 * into one balloon, matching Word's "XXX¶XXX¶" grouping.
 */
function visible(filter: RevisionFilter | undefined, format: boolean, author: string) {
  return !filter || ((format ? filter.format : filter.insDel) && !filter.hiddenAuthors.includes(author))
}

export function revGroupsOf(doc: PmNode, filter?: RevisionFilter): RevItem[] {
  const items: RevItem[] = []
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (node.attrs?.pPrChange) {
        items.push({
          kind: 'fmt',
          from: pos + 1,
          to: pos + 1,
          text: t('editorFormatRevision'),
          author: authorOfJsonAttr(node.attrs.pPrChange),
        })
      }
      if (node.attrs?.paraMarkDel) {
        const end = pos + node.nodeSize
        items.push({
          kind: 'del',
          from: end - 1,
          to: end + 1,
          text: '¶',
          author: authorOfJsonAttr(node.attrs.paraMarkDel),
        })
      }
      return true
    }
    if (!node.isText) return true
    if (node.marks.some((m) => m.type.name === 'del')) {
      items.push({
        kind: 'del',
        from: pos,
        to: pos + node.nodeSize,
        text: node.text ?? '',
        author: String(
          node.marks.find((m) => m.type.name === 'del')?.attrs.author ?? '',
        ),
      })
      return true
    }
    const rpr = node.marks.find((m) => m.type.name === 'rprChange')
    if (rpr) {
      items.push({
        kind: 'fmt',
        from: pos,
        to: pos + node.nodeSize,
        text: fmtDesc((rpr.attrs.old ?? {}) as Record<string, unknown>, node.marks),
        author: String(rpr.attrs.author ?? ''),
      })
    }
    return true
  })
  items.sort((a, b) => a.from - b.from || a.to - b.to)
  const groups: RevItem[] = []
  for (const it of items) {
    if (!visible(filter, it.kind === 'fmt', it.author)) continue
    const last = groups[groups.length - 1]
    if (
      last &&
      last.kind === it.kind && last.author === it.author &&
      it.from <= last.to &&
      (it.kind === 'del' || it.text === last.text)
    ) {
      last.to = Math.max(last.to, it.to)
      if (it.kind === 'del') last.text += it.text
    } else {
      groups.push({ ...it })
    }
  }
  return groups
}

export type AnchorPoint = { top: number; bottom: number; left: number }

/**
 * On-screen point for a hidden element: the end of the previous visible
 * sibling, else the first line of the nearest visible ancestor (a deletion
 * opening a paragraph anchors at that paragraph's start), walking up.
 */
export function visiblePointNear(el: HTMLElement | null, pm: HTMLElement): AnchorPoint | null {
  let cur: HTMLElement | null = el
  while (cur && cur !== pm) {
    for (
      let sib = cur.previousElementSibling as HTMLElement | null;
      sib;
      sib = sib.previousElementSibling as HTMLElement | null
    ) {
      const rects = sib.getClientRects()
      if (rects.length > 0) {
        const r = rects[rects.length - 1]
        return { top: r.top, bottom: r.bottom, left: r.right }
      }
    }
    const parent = cur.parentElement
    if (!parent || parent === pm) break
    const own = parent.getClientRects()
    if (own.length > 0) {
      const r = own[0]
      return { top: r.top, bottom: r.top + Math.min(r.height, 16), left: r.left }
    }
    cur = parent
  }
  return null
}

export function anchorPointFor(view: EditorView, pm: HTMLElement, pos: number): AnchorPoint | null {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.content.size))
  try {
    const c = view.coordsAtPos(clamped, -1)
    if (c && (c.top !== 0 || c.left !== 0 || c.bottom !== 0)) {
      return { top: c.top, bottom: c.bottom, left: c.left }
    }
  } catch {
    /* position renders inside hidden (balloon-collapsed) content */
  }
  try {
    const { node, offset } = view.domAtPos(clamped)
    const child = node.childNodes[offset] ?? node.childNodes[offset - 1] ?? node
    const el = (child instanceof HTMLElement ? child : child.parentElement) as HTMLElement | null
    return visiblePointNear(el, pm)
  } catch {
    return null
  }
}

/** Page bands (wrap coords) from the top-level page-gap widgets; one whole-doc band when absent. */
function pageBandsOf(pm: HTMLElement, wrapRect: DOMRect, wrapH: number, f: number): Seg[] {
  const gaps = [...pm.querySelectorAll<HTMLElement>('.page-gap:not(.page-gap-inline)')]
    .map((g) => g.getBoundingClientRect())
    .filter((r) => r.height > 0)
    .sort((a, b) => a.top - b.top)
  if (gaps.length === 0) return [{ top: 0, bottom: wrapH }]
  const bands: Seg[] = []
  let top = 0
  for (const g of gaps) {
    bands.push({ top, bottom: (g.top - wrapRect.top) / f })
    top = (g.bottom - wrapRect.top) / f
  }
  bands.push({ top, bottom: wrapH })
  return bands
}

export function clearMarginAnnotations(wrap: HTMLElement): void {
  wrap.querySelector(':scope > .page-margin-annotations')?.remove()
  wrap.classList.remove('has-markup-area')
}

/** parsed block subset for anchoring comments that never produced a text mark */
export interface AnchorBlock {
  type?: string
  docxIndex?: number | null
  originalXml?: string | null
}

export function syncMarginAnnotations(
  wrap: HTMLElement,
  pm: HTMLElement,
  comments: CommentInfo[],
  zoomFactor: number,
  blocks?: AnchorBlock[],
  view?: EditorView,
  /** Word CMT-05:List 视图隐藏边距批注气泡(仅保留修订红线/气泡),默认显示 */
  commentBubbles = true,
  filter?: RevisionFilter,
  thread?: MarginThread,
): void {
  const f = zoomFactor
  const wrapRect = wrap.getBoundingClientRect()
  const pmRect = pm.getBoundingClientRect()

  // change bars in All Markup and Simple Markup view (Word hides them in No Markup / Original)
  const segs: Seg[] = []
  const isSimple = !!wrap.closest('.rev-display-simple')
  if (!wrap.closest('.rev-display-none, .rev-display-original')) {
    for (const el of pm.querySelectorAll<HTMLElement>(REV_SELECTOR)) {
      const rects = el.getClientRects()
      // Word TRK-03: ins/del spans carry their author for the change-bar color
      const format = el.matches('.has-rpr-change, .has-ppr-change')
      const author = format ? el.dataset.rprAuthor ?? el.dataset.pprChangeAuthor ?? '' :
        el.dataset.insAuthor ?? el.dataset.delAuthor ?? authorOfJsonAttr(el.dataset.moveRevision)
      if (!visible(filter, format, author)) continue
      if (rects.length > 0) {
        for (const r of rects) {
          if (r.height > 0)
            segs.push({ top: (r.top - wrapRect.top) / f, bottom: (r.bottom - wrapRect.top) / f, author })
        }
      } else if (isSimple) {
        // In simple markup, deletions are hidden (display: none), but Word still draws a change bar
        // for the paragraph/block that contains the revision.
        const parent = (el.closest('p, .doc-para, tr, [data-idx]') ?? el.parentElement) as HTMLElement | null
        if (parent) {
          const pr = parent.getBoundingClientRect()
          if (pr.height > 0) {
            segs.push({ top: (pr.top - wrapRect.top) / f, bottom: (pr.bottom - wrapRect.top) / f })
          }
        }
      }
    }
  }
  const balloons = wrap.closest('[data-balloons]')?.getAttribute('data-balloons')
  const showIcons = balloons !== 'inline'

  // one bubble per open top-level thread that has an anchor range in the body
  // (CMT-05: suppressed entirely in List view — the comments pane is the list)
  const anchorOf = new Map<string, HTMLElement>()
  if (showIcons) {
    for (const span of pm.querySelectorAll<HTMLElement>('.doc-comment')) {
      for (const id of (span.dataset.commentIds ?? '').split(' ')) {
        if (id && !anchorOf.has(id)) anchorOf.set(id, span)
      }
    }
  }
  type Placed = {
    top: number
    y: number
    x: number
    /** comments always render; only revision balloons overflow-drop (Word's overflow pane) */
    sticky: boolean
    make: () => HTMLElement
  }
  const placed: Placed[] = []
  const icons: { comment: CommentInfo; top: number }[] = []
  const localThread = (c: CommentInfo, rect: DOMRect, blockAnchor: HTMLElement | null): Placed => ({
    sticky: true,
    top: (rect.top - wrapRect.top) / f,
    // leader start: end of the marked range, or start of the anchor paragraph's
    // first line for range-less comments (bare w:commentReference on an empty run)
    y: blockAnchor
      ? (rect.top - wrapRect.top) / f + Math.min(rect.height / f, 16)
      : (rect.bottom - wrapRect.top) / f - 1,
    x: ((blockAnchor ? rect.left : rect.right) - wrapRect.left) / f,
    make: () =>
      makeBubble(
        c,
        comments.filter((r) => r.parentId === c.id),
        // block-anchored threads have no .doc-comment span: flash the block itself
        blockAnchor ? () => flashEls([blockAnchor]) : () => flashAnchors(pm, c.id),
        edits, restack, thread,
      ),
  })
  const addThread = (c: CommentInfo, rect: DOMRect, block: HTMLElement | null) => {
    icons.push({ comment: c, top: (rect.top - wrapRect.top) / f })
    if (commentBubbles) placed.push(localThread(c, rect, block))
  }
  for (const c of comments) {
    if (!showIcons || c.parentId || c.done) continue
    const el = anchorOf.get(c.id)
    const rect = el ? [...el.getClientRects()].find((r) => r.height > 0) : undefined
    if (rect) {
      addThread(c, rect, null)
      continue
    }
    // no mark in the body: anchor to the block whose XML carries the reference
    const idRe = new RegExp(
      `<w:comment(?:Reference|RangeStart)\\b[^>]*w:id="${c.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`,
    )
    const block = blocks?.find(
      (b) => b.docxIndex != null && b.originalXml && idRe.test(b.originalXml),
    )
    const blockEl =
      block && (pm.querySelector(`[data-idx="${block.docxIndex}"]`) as HTMLElement | null)
    const blockRect = blockEl && [...blockEl.getClientRects()].find((r) => r.height > 0)
    if (blockEl && blockRect) addThread(c, blockRect, blockEl)
  }

  // revision balloons: only in balloon mode (print view, All Markup), where the
  // deleted text / format chips have left the flow
  if (view && (balloons === 'comments' || wrap.closest('.rev-balloon'))) {
    for (const g of revGroupsOf(view.state.doc, filter)) {
      if (balloons === 'comments' && g.kind !== 'fmt') continue
      const p = anchorPointFor(view, pm, g.from)
      if (!p) continue
      // hidden deletions have no rects for the bar pass above: mark their anchor
      // line (the sibling-fallback anchor is a point — give it one line of bar)
      if (g.kind === 'del') {
        const top = (p.top - wrapRect.top) / f
        segs.push({ top, bottom: Math.max((p.bottom - wrapRect.top) / f, top + 12), author: g.author })
      }
      placed.push({
        sticky: false,
        top: (p.top - wrapRect.top) / f,
        y: (p.bottom - wrapRect.top) / f - 1,
        x: (p.left - wrapRect.left) / f,
        make: () => makeRevBubble(g.kind, g.text, g.author),
      })
    }
  }
  placed.sort((a, b) => a.top - b.top)
  const bars = mergeSegs(segs)

  if (bars.length === 0 && placed.length === 0 && icons.length === 0) {
    clearMarginAnnotations(wrap)
    return
  }

  let layer = wrap.querySelector(':scope > .page-margin-annotations') as HTMLElement | null
  if (!layer) {
    layer = document.createElement('div')
    layer.className = 'page-margin-annotations'
    wrap.appendChild(layer)
  }
  // Reflow rebuilds the overlay. Preserve only this document and thread's draft.
  const previous = layer.querySelector<HTMLInputElement>('.comment-reply-input')
  const draft = previous && thread && previous.dataset.scope === String(thread.scope) &&
    previous.closest<HTMLElement>('.comment-bubble')?.dataset.commentId === thread.id
    ? { value: previous.value, from: previous.selectionStart, to: previous.selectionEnd,
        focused: previous === document.activeElement }
    : undefined
  const edits = collectDrafts(layer, thread?.scope)
  layer.textContent = ''

  wrap.classList.toggle('has-markup-area', placed.length > 0)
  const area = placed.some((item) => item.sticky) ? MARKUP_AREA_W : REV_AREA_W
  if (placed.length > 0) wrap.style.setProperty('--markup-w', `${area}px`)

  const barX = (pmRect.left - wrapRect.left) / f + CHANGE_BAR_X
  for (const b of bars) {
    const el = document.createElement('div')
    el.className = 'change-bar'
    el.title = isSimple ? t('ribbonRevDisplayAll') : t('ribbonRevDisplaySimple')
    // Word TRK-03: per-author bar color (no author → the default red via CSS)
    if (b.author) el.setAttribute('style', revisionAuthorVars(b.author))
    el.style.left = `${barX}px`
    el.style.top = `${b.top}px`
    el.style.height = `${b.bottom - b.top}px`
    el.addEventListener('click', (e) => {
      e.stopPropagation()
      window.dispatchEvent(new CustomEvent('nexus-word-toggle-rev-display'))
    })
    layer.appendChild(el)
  }

  const paperRight = (pmRect.right - wrapRect.left) / f
  const iconTops = new Map<string, number>()
  let prevIconBottom = -Infinity
  for (const { comment, top } of icons.sort((a, b) => a.top - b.top)) {
    const icon = makeBalloonIcon(comment, thread?.id === comment.id)
    const iconTop = Math.max(top, prevIconBottom + 2)
    icon.style.left = `${paperRight - BALLOON_ICON_X}px`
    icon.style.top = `${iconTop}px`
    layer.appendChild(icon)
    iconTops.set(comment.id, iconTop)
    prevIconBottom = iconTop + BALLOON_ICON_W
  }
  if (placed.length === 0) return
  const bubbleLeft = paperRight + BUBBLE_ENTRY_X
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'comment-leaders')
  layer.appendChild(svg)
  // stack per page band; a bubble that cannot start within its band is dropped
  // (Word routes those to the overflow pane)
  const bands = pageBandsOf(pm, wrapRect, wrapRect.height / f, f)
  const cards: { bubble: HTMLElement; path: SVGPathElement; p: Placed }[] = []
  for (const p of placed) {
    const bubble = p.make()
    bubble.style.left = `${p.sticky ? paperRight + COMMENT_ENTRY_X : bubbleLeft}px`
    bubble.style.width = `${p.sticky ? CARD_W : BUBBLE_W}px`
    layer.appendChild(bubble)
    if (draft && bubble.dataset.commentId === thread?.id) {
      const input = bubble.querySelector<HTMLInputElement>('.comment-reply-input')
      if (input) {
        input.value = draft.value
        if (draft.focused) input.focus({ preventScroll: true })
        input.setSelectionRange(draft.from, draft.to)
      }
    }
    const path = document.createElementNS(SVG_NS, 'path')
    svg.appendChild(path)
    cards.push({ bubble, path, p })
  }
  restack()
  edits.focus?.focus({ preventScroll: true })
  // The card event handlers outlive this pass. Release the detached DOM from the previous pass.
  edits.inputs.clear()
  edits.active = null
  edits.focus = undefined

  // Opening or cancelling an edit changes the height of this card and all subsequent positions.
  function restack(): void {
    let bandIdx = 0
    let prevBottom = -Infinity
    for (const { bubble, path, p } of cards) {
      while (bandIdx < bands.length - 1 && p.top >= bands[bandIdx + 1].top) {
        bandIdx++
        prevBottom = -Infinity
      }
      const top = Math.max(p.top, prevBottom + BUBBLE_STACK_GAP, bands[bandIdx].top)
      bubble.style.top = `${top}px`
      bubble.hidden = false
      if (!p.sticky && top + bubble.offsetHeight > bands[bandIdx].bottom && top > bands[bandIdx].top) {
        bubble.hidden = true
        path.removeAttribute('d')
        continue
      }
      prevBottom = top + bubble.offsetHeight
      if (p.sticky) {
        const iconTop = iconTops.get(bubble.dataset.commentId ?? '') ?? p.top
        path.setAttribute('class', 'comment-leader')
        path.setAttribute('d',
          `M ${paperRight - BALLOON_ICON_X + BALLOON_ICON_W} ${iconTop + BALLOON_ICON_W / 2} L ${paperRight + COMMENT_ENTRY_X} ${top + 9}`,
        )
        continue
      }
      path.setAttribute(
        'd',
        `M ${p.x} ${p.y} L ${paperRight + BUBBLE_ENTRY_X / 2} ${p.y} L ${bubbleLeft} ${top + 9}`,
      )
    }
  }
}
