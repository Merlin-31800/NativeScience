// GenOffice Docs (Apache-2.0), Copyright 2026 Mainfunc, Inc.
// Native Science DW-001. Adapted from previewFontSettings at 0688a850.
import type JSZip from 'jszip'
import { parseStyles } from './parse-styles'
import { mergeStyleXml, type StyleUpsert } from './style-upsert'
import type { ParsedDoc } from './types'
import { loadDocxZip } from './zip-load'

/** The editor and save path must apply the same patches in the same order. */
export async function mergedStylesXml(zip: JSZip, stylesPath: string, upserts: StyleUpsert[]) {
  const file = zip.file(stylesPath)
  let xml = file
    ? await file.async('string')
    : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"></w:styles>'
  for (const up of upserts) {
    const existing = new RegExp(
      `<w:style [^>]*w:styleId="${up.styleId.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}"[\\s\\S]*?</w:style>`,
    )
    const match = existing.exec(xml)
    const styleXml = mergeStyleXml(match?.[0] ?? null, up)
    xml = match
      ? xml.replace(existing, () => styleXml)
      : xml.replace('</w:styles>', `${styleXml}</w:styles>`)
  }
  return xml
}

/** Resolve inheritance without rewriting the editor document or its source package. */
export async function previewStyleDefinitions(parsed: ParsedDoc, upserts: StyleUpsert[]) {
  const zip = await loadDocxZip(parsed.internal.originalBytes)
  const path = 'word/styles.xml'
  zip.file(path, await mergedStylesXml(zip, path, upserts))
  const resolved = await parseStyles(zip, parsed.themeColors, parsed.themeFonts)
  if (upserts.some((up) => !resolved.styles.has(up.styleId))) throw new Error('STYLE_PREVIEW_FAILED')
  return resolved.styles
}
