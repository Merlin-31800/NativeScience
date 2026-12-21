// GenOffice Docs 0688a850, Apache-2.0, Copyright 2026 Mainfunc, Inc.
// Adapted for unambiguous edits and byte-preserving round trips.
import { decodeEntities, EMU_PER_PX } from './parse-xml-text'
import { escapeXmlAttr } from './xml-utils'
import { unsafeRoundtrip } from './package-integrity'

// A tag or quoted attribute value may itself contain '>' or the word "descr".
const DOC_PR = /<wp:docPr\b(?:[^>"']|"[^"]*"|'[^']*')*>/g
const ATTR = /\s+([^\s="'<>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

function drawingDescription(xml: string) {
  const tags = xml.match(DOC_PR)
  if (tags?.length !== 1) return null
  const tag = tags[0]
  const attr = Array.from(tag.matchAll(ATTR)).find((a) => a[1] === 'descr')
  return { tag, attr, text: decodeEntities(attr?.[2] ?? attr?.[3] ?? '') }
}

/** Empty string for a drawing with no description, null for unsupported or ambiguous XML. */
export function runPictureAltOf(xml: string): string | null {
  return drawingDescription(xml)?.text ?? null
}

export function setDrawingAltText(xml: string, alt: string): string {
  const d = drawingDescription(xml)
  if (!d) unsafeRoundtrip('无法唯一定位图片替代文字')
  if (d.text === alt) return xml
  const { tag, attr } = d
  const start = attr?.index ?? tag.length - (tag.endsWith('/>') ? 2 : 1)
  const encoded = escapeXmlAttr(alt)
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;')
  const descr = alt ? ` descr="${encoded}"` : ''
  return xml.replace(
    tag,
    () => tag.slice(0, start) + descr + tag.slice(start + (attr?.[0].length ?? 0)),
  )
}

/** Parsing run extents rounds to CSS pixels. Don't quantize the original EMUs on unrelated edits. */
export function runPictureSizeChanged(xml: string, width: number, height: number): boolean {
  if (!(width > 0 && height > 0)) return false
  const extent = /<wp:extent\b[^>]*>/.exec(xml)?.[0]
  if (!extent) return false
  const cx = Number(/\scx="(\d+)"/.exec(extent)?.[1])
  const cy = Number(/\scy="(\d+)"/.exec(extent)?.[1])
  return Math.round(cx / EMU_PER_PX) !== width || Math.round(cy / EMU_PER_PX) !== height
}
