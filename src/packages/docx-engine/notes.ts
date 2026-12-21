// GenOffice © 2026 Mainfunc, Inc. Apache-2.0, 0688a850. Native Science DW-001: preserve note wrappers and replay scoped revisions.
import { applyRevisionResolutions } from './revision-xml'
import { unsafeRoundtrip } from './package-integrity'
import {
  attrsOf,
  childrenOf,
  findChild,
  nameOf,
  serializeXNode,
  xmlParser,
  type XNode,
} from './xml-utils'
import { decodeEntities } from './parse-xml-text'
import { patchParagraphTexts } from './text-patch'
import type { NoteInfo, NoteRun, TextOutline } from './types'
import { escapeXmlAttr, escapeXmlText } from './xml-utils'

/**
 * Footnotes / endnotes part handling (word/footnotes.xml, word/endnotes.xml).
 *
 * Both parts share one schema: a list of w:footnote / w:endnote elements.
 * Entries carrying a w:type attribute (separator, continuationSeparator, ...)
 * are structural and must be preserved; only typeless entries are real notes.
 */

export type NoteKind = 'footnote' | 'endnote'

const ROOT: Record<NoteKind, string> = { footnote: 'w:footnotes', endnote: 'w:endnotes' }
const ENTRY: Record<NoteKind, string> = { footnote: 'w:footnote', endnote: 'w:endnote' }

export const NOTE_PART_PATH: Record<NoteKind, string> = {
  footnote: 'word/footnotes.xml',
  endnote: 'word/endnotes.xml',
}

export const NOTE_REL_TYPE: Record<NoteKind, string> = {
  footnote: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes',
  endnote: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes',
}

export const NOTE_CONTENT_TYPE: Record<NoteKind, string> = {
  footnote: 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml',
  endnote: 'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml',
}

const NOTE_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'

/**
 * Root attributes for a regenerated part. Entries are spliced back in as original bytes, so
 * the root has to keep declaring whatever prefixes those bytes use: Word puts w14:paraId on
 * every paragraph it writes, and a literal namespace list leaves that prefix unbound.
 *
 * `required` lists namespaces the rebuild itself emits (e.g. w14 on rebuilt comments): they
 * are appended when the reused original root does not declare them, since an original from
 * a non-Word producer may bind fewer prefixes than our generated markup uses.
 */
export function rootAttributes(
  originalXml: string | null,
  rootTag: string,
  fallback: string,
  required: Record<string, string> = {},
): string {
  const attrs = originalXml
    ? new RegExp(`<${rootTag}\\b([^>]*?)/?>`).exec(originalXml)?.[1]?.trim()
    : undefined
  const base = attrs && attrs.includes('xmlns:') ? attrs : fallback
  const missing = Object.entries(required)
    .filter(([prefix]) => !base.includes(`xmlns:${prefix}=`))
    .map(([prefix, uri]) => ` xmlns:${prefix}="${uri}"`)
    .join('')
  return base + missing
}

/**
 * The note's self-reference mark run (`<w:footnoteRef/>` / `<w:endnoteRef/>`).
 * Tolerates the spaced self-closing form (`<w:footnoteRef />`, .NET XmlWriter /
 * Open XML SDK output) and the open/close pair; the exact `<w:footnoteRef/>`
 * match hid every note number in such documents.
 */
const NOTE_REF_MARK_RE = /<w:(?:footnote|endnote)Ref\b\s*\/?>/

/** GenOffice 0688a850. Only the separator's own paragraph sets the rule's row height. */
export function parseNoteSeparator(xml: string, kind: NoteKind): Pick<NoteInfo, 'styleId' | 'spacing'> | undefined {
  const entry = ENTRY[kind]
  const sep = new RegExp(
    `<${entry}\\s(?=[^>]*w:type=(?:"separator"|'separator'))[^>]*[^/>]>([\\s\\S]*?)</${entry}>`,
  ).exec(xml)
  const para = sep && noteParagraphsOf(sep[1])[0]
  if (!para) return undefined
  return {
    styleId: /<w:pStyle\s[^>]*w:val=["']([^"']+)["']/.exec(para)?.[1],
    spacing: noteDirectSpacing(para),
  }
}

/** real notes (separator entries excluded), in file order */
export function parseNotesXml(xml: string, kind: NoteKind): NoteInfo[] {
  return noteEntriesOf(xml, kind).map(({ id, text, xml: entryXml }) => {
    const richParas = /<w:(?:ins|del|moveFrom|moveTo|rPrChange)\b/.test(entryXml)
      ? trackedNoteParas(entryXml)
      : noteRichParas(entryXml)
    const hasFormat = richParas.some((paras) =>
      paras.some(
        (r) =>
          r.refMark ||
          r.ins ||
          r.del ||
          r.rPrChange ||
          r.bold ||
          r.italic ||
          r.underline ||
          r.strike ||
          r.color ||
          r.sizeHalfPoints ||
          r.caps ||
          r.fontAscii ||
          r.textOutline,
      ),
    )
    const styleId = /<w:pStyle w:val="([^"]+)"/.exec(entryXml)?.[1]
    const spacing = noteDirectSpacing(entryXml)
    // Word draws the entry number only where a self-reference mark run exists
    // (empty-body notes keep their line but show no numeral — Word probe 2026-09-01)
    const noRefMark = !NOTE_REF_MARK_RE.test(entryXml)
    return {
      id,
      text,
      ...(hasFormat ? { richParas } : {}),
      ...(styleId ? { styleId } : {}),
      ...(/ADDIN\s+(?:ZOTERO_|CSL_)/.test(entryXml) ? { zoteroField: true as const } : {}),
      ...(spacing ? { spacing } : {}),
      ...(noRefMark ? { noRefMark: true as const } : {}),
    }
  })
}

/** direct w:spacing attrs of the first note paragraph (they override the style chain) */
function noteDirectSpacing(entryXml: string): NoteInfo['spacing'] {
  const pPr = /<w:pPr>[\s\S]*?<\/w:pPr>/.exec(entryXml)?.[0]
  const sp = pPr && /<w:spacing [^>]*\/>/.exec(pPr)?.[0]
  if (!sp) return undefined
  const num = (attr: string): number | undefined => {
    const v = new RegExp(`w:${attr}="(-?\\d+)"`).exec(sp)?.[1]
    return v === undefined ? undefined : parseInt(v, 10)
  }
  const rule = /w:lineRule="(auto|atLeast|exact)"/.exec(sp)?.[1] as
    | 'auto'
    | 'atLeast'
    | 'exact'
    | undefined
  const before = num('before')
  const after = num('after')
  const line = num('line')
  if (before === undefined && after === undefined && line === undefined) return undefined
  return {
    ...(before !== undefined ? { beforeTwips: before } : {}),
    ...(after !== undefined ? { afterTwips: after } : {}),
    ...(line !== undefined ? { lineRawTwips: line, lineRule: rule ?? 'auto' } : {}),
  }
}

// Read only the run's own formatting. Looking through rPrChange here would
// apply the old formatting to the live run and hide deletions from the list.
function trackedNoteParas(xml: string): NoteRun[][] {
  const root = (xmlParser.parse(xml) as XNode[])[0]
  const paragraphs: NoteRun[][] = []
  const moves = new Map<string, string>()
  const record = (node: XNode) => {
    const a = attrsOf(node)
    const tag = nameOf(node) ?? ''
    const move = /^w:move/.test(tag)
    const range = move && [...moves].reverse().find(([key]) => key.startsWith(tag + ':'))?.[1]
    return {
      author: a['w:author'] ?? '',
      id: a['w:id'],
      date: a['w:date'],
      ...(move ? { move: range || a['w:name'] || 'move' + (a['w:id'] ?? '') } : {}),
    }
  }
  const walk = (node: XNode, marks: Pick<NoteRun, 'ins' | 'del'>, runs?: NoteRun[]) => {
    const tag = nameOf(node)
    if (tag && /^w:move(From|To)Range(Start|End)$/.test(tag)) {
      const a = attrsOf(node)
      const key = tag.split('Range')[0] + ':' + a['w:id']
      if (tag.endsWith('Start')) moves.set(key, a['w:name'] ?? 'move' + a['w:id'])
      else moves.delete(key)
      return
    }
    if (tag === 'w:p') {
      runs = []
      paragraphs.push(runs)
    }
    if (tag === 'w:ins' || tag === 'w:moveTo') marks = { ...marks, ins: record(node) }
    if (tag === 'w:del' || tag === 'w:moveFrom') marks = { ...marks, del: record(node) }
    if (tag === 'w:r' && runs) {
      const props = findChild(node, 'w:rPr')
      const change = props && findChild(props, 'w:rPrChange')
      const old = change && findChild(change, 'w:rPr')
      const raw = serializeXNode(node).replace(/w:delText\b/g, 'w:t')
      const live = change ? raw.replace(serializeXNode(change), '') : raw
      const run = noteRichParas('<w:p>' + live + '</w:p>', false)[0]?.[0]
      if (!run) return
      if (change) {
        const prior =
          old &&
          noteRichParas('<w:p><w:r>' + serializeXNode(old) + '<w:t>X</w:t></w:r></w:p>')[0]?.[0]
        const { text: _text, ...format } = prior ?? { text: '' }
        run.rPrChange = { ...record(change), old: format }
      }
      runs.push({ ...run, ...marks })
      return
    }
    for (const child of childrenOf(node)) walk(child, marks, runs)
  }
  if (root) walk(root, {})
  trimNoteSpacer(paragraphs)
  return paragraphs
}

/** Match self-closing paragraphs first so they cannot consume the next note paragraph. */
function noteParagraphsOf(entryXml: string): string[] {
  return entryXml.match(/<w:p(?:\s[^>]*)?\/>|<w:p[\s>][\s\S]*?<\/w:p>/g) ?? []
}

/** Display runs per paragraph (bold/italic/underline/strike, color, size); the footnote self-reference mark run is skipped */
function noteRichParas(entryXml: string, trim = true): NoteRun[][] {
  const out: NoteRun[][] = []
  const flag = (rPr: string, tag: string) =>
    new RegExp(
      `<w:${tag}(?:\\s*/>|\\s(?![^>]*w:val=(?:"(?:0|false|none|off)"|'(?:0|false|none|off)'))[^>]*/>)`,
      'i',
    ).test(rPr)
  for (const p of noteParagraphsOf(entryXml)) {
    const runs: NoteRun[] = []
    const rRe = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g
    let r: RegExpExecArray | null
    while ((r = rRe.exec(p)) !== null) {
      const inner = r[1]
      if (NOTE_REF_MARK_RE.test(inner)) {
        // Retain an inline reference such as the numeral in "(1)". A leading
        // reference stays implicit so the usual spacer trimming is unchanged.
        if (!out.length && runs.some((r) => r.text.trim()) && !runs.some((r) => r.refMark))
          runs.push({ text: '', refMark: true })
        continue
      }
      const text = notePlainText(inner)
      if (!text) continue
      const rPr = /<w:rPr>[\s\S]*?<\/w:rPr>/.exec(inner)?.[0] ?? ''
      const run: NoteRun = { text }
      if (flag(rPr, 'b')) run.bold = true
      if (flag(rPr, 'i')) run.italic = true
      // w:u is not a boolean prop: underline needs an explicit non-"none" w:val
      const uVal = /<w:u\s[^>]*w:val="([^"]*)"/.exec(rPr)?.[1]
      if (uVal && uVal !== 'none') run.underline = uVal === 'single' ? true : uVal
      const uColor = /<w:u\s[^>]*w:color="([0-9A-Fa-f]{6})"/.exec(rPr)?.[1]
      if (uColor) run.underlineColor = uColor.toUpperCase()
      if (flag(rPr, 'strike')) run.strike = true
      const color = /<w:color [^>]*w:val="([0-9A-Fa-f]{6})"/.exec(rPr)?.[1]
      if (color) run.color = color.toUpperCase()
      const sz = /<w:sz [^>]*w:val="(\d+)"/.exec(rPr)?.[1]
      if (sz) run.sizeHalfPoints = parseInt(sz, 10)
      const rFonts = /<w:rFonts\b[^>]*>/.exec(rPr)?.[0]
      const fontAscii =
        rFonts && (/\bw:ascii="([^"]+)"/.exec(rFonts) ?? /\bw:hAnsi="([^"]+)"/.exec(rFonts))?.[1]
      if (fontAscii) run.fontAscii = fontAscii
      if (flag(rPr, 'caps')) run.caps = 'all'
      else if (flag(rPr, 'smallCaps')) run.caps = 'small'
      const outline = noteTextOutline(rPr)
      if (outline) run.textOutline = outline
      runs.push(run)
    }
    out.push(runs)
  }
  if (trim) trimNoteSpacer(out)
  return out
}

function trimNoteSpacer(out: NoteRun[][]): void {
  // Strip the first paragraph's leading space (spacer after the self-reference
  // mark); a spacer that was its own run empties out and is dropped entirely
  if (out[0]?.[0]) {
    out[0][0].text = out[0][0].text.replace(/^\s+/, '')
    if (out[0][0].text === '') out[0].shift()
  }
}

/** w14:textOutline with a solid srgb fill (theme colours need the full parser) */
function noteTextOutline(rPr: string): TextOutline | undefined {
  const m = /<w14:textOutline\b([^>]*)>([\s\S]*?)<\/w14:textOutline>/.exec(rPr)
  if (!m) return undefined
  const widthEmu = parseInt(/\bw14:w="(\d+)"/.exec(m[1])?.[1] ?? '', 10)
  const solid = /<w14:solidFill>([\s\S]*?)<\/w14:solidFill>/.exec(m[2])?.[1]
  const color = solid && /<w14:srgbClr w14:val="([0-9A-Fa-f]{6})"/.exec(solid)?.[1]
  if (!(widthEmu > 0) || !color) return undefined
  const alphaRaw = parseInt(/<w14:alpha w14:val="(\d+)"/.exec(solid)?.[1] ?? '', 10)
  return {
    color: color.toUpperCase(),
    widthPt: Math.round((widthEmu / 12700) * 100) / 100,
    ...(alphaRaw >= 0 && alphaRaw < 100000 ? { alpha: alphaRaw / 100000 } : {}),
  }
}

/** typeless (real) note entries with their exact XML slice + plain text */
function noteEntriesOf(
  xml: string,
  kind: NoteKind,
): Array<{ id: string; text: string; xml: string }> {
  const out: Array<{ id: string; text: string; xml: string }> = []
  const entry = ENTRY[kind]
  const re = new RegExp(`<${entry}(\\s[^>]*[^/>])?>([\\s\\S]*?)</${entry}>`, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1] ?? ''
    if (/w:type=(?:"[^"]*"|'[^']*')/.test(attrs)) continue // separator / continuation entries
    const id = /w:id=(?:"([^"]+)"|'([^']+)')/.exec(attrs)?.slice(1, 3).find(Boolean)
    if (!id) continue
    const paras = noteParagraphsOf(m[2]).map(notePlainText)
    // the first paragraph starts with the self-reference mark + a spacer
    if (paras.length > 0) paras[0] = paras[0].replace(/^\s+/, '')
    out.push({ id, text: paras.join('\n'), xml: m[0] })
  }
  return out
}

function notePlainText(xml: string): string {
  const texts: string[] = []
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) texts.push(m[1])
  return decodeEntities(texts.join(''))
}

/** default separator entries required by Word when the part is created fresh */
function separatorEntries(kind: NoteKind): string {
  const entry = ENTRY[kind]
  return (
    `<${entry} w:type="separator" w:id="-1"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:separator/></w:r></w:p></${entry}>` +
    `<${entry} w:type="continuationSeparator" w:id="0"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></${entry}>`
  )
}

/** one rich display run → run XML (size/font/bold…; save-side of NoteRun) */
function noteRunXml(run: NoteRun): string {
  const props: string[] = []
  const fonts: string[] = []
  if (run.fontAscii) {
    fonts.push(
      `w:ascii="${escapeXmlAttr(run.fontAscii)}" w:hAnsi="${escapeXmlAttr(run.fontAscii)}"`,
    )
  }
  if (run.font) fonts.push(`w:eastAsia="${escapeXmlAttr(run.font)}"`)
  if (fonts.length > 0) props.push(`<w:rFonts ${fonts.join(' ')}/>`)
  if (run.bold) props.push('<w:b/>')
  if (run.italic) props.push('<w:i/>')
  if (run.underline) {
    const val = typeof run.underline === 'string' ? run.underline : 'single'
    const colAttr = run.underlineColor ? ` w:color="${escapeXmlAttr(run.underlineColor)}"` : ''
    props.push(`<w:u w:val="${escapeXmlAttr(val)}"${colAttr}/>`)
  }
  if (run.strike) props.push('<w:strike/>')
  if (run.color) props.push(`<w:color w:val="${escapeXmlAttr(run.color)}"/>`)
  if (run.sizeHalfPoints) {
    props.push(`<w:sz w:val="${run.sizeHalfPoints}"/><w:szCs w:val="${run.sizeHalfPoints}"/>`)
  }
  const rPr = props.length > 0 ? `<w:rPr>${props.join('')}</w:rPr>` : ''
  return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXmlText(run.text)}</w:t></w:r>`
}

function noteEntryXml(kind: NoteKind, note: NoteInfo): string {
  const entry = ENTRY[kind]
  const refTag = kind === 'footnote' ? 'w:footnoteRef' : 'w:endnoteRef'
  if (note.richParas?.length) {
    // rich rebuild (P17): runs keep their measured size/font, the reference
    // mark + spacer shrink to the first run's size, and the paragraph pins
    // single spacing — a note rendered from measured source content must not
    // inflate past its source area via template docDefaults (after=120,
    // line=276) or a body-sized marker run
    const paras = note.richParas.map((runs, i) => {
      const sz = runs[0]?.sizeHalfPoints
      const szXml = sz ? `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>` : ''
      const refRun =
        i === 0 && !note.noRefMark && !runs.some((r) => r.refMark)
          ? `<w:r><w:rPr><w:vertAlign w:val="superscript"/>${szXml}</w:rPr><${refTag}/></w:r>` +
            `<w:r>${sz ? `<w:rPr>${szXml}</w:rPr>` : ''}<w:t xml:space="preserve"> </w:t></w:r>`
          : ''
      const pPr = '<w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>'
      const content = runs.map((run) => {
        if (!run.refMark) return noteRunXml(run)
        return note.noRefMark ? '' : '<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><' + refTag + '/></w:r>'
      })
      return `<w:p>${pPr}${refRun}${content.join('')}</w:p>`
    })
    return `<${entry} w:id="${escapeXmlAttr(note.id)}">${paras.join('')}</${entry}>`
  }
  const paras = note.text.split('\n').map((line, i) => {
    // OOXML convention: the note body starts with the self-reference mark
    const refRun =
      i === 0
        ? `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><${refTag}/></w:r>` +
          '<w:r><w:t xml:space="preserve"> </w:t></w:r>'
        : ''
    const textRun =
      line === '' ? '' : `<w:r><w:t xml:space="preserve">${escapeXmlText(line)}</w:t></w:r>`
    return `<w:p>${refRun}${textRun}</w:p>`
  })
  return `<${entry} w:id="${escapeXmlAttr(note.id)}">${paras.join('')}</${entry}>`
}

/**
 * Regenerate the notes part from the full desired list. Structural entries
 * (separator/continuation) from the original part are kept byte-identical;
 * when there is no original part, standard separators are created.
 * Surgical: existing entries whose text is unchanged keep their original bytes (inline
 * formatting, images, and hyperlinks are preserved); entries with changed text first try
 * an in-paragraph w:t-level patch (formatting still preserved), and only fall back to a
 * plain-text rebuild when patching fails (paragraph count changed, etc.).
 */
export function buildNotesXml(
  kind: NoteKind,
  notes: NoteInfo[],
  originalXml: string | null,
): string {
  // Preserve prologue, root, whitespace, ordering, separators and unrelated
  // entries exactly on review. Never fall back to regenerating a stale note.
  if (notes.some((n) => n.revisionsResolved?.length)) {
    if (!originalXml) unsafeRoundtrip('原始注释部件缺失')
    const entries = noteEntriesOf(originalXml, kind)
    if (entries.length !== notes.length || new Set(notes.map((n) => n.id)).size !== notes.length)
      unsafeRoundtrip('注释列表与原记录不一致')
    let cursor = 0
    let out = ''
    for (const [i, n] of notes.entries()) {
      const orig = entries[i]
      if (orig.id !== n.id) unsafeRoundtrip('注释锚点已失效')
      const start = originalXml.indexOf(orig.xml, cursor)
      if (start < 0) unsafeRoundtrip('注释区域已失效')
      const next = applyRevisionResolutions(orig.xml, n.revisionsResolved)
      const text = noteEntriesOf(next, kind)[0]?.text
      if (text !== n.text) unsafeRoundtrip('注释文本与修订结果不一致')
      out += originalXml.slice(cursor, start) + next
      cursor = start + orig.xml.length
    }
    return out + originalXml.slice(cursor)
  }
  const entry = ENTRY[kind]
  let structural = ''
  const originals = new Map<string, { text: string; xml: string }>()
  if (originalXml) {
    const re = new RegExp(
      `<${entry}\\s[^>]*w:type=(?:"[^"]*"|'[^']*')[^>]*>[\\s\\S]*?</${entry}>`,
      'g',
    )
    structural = (originalXml.match(re) ?? []).join('')
    for (const e of noteEntriesOf(originalXml, kind)) originals.set(e.id, e)
  }
  if (!structural) structural = separatorEntries(kind)
  const body = notes
    .map((n) => {
      const orig = n.created ? undefined : originals.get(n.id)
      if (!orig) return noteEntryXml(kind, n)
      if (orig.text === n.text) return orig.xml
      const patched = patchParagraphTexts(orig.xml, n.text, {
        stripFirstParaLeadingSpace: true,
      })
      return patched ?? noteEntryXml(kind, n)
    })
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<${ROOT[kind]} ${rootAttributes(originalXml, ROOT[kind], NOTE_NS)}>${structural}${body}</${ROOT[kind]}>`
  )
}

/** next free numeric note id (separator ids -1/0 and existing notes considered) */
export function nextNoteId(notes: NoteInfo[]): string {
  let max = 0
  for (const note of notes) {
    const n = parseInt(note.id, 10)
    if (Number.isFinite(n)) max = Math.max(max, n)
  }
  return String(max + 1)
}
