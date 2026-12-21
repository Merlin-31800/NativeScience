// Derived from GenOffice Docs 0688a850 (Copyright 2026 Mainfunc, Inc., Apache-2.0).
// Modified for Native Science DW-001. See third-party/GenOffice-0688a850/CHANGES.md.
/**
 * The ribbon's tab row never wraps a label: a narrow window used to squeeze
 * each tab until its words stood one glyph per line. Instead the row gives way
 * in steps, the way Office and Pages keep a tab strip on one line: first the
 * tabs' padding tightens, then the AutoSave caption leaves (the switch stays),
 * and then whole tabs move into a "more" menu at the row's end, least used
 * first. Home and the tab showing always stay on the row.
 *
 * Like ribbon-fit, each pass starts from a clean slate and stops at the first
 * step that fits, so the outcome is a pure function of the row's width.
 */

/** row attribute: 1 = tighter tab padding, 2 = also no AutoSave caption */
export const SQUEEZE = 'data-squeeze'
/** row attribute present while at least one tab is in the more menu */
export const OVERFLOW = 'data-tab-overflow'
/** tab attribute: this tab is in the more menu */
export const TAB_OUT = 'data-tab-out'

/** Word's least used tabs leave first; contextual tabs only after all of these */
const LEAVE_ORDER = [
  'zotero',
  'mailings',
  'references',
  'draw',
  'design',
  'layout',
  'review',
  'view',
  'insert',
]

/**
 * The tabs that may move into the more menu, in the order they go: the regular
 * tabs by LEAVE_ORDER, then contextual ones from the right. Home and the active
 * tab never leave.
 */
export function tabLeaveOrder(tabs: string[], active: string): string[] {
  const movable = tabs.filter((name) => name !== 'home' && name !== active)
  const ranked = LEAVE_ORDER.filter((name) => movable.includes(name))
  const rest = movable.filter((name) => !LEAVE_ORDER.includes(name)).reverse()
  return [...ranked, ...rest]
}

/** the room the row's in-flow items take, margins and gaps included */
function rowNeed(row: HTMLElement): number {
  const style = getComputedStyle(row)
  const gap = parseFloat(style.columnGap) || 0
  let need = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
  let items = 0
  for (const child of row.children) {
    if (!(child instanceof HTMLElement) || child.classList.contains('ribbon-tabs-spacer')) continue
    const cs = getComputedStyle(child)
    if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') continue
    need +=
      child.getBoundingClientRect().width +
      (parseFloat(cs.marginLeft) || 0) +
      (parseFloat(cs.marginRight) || 0)
    items++
  }
  return need + gap * Math.max(0, items - 1)
}

/**
 * Fit the row and return the tabs now in the more menu (row order). `tabs` is
 * the row's tab names in order; each tab button carries `data-tab="<name>"`.
 */
export function fitTabRow(row: HTMLElement, tabs: string[], active: string): string[] {
  const tabEl = (name: string) => row.querySelector<HTMLElement>(`[data-tab="${name}"]`)
  row.removeAttribute(SQUEEZE)
  row.removeAttribute(OVERFLOW)
  for (const name of tabs) tabEl(name)?.removeAttribute(TAB_OUT)
  // rounding slack: a 0.5px overshoot is not worth a step
  const fits = () => rowNeed(row) <= row.clientWidth + 0.5
  if (fits()) return []
  row.setAttribute(SQUEEZE, '1')
  if (fits()) return []
  row.setAttribute(SQUEEZE, '2')
  if (fits()) return []
  const out = new Set<string>()
  for (const name of tabLeaveOrder(tabs, active)) {
    const el = tabEl(name)
    if (!el) continue
    el.setAttribute(TAB_OUT, '')
    row.setAttribute(OVERFLOW, '')
    out.add(name)
    if (fits()) break
  }
  return tabs.filter((name) => out.has(name))
}

// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
// Integrated into Native Science DW-001. See third-party/GenOffice-0688a850/CHANGES.md.
/**
 * A big button's caption keeps one line while it is short (Pages/Keynote
 * style); past ONE_LINE_CAP it breaks over two lines and the button is made
 * as narrow as the wider line (Word style), so long German/French labels fold
 * instead of stretching their button wide and hollow. CSS can wrap at a width
 * but cannot find that width, so it is measured here and handed over as the
 * caption's max-width.
 */

/** widest one-line caption, in px: ~5 CJK glyphs at the 11px caption size */
const ONE_LINE_CAP = 55

const HAN_OR_KANA = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/

/**
 * Captions that stay on one line whatever their width. CJK scripts do not
 * put spaces between words, so a space in such a caption only sets off
 * a Latin token (the "AI" in front of a feature name) and breaking there
 * strands the token on a line of its own. The product name is never broken
 * either, so it reads the same as on the Sheets and Slides ribbons, whose
 * captions never wrap.
 */
export function keepsOneLine(caption: string): boolean {
  return caption === 'Genspark AI' || HAN_OR_KANA.test(caption)
}

/** the narrowest width that still fits the words on two lines */
export function twoLineWidth(words: number[], space: number): number {
  let best = Infinity
  for (let cut = 1; cut < words.length; cut += 1) {
    const line = (part: number[]) => part.reduce((sum, w) => sum + w, 0) + space * (part.length - 1)
    best = Math.min(best, Math.max(line(words.slice(0, cut)), line(words.slice(cut))))
  }
  return best
}

/** the caption's wrap width, or null when the whole caption fits the one-line cap */
export function captionWrapWidth(words: number[], space: number, cap: number): number | null {
  const oneLine = words.reduce((sum, w) => sum + w, 0) + space * (words.length - 1)
  return oneLine <= cap ? null : twoLineWidth(words, space)
}

/** 0 = fits on one line */
const widths = new Map<string, number>()
let pen: CanvasRenderingContext2D | null = null

const BIG_CAPTION = '.rb-big > span:not(.rb-big-icon)'

export function wrapBigCaptions(root: HTMLElement, captions = BIG_CAPTION): void {
  // nothing is laid out (a hidden ribbon, a test DOM): there is nothing to measure against
  const laidOut = root.offsetWidth > 0
  for (const caption of root.querySelectorAll<HTMLElement>(captions)) {
    const text = (caption.textContent ?? '').trim()
    const words = text.split(/\s+/)
    let next = ''
    if (words.length >= 2 && !keepsOneLine(text)) {
      if (!laidOut) continue
      const font = getComputedStyle(caption).font
      const key = `${font}|${words.join(' ')}`
      let width = widths.get(key)
      if (width === undefined) {
        pen ??= document.createElement('canvas').getContext('2d')
        if (!pen) return
        pen.font = font
        const measure = (text: string) => pen!.measureText(text).width
        const wrap = captionWrapWidth(words.map(measure), measure(' '), ONE_LINE_CAP)
        width = wrap === null ? 0 : Math.ceil(wrap) + 1
        widths.set(key, width)
      }
      if (width > 0) next = `${width}px`
    }
    // this runs on every render: write only a change, so a settled ribbon is not laid out again
    if (caption.style.maxWidth !== next) caption.style.maxWidth = next
  }
}

// GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
// Integrated into Native Science DW-001. See third-party/GenOffice-0688a850/CHANGES.md.

/**
 * The ribbon stays usable in a narrow window by giving up captions, never
 * commands, in the same order as the Sheets ribbon:
 *
 * 1. Spacing goes first: the cells between groups shrink to their minimum (CSS,
 *    see .ribbon-sep), then the band goes tight (BAND_TIGHT): narrower icon
 *    buttons, gaps and paddings. Where everything fits it is never set.
 * 2. Small controls lose their captions. A row of buttons first folds into a
 *    stack of small captioned controls (`data-wide`), then a stack shows icons
 *    alone (`data-collapse`). The ranks on those attributes are Word's own
 *    table, one number space per tab; stacks without a rank go from the right,
 *    after the ranks below UNRANKED.
 * 3. The cells between groups squeeze to their narrowest (BAND_SNUG): the last
 *    room spacing can give before any big caption has to go.
 * 4. Big buttons lose their captions: `data-icon` on a button and `data-tight`
 *    on a group say which go first, then every group from the right. The
 *    stylesheet hides all big captions on the band as soon as the first one
 *    goes, so a band never mixes captioned and bare big buttons.
 *
 * A band that still does not fit scrolls sideways, with an arrow at the edge
 * that hides commands (@genoffice/ui RibbonEdgeScroll). No group folds into a
 * menu button and no control leaves the band.
 */

const WIDE = 'rb-col-wide'
const TIGHT = 'rb-col-tight'
const BIG_TIGHT = 'rb-big-tight'
const GROUP_TIGHT = 'rb-group-tight'
const BAND_TIGHT = 'rb-band-tight'
const BAND_SNUG = 'rb-band-snug'
const WIDE_CAPTION = `.${WIDE} .rb-small-label`
const UNRANKED = 1000
const fitted = new WeakMap<HTMLElement, string>()

export interface FitStep {
  el: HTMLElement
  to: 'stack' | 'icons' | 'icon' | 'tight'
}

/** the steps down the ladder in the order they are taken */
export function fitSteps(els: HTMLElement[]): FitStep[] {
  const rank = (value: string | undefined) => Number(value ?? UNRANKED)
  // every small caption goes before the first big one
  const phase = { stack: 0, icons: 0, icon: 1, tight: 1 }
  // at one rank: buttons to stacks, then captions to icons
  const weight = { stack: 0, icons: 1, icon: 1, tight: 1 }
  return els
    .flatMap((el, index): (FitStep & { index: number; at: number })[] => {
      const { wide, collapse, icon, tight } = el.dataset
      if (icon) return [{ el, to: 'icon', index, at: rank(icon) }]
      if (tight) return [{ el, to: 'tight', index, at: rank(tight) }]
      // a stack has to be a stack before it can lose its captions
      const icons = {
        el,
        to: 'icons' as const,
        index,
        at: Math.max(wide ? rank(wide) : -Infinity, rank(collapse)),
      }
      // one rank for both: Word takes these buttons straight to icons
      return wide && wide !== collapse
        ? [{ el, to: 'stack', index, at: rank(wide) }, icons]
        : [icons]
    })
    .sort(
      (a, b) =>
        phase[a.to] - phase[b.to] ||
        a.at - b.at ||
        weight[a.to] - weight[b.to] ||
        b.index - a.index,
    )
    .map(({ el, to }) => ({ el, to }))
}

const RANKED = '[data-icon], .ribbon-group[data-tight]'

export function fitRibbon(body: HTMLElement): void {
  // in document order, which is what "from the right" is counted in
  const rungs = [...body.querySelectorAll<HTMLElement>(`.rb-col, ${RANKED}`)].filter(
    (el) => el.matches(RANKED) || el.querySelector('.rb-small-label'),
  )
  const ranked = rungs.filter((el) => el.matches(RANKED))
  const stacks = rungs.filter((el) => !el.matches(RANKED))
  const groups = [...body.querySelectorAll<HTMLElement>('.ribbon-group')].filter((group) =>
    group.querySelector('.rb-big'),
  )
  // the compact ribbon has no captions to give up
  const compact = !!body.closest('.ribbon-compact')
  const state = `${body.clientWidth}|${compact}|${stacks.length}|${ranked.length}|${groups.length}|${body.textContent?.length}`
  if (fitted.get(body) === state) return
  fitted.set(body, state)
  const captions = (stack: HTMLElement) => stack.querySelectorAll<HTMLElement>('.rb-small-label')
  for (const stack of stacks) {
    stack.classList.remove(TIGHT)
    stack.classList.toggle(WIDE, !compact && !!stack.dataset.wide)
    if (compact) for (const caption of captions(stack)) caption.style.maxWidth = ''
  }
  for (const el of ranked) el.classList.remove(BIG_TIGHT, GROUP_TIGHT)
  for (const group of groups) group.classList.remove(GROUP_TIGHT)
  body.classList.remove(BAND_TIGHT, BAND_SNUG)
  if (compact) return
  wrapBigCaptions(body, WIDE_CAPTION)
  // spacing before captions: tight metrics often make room for every caption
  if (body.scrollWidth > body.clientWidth) body.classList.add(BAND_TIGHT)
  const fits = () => body.scrollWidth <= body.clientWidth
  for (const { el, to } of fitSteps(rungs)) {
    if (fits()) return
    // the first big caption about to go: spacing gives its last room first
    if ((to === 'icon' || to === 'tight') && !body.classList.contains(BAND_SNUG)) {
      body.classList.add(BAND_SNUG)
      if (fits()) return
    }
    if (to === 'icons') {
      el.classList.add(TIGHT)
      el.classList.remove(WIDE)
      for (const caption of captions(el)) caption.style.maxWidth = ''
    } else if (to === 'icon') el.classList.add(BIG_TIGHT)
    else if (to === 'tight') el.classList.add(GROUP_TIGHT)
    else {
      el.classList.remove(WIDE)
      for (const caption of captions(el)) caption.style.maxWidth = ''
    }
  }
  if (fits()) return
  body.classList.add(BAND_SNUG)
  // nothing left on the ladder: the big buttons still showing give up their captions, from the right
  for (const group of groups.reverse()) {
    if (fits()) return
    group.classList.add(GROUP_TIGHT)
  }
}

/** a style card and the gap after it */
const STYLE_CARD = 77
/** the opener at the end of the cards, and what separates it from them */
const STYLE_MORE = 18
const STRIP_GAP = 7
/** Word shows its Styles button rather than a card or two */
const MIN_CARDS = 3

/**
 * How many style cards fit in place of the Styles button without making the ribbon
 * scroll; null when the tab showing has no Styles group to measure.
 */
export function styleCardRoom(body: HTMLElement): number | null {
  const anchor = body.querySelector<HTMLElement>('.style-gallery-wrap')
  if (!anchor) return null
  if (
    body.closest('.ribbon-compact') ||
    body.querySelector(`.${TIGHT}, .${GROUP_TIGHT}, .${BIG_TIGHT}`)
  )
    return 0
  const last = [...body.querySelectorAll<HTMLElement>('.ribbon-group')].at(-1)
  if (!last) return 0
  // measured along the reading direction: in a right-to-left UI the groups run from the right
  const rtl = getComputedStyle(body).direction === 'rtl'
  const start = (el: Element) => {
    const box = el.getBoundingClientRect()
    return rtl ? -box.right : box.left
  }
  const end = (el: Element) => {
    const box = el.getBoundingClientRect()
    return rtl ? -box.left : box.right
  }
  // what the cards take is how far they push the Styles button: strip, margin and gap alike
  const strip = anchor.querySelector<HTMLElement>('.style-gallery-inline')
  const next = strip?.nextElementSibling
  const shown = strip && next ? start(next) - start(strip) : 0
  // the cards stand in for the Styles button, and only their narrow opener stays
  const button = anchor.querySelector<HTMLElement>('.rb-styles-gallery')
  const swapped =
    strip || !button ? 0 : button.getBoundingClientRect().width - STYLE_MORE - STRIP_GAP
  const padding = parseFloat(getComputedStyle(body).paddingInlineEnd) || 0
  // the cells between groups stretch into spare room and give it all back before
  // anything overflows, so what they have taken beyond their minimum is still free
  const stretch = [...body.querySelectorAll<HTMLElement>(':scope > .ribbon-sep')].reduce(
    (sum, sep) => {
      const least = parseFloat(getComputedStyle(sep).minWidth)
      return least > 0 ? sum + Math.max(0, sep.getBoundingClientRect().width - least) : sum
    },
    0,
  )
  const used = end(last) - start(body) + padding - shown - swapped - stretch
  const cards = Math.floor((body.clientWidth - used - 4) / STYLE_CARD)
  return cards < MIN_CARDS ? 0 : Math.min(8, cards)
}
