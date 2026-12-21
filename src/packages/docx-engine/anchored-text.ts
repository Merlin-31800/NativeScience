// Native Science DW-001. Keep opaque XML in place when only aligned run text changed.
import { decodeEntities } from './parse-xml-text'
import { escapeXmlText } from './xml-utils'
import type { Run } from './types'

/** F9 may change a simple date field's cache. Allow that one text leaf
 * only when the actual field wrapper, instruction and old cache all match.
 * Locked, nested, tracked, and multi-run results take the protected path. */
function simpleDateCaches(xml: string): Map<number, string> {
  const found = new Map<number, string>()
  if (/<w:(?:fldChar|ins|del|sdt|moveFrom|moveTo)\b|\bw:fldLock\s*=\s*["'](?:1|true|on)["']/i.test(xml)) return found
  const fields = /<w:fldSimple\b([^<>]*)>([\s\S]*?)<\/w:fldSimple>/g
  for (const field of xml.matchAll(fields)) {
    const instr = /\bw:instr\s*=\s*(["'])(.*?)\1/.exec(field[1])?.[2]
    if (!instr || !/^\s*(?:DATE|TIME|CREATEDATE|SAVEDATE)\b/i.test(instr)) continue
    const singleResult =
      /^\s*<w:r(?:\s[^<>]*)?>\s*(?:<w:rPr>\s*(?:<w:\w+\b[^<>]*\/>\s*)*<\/w:rPr>\s*)?<w:t(?:\s[^<>]*)?>[^<]*<\/w:t>\s*<\/w:r>\s*$/
    if (!singleResult.test(field[2])) continue
    found.set(field.index + field[0].search(/<w:t\b/), decodeEntities(instr).trim())
  }
  return found
}

/** Match only the cache of a complete, unambiguous REF/PAGEREF. In particular,
 * never choose a run just because the neighbouring field shows the same text. */
function referenceCaches(xml: string): Map<number, string> {
  const found = new Map<number, string>()
  if (/<w:(?:ins|del|sdt|moveFrom|moveTo)\b|\bw:fldLock\s*=\s*["'](?:1|true|on)["']/i.test(xml)) return found
  const result = /^\s*<w:r(?:\s[^<>]*)?>\s*(?:<w:rPr>\s*(?:<w:\w+\b[^<>]*\/>\s*)*<\/w:rPr>\s*)?<w:t(?:\s[^<>]*)?>[^<]*<\/w:t>\s*<\/w:r>\s*$/
  const remember = (code: string, body: string, start: number) => {
    const instr = decodeEntities(code).trim()
    if (/^(?:REF|PAGEREF)\s/i.test(instr) && result.test(body)) {
      found.set(start + body.search(/<w:t\b/), instr)
    }
  }
  let begin: number | undefined, separate: number | undefined, code = ''
  for (const token of xml.matchAll(/<w:(?:fldSimple|fldChar)\b[^<>]*>/g)) {
    const tag = token[0]
    const after = token.index + tag.length
    if (tag.startsWith('<w:fldSimple')) {
      if (begin !== undefined) return new Map()
      const end = xml.indexOf('</w:fldSimple>', after)
      const instr = /\bw:instr\s*=\s*(["'])(.*?)\1/.exec(tag)?.[2]
      if (end < 0 || !instr || /<w:(?:fldSimple|fldChar)\b/.test(xml.slice(after, end))) return new Map()
      remember(instr, xml.slice(after, end), after)
      continue
    }
    const kind = /\bw:fldCharType\s*=\s*["'](\w+)["']/.exec(tag)?.[1]
    if (kind === 'begin' && begin === undefined) {
      begin = after
    } else if (kind === 'separate' && begin !== undefined && separate === undefined) {
      code = [...xml.slice(begin, token.index).matchAll(/<w:instrText\b[^<>]*>([^<]*)<\/w:instrText>/g)]
        .map((m) => m[1]).join('')
      const close = xml.indexOf('</w:r>', after)
      if (close < 0) return new Map()
      separate = close + '</w:r>'.length
    } else if (kind === 'end' && separate !== undefined) {
      const body = xml.slice(separate, token.index).replace(/<w:r(?:\s[^<>]*)?>\s*$/, '')
      remember(code, body, separate)
      begin = separate = undefined
    } else return new Map()
  }
  return begin === undefined ? found : new Map()
}

/** Caller must establish identical formatting and structure first. Never infer a
 * run by searching for the selected text. Atomic nodes have no editable w:t. */
export function patchAlignedText(xml: string, before: Run[], after: Run[]): string | null {
  if (before.length !== after.length || /<!--|<!\[CDATA\[|<w:txbxContent\b/.test(xml)) return null
  let index = 0
  const leaves: Array<[string, string, string?]> = []
  let cacheOffsets: Map<number, string> | undefined
  for (const [i, run] of before.entries()) {
    const next = after[i].text
    if (run.noteRef || run.image || run.math || run.sym || run.xeTerm !== undefined || run.del) {
      if (next !== run.text) return null
      continue
    }
    if (next !== run.text && ((run.refField && !run.refInstr) || run.ruby || run.zoteroFieldPart ||
        run.sdtCheckboxXml || /[\x00-\x1f\u2011\u00ad]/.test(next))) return null
    const instr = run.refInstr ?? run.instrField
    if (next !== run.text && instr) {
      if (instr !== (after[i].refInstr ?? after[i].instrField) || run.refField !== after[i].refField) return null
      cacheOffsets ??= new Map([...simpleDateCaches(xml), ...referenceCaches(xml)])
      if (!cacheOffsets.size) return null
    }
    leaves.push([run.text, next, instr?.trim()])
  }
  let valid = true
  const result = xml.replace(/(<w:t(?:\s[^<>]*?)?>)([^<]*)<\/w:t>/g, (raw, tag: string, text: string, offset: number) => {
    const pair = leaves[index++]
    if (!pair || decodeEntities(text) !== pair[0]) {
      valid = false
      return raw
    }
    const [old, next] = pair
    if (old === next) return raw
    if (pair[2] && cacheOffsets?.get(offset) !== pair[2]) {
      valid = false
      return raw
    }
    if (/^\s|\s$/.test(next)) {
      tag = /\bxml:space\s*=/.test(tag)
        ? tag.replace(/\bxml:space\s*=\s*("[^"]*"|'[^']*')/, 'xml:space="preserve"')
        : tag.slice(0,-1) + ' xml:space="preserve">'
    }
    return tag + escapeXmlText(next) + '</w:t>'
  })
  return valid && index === leaves.length ? result : null
}

/**
 * Replace only existing size values. The caller checks the paragraph signature
 * with sizes restored. Here we require one direct, plain w:t per physical run
 * and an exact correspondence with the original model, without coalescing
 * neighbouring runs. Unsupported shapes go through the normal writer.
 */
export function patchAlignedSizes(xml: string, before: Run[], after: Run[]): string | null {
  if (
    before.length !== after.length ||
    !/^<w:p(?:\s[^<>]*)?>/.test(xml) ||
    /<!|<\?|<w:(?:bidi|rtl|cs|ins|del|rPrChange|pPrChange|sdt|fldSimple|txbxContent)\b/.test(xml)
  )
    return null
  const ordinaryText =
    /^[\x20-\x7e\u00a0\u3000-\u303f\uff01-\uff60\p{Script=Latin}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u
  let i = 0
  let cursor = 0
  let out = ''
  for (const match of xml.matchAll(/<w:r(?:\s[^<>]*)?>([\s\S]*?)<\/w:r>/g)) {
    const src = before[i]
    const dst = after[i++]
    if (!src || !dst) return null
    // The paragraph signature ignores some display-only marks. Be stricter
    // here so a simultaneous edit (e.g. shading) never disappears.
    const keys = Object.keys({ ...src, ...dst }) as (keyof Run)[]
    if (keys.some((key) => key !== 'sizeHalfPoints' && src[key] !== dst[key])) return null
    const leaf =
      /^\s*(<w:rPr>[\s\S]*?<\/w:rPr>)?\s*<w:t(?:\s+xml:space=["'](?:preserve|default)["'])?\s*>([^<]*)<\/w:t>\s*$/.exec(
        match[1],
      )
    if (!leaf || decodeEntities(leaf[2]) !== src.text) return null
    if (src.sizeHalfPoints === dst.sizeHalfPoints) continue
    const size = dst.sizeHalfPoints
    const props = leaf[1]
    // Limit the shortcut to ordinary Latin/CJK runs with an explicit size.
    // Never synthesize a complex-script twin or touch a historical rPr.
    if (
      !props ||
      !src.sizeHalfPoints ||
      !size ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      src.cs ||
      src.rtl ||
      dst.cs ||
      dst.rtl ||
      !ordinaryText.test(src.text) ||
      (/^\s|\s$/.test(src.text) && !/\bxml:space=["']preserve["']/.test(match[1])) ||
      !/^<w:rPr>(?:\s*<w:\w+\b[^<>]*\/>)*\s*<\/w:rPr>$/.test(props)
    )
      return null
    let main = 0
    let twin = 0
    const patched = props.replace(
      /(<w:(sz|szCs)\s+w:val\s*=\s*["'])(\d+)(["']\s*\/>)/g,
      (_, start: string, kind: string, old: string, end: string) => {
        if (kind === 'szCs') twin++
        else if (Number(old) === src.sizeHalfPoints) main++
        return start + size + end
      },
    )
    if (main !== 1 || twin > 1 || props.match(/<w:sz(?:Cs)?\b/g)?.length !== main + twin)
      return null
    const start = match.index + match[0].indexOf(props)
    out += xml.slice(cursor, start) + patched
    cursor = start + props.length
  }
  return i === before.length && cursor ? out + xml.slice(cursor) : null
}