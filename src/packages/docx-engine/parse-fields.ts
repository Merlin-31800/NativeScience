// Field-code display (PAGE, TOC, REF, ...) and TOC entry numbering.
import { inlineEqFieldResults } from './eq-field'
import { computeListMarkers, type ListItemRef } from './list-markers'
import { decodeEntities, lineTwipsOf, plainText } from './parse-xml-text'
import type { Block, FieldDisplay, NumberingDef, StyleInfo, TabStop } from './types'

/**
 * Display-only rendering hint for protected field paragraphs. The visible
 * field *result* (w:t runs; instruction text lives in w:instrText and is
 * excluded) is shown instead of a generic chip. Original XML still saves
 * byte-identical.
 */
/** TOC entry level: styleId "TOC1" (Word) / "TOC 1" (Pages) / "目录 1" (Chinese Word), or the style's
 *  name "toc 1" / "目录 1" when the styleId is opaque (html2docx exports numeric ids) */
export function tocLevelOf(styleId: string, styles?: Map<string, StyleInfo>): number | null {
  const styleName = styles?.get(styleId)?.name ?? ''

  // 1. Standard English: TOC 1..9 or TOC1..9
  const mEn =
    /^TOC ?([1-9])$/i.exec(styleId) ?? /^toc ?([1-9])$/i.exec(styleName)
  if (mEn) return parseInt(mEn[1], 10)

  // 2. Chinese Word & WPS: 目录 1..9, 目录1..9, 目录１..９, 目录一..九, 目次 1..9
  const mCn =
    /^(?:目录|目次)\s*([1-9１-９一二三四五六七八九])$/i.exec(styleId) ??
    /^(?:目录|目次)\s*([1-9１-９一二三四五六七八九])$/i.exec(styleName)
  if (mCn) {
    const cnMap: Record<string, number> = {
      '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
      '１': 1, '２': 2, '３': 3, '４': 4, '５': 5, '６': 6, '７': 7, '８': 8, '９': 9,
      '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9
    }
    return cnMap[mCn[1]] ?? 1
  }

  // Keep cached TOA lines protected until the entire field is updated.
  if (/^TOAHeading$/i.test(styleId) || /^toa heading$/i.test(styleName)) return 1
  if (/^TableofAuthorities$/i.test(styleId) || /^table of authorities$/i.test(styleName)) return 2

  // 3. Table of Figures / Charts: 图表目录, 图目录, 表目录
  if (
    /^(?:TableofFigures|FigureTOC|TableTOC|图表目录|图目录|表目录)$/i.test(styleId) ||
    /^(?:table of figures|图表目录|图目录|表目录)$/i.test(styleName)
  ) {
    return 1
  }

  return null
}

const TAB_LEADERS = ['none', 'dot', 'hyphen', 'underscore', 'heavy', 'middleDot'] as const

// Adapted from GenOffice Docs 0688a850 (Apache-2.0), Copyright 2026 Mainfunc, Inc.
function styleStopsOf(pPr: string, style?: StyleInfo, inheritedStops: TabStop[] = []): TabStop[] {
  const tabsXml = /<w:tabs>[\s\S]*?<\/w:tabs>/.exec(pPr)?.[0]
  const cleared = new Set<number>()
  if (tabsXml)
    for (const m of tabsXml.matchAll(/<w:tab\s[^>]*\/>/g)) {
      if (!/\sw:val=(?:"clear"|'clear')/.test(m[0])) continue
      const pos = Number(/\sw:pos=(?:"([^"]+)"|'([^']+)')/.exec(m[0])?.slice(1, 3).find(Boolean))
      if (Number.isFinite(pos)) cleared.add(pos)
    }
  return (style?.display?.tabStops ?? inheritedStops).filter((t) => !cleared.has(t.pos))
}

/** the page number's right tab stop: the last direct right stop (a stop without
 *  w:leader is a bare tab), else the style's (or inherited) unless cleared */
function tocRightTabOf(
  pPr: string,
  style?: StyleInfo,
  inheritedStops: TabStop[] = [],
): { leader: TabStop['leader']; pos?: number } | undefined {
  const tabsXml = /<w:tabs>[\s\S]*?<\/w:tabs>/.exec(pPr)?.[0]
  if (tabsXml) {
    const rights = Array.from(tabsXml.matchAll(/<w:tab\s[^>]*\/>/g), (m) => m[0]).filter((t) =>
      /\sw:val=(?:"right"|'right')/.test(t),
    )
    const last = rights[rights.length - 1]
    if (last) {
      const v = /\sw:leader=(?:"([^"]+)"|'([^']+)')/.exec(last)?.slice(1, 3).find(Boolean) ?? 'none'
      const pos = Number(/\sw:pos=(?:"([^"]+)"|'([^']+)')/.exec(last)?.slice(1, 3).find(Boolean))
      return {
        leader: (TAB_LEADERS as readonly string[]).includes(v) ? (v as TabStop['leader']) : 'none',
        ...(Number.isFinite(pos) && pos > 0 ? { pos } : {}),
      }
    }
  }
  const stop = styleStopsOf(pPr, style, inheritedStops)
    .filter((t) => t.val === 'right')
    .pop()
  if (stop)
    return {
      leader: stop.leader ?? 'none',
      ...(stop.pos > 0 && !stop.rel ? { pos: stop.pos } : {}),
    }
  // a cleared right stop leaves the tab on Word's default stops: no leader
  const cleared = (style?.display?.tabStops ?? inheritedStops).some((t) => t.val === 'right')
  return cleared ? { leader: 'none' } : undefined
}

/** position (twips, from the column edge) of the first left tab stop the outline number's
 *  tab jumps to: direct w:tabs, else the style's. Word starts the title there */
function tocNumTabOf(
  pPr: string,
  style?: StyleInfo,
  inheritedStops: TabStop[] = [],
): number | undefined {
  const tabsXml = /<w:tabs>[\s\S]*?<\/w:tabs>/.exec(pPr)?.[0]
  if (tabsXml) {
    for (const m of tabsXml.matchAll(/<w:tab\s[^>]*\/>/g)) {
      if (!/\sw:val=(?:"left"|'left')/.test(m[0])) continue
      const pos = Number(/\sw:pos=(?:"([^"]+)"|'([^']+)')/.exec(m[0])?.slice(1, 3).find(Boolean))
      if (Number.isFinite(pos) && pos > 0) return pos
    }
  }
  const stop = styleStopsOf(pPr, style, inheritedStops).find((t) => t.val === 'left' && t.pos > 0)
  return stop?.pos
}

/** direct face of a run for its script: eastAsia for CJK text, else ascii (hAnsi fallback) */
function leadingRunFont(rPr: string, text: string): string | undefined {
  const fonts = /<w:rFonts [^/>]*/.exec(rPr)?.[0]
  if (!fonts) return undefined
  const ea = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/.test(text)
    ? /w:eastAsia="([^"]+)"/.exec(fonts)?.[1]
    : undefined
  return ea ?? /w:ascii="([^"]+)"/.exec(fonts)?.[1] ?? /w:hAnsi="([^"]+)"/.exec(fonts)?.[1]
}

/** a w:del run wrapper with its content (not the self-closing paragraph-mark w:del in pPr/rPr) */
const DEL_WRAPPER_RE = /<w:del(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/w:del>/g

export function fieldDisplayOf(
  xml: string,
  styles?: Map<string, StyleInfo>,
): FieldDisplay | undefined {
  const styleId = /<w:pStyle w:val="([^"]+)"/.exec(xml)?.[1] ?? ''
  const tocLevel = tocLevelOf(styleId, styles)
  const hasTocAnchor = /<w:hyperlink\b[^>]*w:anchor="(?:\w*:)?_[Tt]oc/i.test(xml)
  const pPr = /<w:pPr>[\s\S]*?<\/w:pPr>/.exec(xml)?.[0] ?? ''
  const hasRightTabWithLeader =
    /<w:tabs>[\s\S]*?<w:tab[^>]*w:val="right"/i.test(pPr) &&
    /<w:tab\s*\/?>/.test(xml)

  if (tocLevel !== null || hasTocAnchor || hasRightTabWithLeader) {
    // TOC entry: title <tab with dot leader> page number. The page number
    // follows the LAST tab — entries like "1.1.<tab>Title<tab>7" put a leading
    // outline number at the first tab stop, not the page number.
    // tracked deletions leave the result: an entry whose every run is deleted
    // shows its deleted text struck through (and vanishes in balloon view)
    const live = xml.replace(DEL_WRAPPER_RE, '')
    const deleted = !/<w:t(?:\s|>)/.test(live) && /<w:delText(?:\s|>)/.test(xml)
    const segs: string[] = ['']
    // run-level tab is attribute-less CT_Empty, but LO/Google converters emit
    // it spaced (<w:tab />) or paired (<w:tab></w:tab>): match those too, while
    // still excluding tab-stop definitions (<w:tab w:val=…/> in w:tabs).
    const re =
      /<w:(?:t|delText)(?:\s[^>]*)?>([\s\S]*?)<[/]w:(?:t|delText)>|<w:tab\s*[/]>|<w:tab>\s*<[/]w:tab>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(deleted ? xml : live)) !== null) {
      if (m[1] === undefined) segs.push('')
      else segs[segs.length - 1] += m[1]
    }
    let right = segs.length > 1 ? segs.pop()! : ''
    // a short space-free first segment at its own tab stop is the outline
    // number; it renders in the num cell so the title stays clean for
    // heading matching (toc-refresh keys on `left`)
    let num: string | undefined
    if (segs.length > 1) {
      const first = decodeEntities(segs[0]).trim()
      if (/^\S{1,15}$/.test(first)) {
        num = first
        segs.shift()
      }
    }
    let left = segs
      .map((s) => decodeEntities(s).trim())
      .filter(Boolean)
      .join(' ')

    // If there was no tab split, but it's a TOC line ending with page numbers (e.g. "4.1 PTPA有效性分析....50" or "创新点概述 V")
    if (!right && left) {
      const pageMatch = /^(.*?)(?:[\s\.\u2026\u00b7_-]+|\t+)(\d+|[IVXLCDMivxlcdm]+)$/.exec(left)
      if (pageMatch) {
        left = pageMatch[1].trim()
        right = pageMatch[2].trim()
      }
    } else if (left) {
      // Strip any leftover manual dots from title: e.g. "4.1 PTPA有效性分析...." -> "4.1 PTPA有效性分析"
      left = left.replace(/[\.\u2026\u00b7_-]{2,}$/, '').trim()
    }

    // Infer level when styleId is missing:
    // 1. From dot-separated outline numbers: "2.1" -> 2, "2.2.1" -> 3, "2.2.1.1" -> 4
    // 2. From left tab stop positions: pos >= 1100 -> 3, pos >= 600 -> 2
    let effectiveLevel = tocLevel ?? 1
    if (tocLevel === null && left) {
      const numMatch = /^\s*(\d+(?:\.\d+)+)/.exec(left)
      if (numMatch) {
        const parts = numMatch[1].split('.').filter(Boolean)
        effectiveLevel = Math.min(parts.length, 4)
      } else {
        const leftTabPos = /<w:tab[^>]*w:val="left"[^>]*w:pos="(\d+)"/.exec(pPr)?.[1]
        if (leftTabPos) {
          const pos = parseInt(leftTabPos, 10)
          if (pos >= 1100) effectiveLevel = 3
          else if (pos >= 600) effectiveLevel = 2
        }
      }
    }

    const anchor = /<w:hyperlink [^>]*w:anchor="([^"]+)"/.exec(xml)?.[1]
    // direct pPr/run metrics: Word sizes TOC lines by them while the style
    // (html2docx exports) often carries nothing
    const style = styles?.get(styleId)
    const rightTab = tocRightTabOf(pPr, style)
    const leader = rightTab?.leader ?? 'dot'
    const numTab = num ? tocNumTabOf(pPr, style) : undefined
    const ind = /<w:ind\b[^>]*>/.exec(pPr)?.[0] ?? ''
    const directLeft = /\sw:(?:start|left)=["'](-?\d+)["']/.exec(ind)?.[1]
    const hanging = /\sw:hanging=["'](\d+)["']/.exec(ind)?.[1]
    const first = /\sw:firstLine=["'](-?\d+)["']/.exec(ind)?.[1]
    const leftIndent = directLeft != null ? Number(directLeft) : style?.display?.indentLeftTwips
    const firstLine = hanging != null ? -Number(hanging)
      : first != null ? Number(first) : (style?.display?.indentFirstLineTwips ?? 0)
    const spacingAttrs = /<w:spacing ([^/>]*)\/>/.exec(pPr)?.[1] ?? ''
    const line = lineTwipsOf(/w:line="([^"]+)"/.exec(spacingAttrs)?.[1])
    // OOXML defaults w:lineRule to auto when omitted
    const lineRule = (/w:lineRule="(auto|atLeast|exact)"/.exec(spacingAttrs)?.[1] ?? 'auto') as
      'auto' | 'atLeast' | 'exact'
    // font size from visible result runs only: field-machinery runs
    // (fldChar/instrText) often carry the target heading's size and would
    // inflate the whole line
    let sz = 0
    // face/weight of the leading visible run: Word draws the entry with the
    // result runs' rPr (a Times bold TOC under a Calibri body), the paragraph
    // style alone often says nothing
    let font: string | undefined
    let bold = false
    let runStyleId: string | undefined
    const runRe = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g
    let run: RegExpExecArray | null
    while ((run = runRe.exec(xml)) !== null) {
      if (!/<w:(?:t|delText)(?:\s|>)/.test(run[1]) || run[1].includes('<w:instrText')) continue
      const v = parseInt(/<w:sz w:val="(\d+)"/.exec(run[1])?.[1] ?? '', 10)
      if (v > sz) sz = v
      if (font === undefined) {
        const rPr = /<w:rPr>[\s\S]*?<\/w:rPr>/.exec(run[1])?.[0] ?? ''
        runStyleId = /<w:rStyle w:val="([^"]+)"/.exec(rPr)?.[1]
        const text = Array.from(
          run[1].matchAll(/<w:(?:t|delText)(?:\s[^>]*)?>([\s\S]*?)<\/w:(?:t|delText)>/g),
          (m) => m[1],
        ).join('')
        font = leadingRunFont(rPr, text) ?? ''
        bold = /<w:b(?:\s*\/>|\s(?![^>]*w:val="(?:0|false|none|off)")[^>]*\/>)/i.test(rPr)
      }
    }
    return {
      kind: 'tocLine',
      left,
      right: decodeEntities(right).trim(),
      level: effectiveLevel,
      ...(num ? { num } : {}),
      ...(anchor ? { anchor } : {}),
      ...(deleted ? { deleted } : {}),
      ...(deleted && /<w:del\b[^>]*\/>/.test(pPr) ? { markDeleted: true } : {}),
      ...(sz > 0 ? { szHalfPoints: sz } : {}),
      ...(font ? { fontFamily: font } : {}),
      ...(bold ? { bold } : {}),
      ...(runStyleId ? { runStyleId } : {}),
      leader,
      ...(rightTab?.pos ? { rightTabTwips: rightTab.pos } : {}),
      ...(leftIndent != null ? { indentLeftTwips: leftIndent } : {}),
      ...(firstLine ? { hangTwips: firstLine } : {}),
      ...(numTab ? { numTabTwips: Math.max(0, numTab - (leftIndent ?? 0) - firstLine) } : {}),
      ...(line > 0 && lineRule
        ? {
            lineRule,
            lineRawTwips: line,
            ...(lineRule === 'auto' ? { lineSpacing: Math.round((line / 240) * 100) / 100 } : {}),
          }
        : {}),
    }
  }
  xml = inlineEqFieldResults(xml)
  const visible = plainText(xml).trim()
  if (visible === '' && /<w:br\s[^>]*w:type="page"/.test(xml)) {
    return { kind: 'pageBreak' }
  }
  if (visible !== '') {
    // face/size of the visible result runs (same rule as tocLine): without
    // them the passthrough div inherits the document default and a SimSun
    // field paragraph mis-snaps to a double cell on a typed line grid
    // dominant size = the size covering the most text: a manual drop-cap letter
    // (one 48pt "L" before 10pt body) must not inflate the whole field's strut
    // (real_run2/47 rendered the entire paragraph at 48pt, 10 -> 17 pages)
    let font: string | undefined
    const szWeights = new Map<number, number>()
    const runRe = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g
    let run: RegExpExecArray | null
    while ((run = runRe.exec(xml)) !== null) {
      if (!/<w:t(?:\s|>)/.test(run[1]) || run[1].includes('<w:instrText')) continue
      const text = decodeEntities(
        Array.from(run[1].matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g), (m) => m[1]).join(''),
      )
      const v = parseInt(/<w:sz w:val="(\d+)"/.exec(run[1])?.[1] ?? '', 10)
      // unsized runs vote for the inherited default (key 0): one explicit
      // drop-cap letter must not out-vote a body of default-sized text
      const key = v > 0 ? v : 0
      szWeights.set(key, (szWeights.get(key) ?? 0) + Math.max(text.length, 1))
      if (!font) {
        const fonts = /<w:rFonts [^/>]*/.exec(run[1])?.[0] ?? ''
        font = /w:eastAsia="([^"]+)"/.exec(fonts)?.[1] ?? /w:ascii="([^"]+)"/.exec(fonts)?.[1]
      }
    }
    let sz = 0
    let szWeight = -1
    for (const [v, w] of szWeights) {
      if (w > szWeight || (w === szWeight && v > sz)) {
        sz = v
        szWeight = w
      }
    }
    // explicit paragraph alignment: the passthrough div would inherit the
    // document default (justify in CJK docs) and stretch short lines
    const pPr = /<w:pPr>[\s\S]*?<\/w:pPr>/.exec(xml)?.[0] ?? ''
    const jc = /<w:jc w:val="([^"]+)"/.exec(pPr)?.[1]
    const align =
      jc === 'left' || jc === 'start'
        ? 'left'
        : jc === 'right' || jc === 'end'
          ? 'right'
          : jc === 'center'
            ? 'center'
            : jc === 'both' || jc === 'distribute' || /kashida$|^thaiDistribute$/i.test(jc ?? '')
              ? 'justify'
              : undefined
    // explicit line spacing (same extraction as tocLine): the renderer must
    // not collapse a 1.5x field paragraph to single-spacing
    const spacingAttrs = /<w:spacing ([^/>]*)\/>/.exec(pPr)?.[1] ?? ''
    const line = lineTwipsOf(/w:line="([^"]+)"/.exec(spacingAttrs)?.[1])
    const lineRule = (/w:lineRule="(auto|atLeast|exact)"/.exec(spacingAttrs)?.[1] ?? 'auto') as
      'auto' | 'atLeast' | 'exact'
    return {
      kind: 'text',
      left: visible,
      ...(sz > 0 ? { szHalfPoints: sz } : {}),
      ...(font ? { fontFamily: font } : {}),
      ...(align ? { align } : {}),
      ...(line > 0 && lineRule
        ? {
            lineRule,
            lineRawTwips: line,
            ...(lineRule === 'auto' ? { lineSpacing: Math.round((line / 240) * 100) / 100 } : {}),
          }
        : {}),
    }
  }
  return undefined
}

/**
 * TOC entries carry their outline number ("1.", "1.1.") as w:numPr numbering
 * (Pages exports one numId per entry with startOverride restarts). The field
 * result is a display-only cache, so the marker is computed once at parse time
 * and stored on the tocLine FieldDisplay. Counters run document-wide in block
 * order, shared with editable list items (same abstractNum semantics).
 */
export function applyTocEntryNumbers(blocks: Block[], numbering: Map<string, NumberingDef>): void {
  if (numbering.size === 0) return
  const items: ListItemRef[] = []
  const tocAt = new Map<number, FieldDisplay>()
  for (const block of blocks) {
    if (block.list?.numId) {
      items.push({ numId: block.list.numId, ilvl: block.list.ilvl })
      continue
    }
    const fd = block.fieldDisplay
    if (block.type !== 'passthrough' || fd?.kind !== 'tocLine' || !block.originalXml) continue
    const numPr = /<w:numPr>[\s\S]*?<\/w:numPr>/.exec(block.originalXml)?.[0]
    if (!numPr) continue
    const numId = /<w:numId w:val="([^"]+)"/.exec(numPr)?.[1]
    if (!numId) continue
    const ilvl = parseInt(/<w:ilvl w:val="(\d+)"/.exec(numPr)?.[1] ?? '0', 10)
    tocAt.set(items.length, fd)
    items.push({ numId, ilvl })
  }
  if (tocAt.size === 0) return
  const markers = computeListMarkers(items, numbering)
  for (const [i, fd] of tocAt) {
    const marker = markers[i]
    // bullets make no sense in front of a TOC entry; only ordered markers show
    if (marker && !/^[•◦▪➢❖✓]$/.test(marker)) fd.num = marker
  }
}

/** Open fields after a paragraph's fldChars; an entry turns true past its separator. */
export function fieldStackAfter(xml: string, stack: readonly boolean[]): boolean[] {
  const next = [...stack]
  const re = /<w:fldChar\b[^>]*\bw:fldCharType=(?:"(begin|separate|end)"|'(begin|separate|end)')/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    const kind = m[1] ?? m[2]
    if (kind === 'begin') next.push(false)
    else if (kind === 'separate') {
      if (next.length > 0) next[next.length - 1] = true
    } else next.pop()
  }
  return next
}

/** Word hides a paragraph mark inside field code (begin..separate): the paragraphs join. */
export function markInsideFieldCode(stack: readonly boolean[]): boolean {
  return stack.length > 0 && !stack[stack.length - 1]
}

const FIELD_LABELS: Record<string, string> = {
  TOC: 'Auto TOC (updates when opened in Word)',
  PAGE: 'Page number field',
  NUMPAGES: 'Page count field',
  PAGEREF: 'Page reference field',
  REF: 'Cross-reference field',
  SEQ: 'Caption number field',
  HYPERLINK: 'Hyperlink field',
  DATE: 'Date field',
  TIME: 'Time field',
  INCLUDEPICTURE: 'Linked picture field',
  STYLEREF: 'Style reference field',
}

/** Human-readable label for a protected field paragraph, based on its field code. */
export function fieldLabel(xml: string): string {
  const instr =
    /<w:instrText[^>]*>([\s\S]*?)<\/w:instrText>/.exec(xml)?.[1] ??
    /<w:fldSimple[^>]*w:instr="([^"]*)"/.exec(xml)?.[1] ??
    ''
  const keyword = instr.trim().split(/\s+/)[0]?.toUpperCase() ?? ''
  if (keyword && FIELD_LABELS[keyword]) return FIELD_LABELS[keyword]
  if (keyword) return `Field (${keyword})`
  // No field code in this paragraph: it only closes a field started earlier
  // (e.g. the paragraph holding the TOC's fldChar end + page break).
  const hasEnd = xml.includes('fldCharType="end"') || xml.includes("fldCharType='end'")
  const hasBegin = xml.includes('fldCharType="begin"') || xml.includes("fldCharType='begin'")
  if (hasEnd && !hasBegin) {
    return xml.includes('w:type="page"') ? 'Field end marker + page break' : 'Field end marker'
  }
  return 'Field (TOC/page number/etc.)'
}
