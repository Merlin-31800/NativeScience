// Adapted from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc. Apache-2.0.
/**
 * Page color (w:background) makes Word lay out one extra empty paragraph in
 * the default paragraph style after the header content of section 1 (every
 * variant) and of later sections inheriting it; never footers, never a section
 * with its own header part; a part-less section 1 gets an empty Header-style
 * line first and a part-less footer one empty Footer-style line. These lines
 * affect only the push-down measurement, never the editable or saved state.
 */
import {
  type SectionInfo,
  type DocDefaults,
  type HeaderFooter,
  type HfParagraph,
  type StyleDisplay,
  type StyleInfo,
} from '@genoffice/docx-engine'
import { hfParasOf } from './editor/hf-text'
import { mergeStyleBorders } from '@genoffice/docx-engine/parse-props'

export interface HfPhantomSpec {
  normal: HfParagraph
  headerLine: HfParagraph
  footerLine: HfParagraph
}

interface StyleSource {
  styles: Map<string, StyleInfo>
  docDefaults?: DocDefaults
}

function blankPara(d: StyleDisplay | undefined, dd: DocDefaults | undefined): HfParagraph {
  const line = d?.lineRule || d?.lineSpacing || d?.lineRawTwips ? d : dd
  const borderSides = d?.borderSides
  return {
    runs: [],
    ...(borderSides ? mergeStyleBorders(borderSides, undefined) : {}),
    align: 'left',
    // no size anywhere: Word's built-in default is 10pt
    emptyRunSizeHalfPoints: d?.sizeHalfPoints ?? dd?.sizeHalfPoints ?? 20,
    ...((d?.fontAscii ?? dd?.asciiFont ?? d?.font)
      ? { emptyRunFontFamily: d?.fontAscii ?? dd?.asciiFont ?? d?.font }
      : {}),
    ...(line?.lineRule ? { lineRule: line.lineRule } : {}),
    ...(line?.lineRawTwips ? { lineRawTwips: line.lineRawTwips } : {}),
    ...(line?.lineSpacing ? { lineSpacing: line.lineSpacing } : {}),
    spaceBefore: d?.spaceBeforeTwips ?? dd?.spaceBeforeTwips ?? 0,
    spaceAfter: d?.spaceAfterTwips ?? dd?.spaceAfterTwips ?? 0,
  }
}

/** the phantom paragraph (and the header line a part-less section 1 gets) from the document's styles */
export function hfPhantomSpec(parsed: StyleSource): HfPhantomSpec {
  let normal: StyleInfo | undefined
  let header: StyleInfo | undefined
  let footer: StyleInfo | undefined
  for (const s of parsed.styles.values()) {
    if (s.type !== 'paragraph') continue
    if (s.isDefault) normal = s
    else if (s.styleId === 'Header' || /^header$/i.test(s.name)) header = s
    else if (s.styleId === 'Footer' || /^footer$/i.test(s.name)) footer = s
  }
  const dd = parsed.docDefaults
  return {
    normal: blankPara(normal?.display, dd),
    headerLine: blankPara(header?.display ?? normal?.display, dd),
    footerLine: blankPara(footer?.display ?? normal?.display, dd),
  }
}

/** a part-less footer: Word lays out one empty Footer-style paragraph */
export function hfFooterLine(
  value: HeaderFooter | null,
  spec: HfPhantomSpec | null,
): HeaderFooter | null {
  if (!spec) return value
  return value ?? { text: '', paras: [spec.footerLine] }
}

/** `value` with the phantom paragraph appended (null = a section 1 without a header part) */
export function hfWithPhantom(value: HeaderFooter | null, spec: HfPhantomSpec): HeaderFooter {
  const paras = value ? hfParasOf(value) : [spec.headerLine]
  const flow = paras.filter((p) => !p.boxAnchored)
  const last = flow[flow.length - 1]
  const lastAfter = last && !last.cells ? (last.spaceAfter ?? 0) : 0
  // Word merges the header's after with Normal's before by max; the strip stacks them
  const spaceBefore = Math.max(0, (spec.normal.spaceBefore ?? 0) - lastAfter)
  return {
    ...(value ?? { text: '' }),
    paras: [...paras, { ...spec.normal, spaceBefore }],
  }
}

/** The root section and its linked variants get the extra line, later local parts do not. */
export function hfLayoutHeader(
  value: HeaderFooter | null,
  spec: HfPhantomSpec | null,
  sections: SectionInfo[] = [],
  index = 0,
  variant: 'default' | 'first' | 'even' = 'default',
): HeaderFooter | null {
  if (!spec) return value
  for (let i = index; i > 0; i--) {
    if (sections[i]?.headerRefs[variant]) return value
  }
  return hfWithPhantom(value, spec)
}
