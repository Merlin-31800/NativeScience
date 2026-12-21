// Native Science DW-001. GenOffice Docs 0688a850, Apache-2.0, Copyright 2026 Mainfunc, Inc.
// Only reduce approved PM fragments. Never expose raw markup, surrounding text or the style catalogue.
import type { Block } from '@genoffice/docx-engine'
import type { Editor } from '@tiptap/core'
import type { ChangeRequest } from '@shared/docxWriting'
import { check, digest, parts } from './writing-range'
export type Rows = ReturnType<typeof parts>
type Scalar = string | number | boolean | null
export type Value = {
  value: Scalar
  unit: string
  direct: Scalar
  source: string
  status: string
  counts?: { value: Scalar; count: number }[]
  styleChain?: string[]
  styleId?: string
  rawHundredths?: number
}
export function value(
  v: Scalar,
  unit: string,
  source: string,
  direct: Scalar = null,
  status = v === null ? 'unset' : 'uniform',
): Value {
  return { value: v, unit, source, direct, status }
}
export function formatId(i: ChangeRequest) {
  check(i.target.kind === 'anchor', 'NO_ANCHOR')
  const a = i.target.anchor,
    r = i.ref
  return digest([r.workspaceId, r.docId, r.generation, r.sessionId, a.storyId, a.kind, a.from, a.to])
}
export function page(i: ChangeRequest, total: number) {
  const offset = Number(i.args.offset ?? 0),
    limit = Number(i.args.limit ?? 32)
  check(
    Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < total &&
      Number.isSafeInteger(limit) &&
      limit > 0 &&
      limit <= 64,
    'INVALID_INPUT',
  )
  const end = Math.min(total, offset + limit)
  return {
    objectId: formatId(i),
    revision: i.ref.revision,
    storyId: 'body',
    offset,
    limit,
    total,
    truncated: end < total,
    nextOffset: end < total ? end : null,
  }
}
type Props = Record<string, unknown>
const scalar = (v: unknown): Scalar =>
  typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
    ? v
    : null
function resolve(editor: Editor, paragraph: Props, run?: Props) {
  const { styles, docDefaults } = editor.storage.listNumbering
  const normal = Array.from(styles?.values() ?? []).find((s) => s.isDefault && s.type === 'paragraph')
  const layers: [unknown, string, string][] = [
    [run?.styleId, 'characterStyle', 'character'],
    [paragraph.styleId, 'paragraphStyle', 'paragraph'],
    [normal?.styleId, 'defaultStyle', 'paragraph'],
  ]
  return (direct: unknown, prop: string, unit: string, defaultProp = prop): Value => {
    const convert = (v: Scalar) => (prop === 'sizeHalfPoints' && typeof v === 'number' ? v / 2 : v)
    const directValue = scalar(direct)
    if (directValue !== null) return value(convert(directValue), unit, 'direct', convert(directValue))
    for (const [id, source, kind] of layers) {
      if (!id) continue
      const style = styles?.get(String(id))
      if (!style || style.type !== kind) return value(null, unit, 'unknown', null, 'unknown')
      const v = scalar(style.display?.[prop as keyof typeof style.display])
      if (v !== null) {
        const styleChain = [style.styleId]
        let parent = style.basedOn
        while (parent && !styleChain.includes(parent) && styleChain.length < 32) {
          styleChain.push(parent)
          parent = styles?.get(parent)?.basedOn
        }
        return { ...value(convert(v), unit, source), styleChain }
      }
    }
    const fallback = scalar(docDefaults?.[defaultProp as keyof typeof docDefaults])
    return fallback === null
      ? value(null, unit, 'unset')
      : value(convert(fallback), unit, 'docDefaults')
  }
}
export function runInfo(editor: Editor, rows: Rows) {
  return rows.flatMap((row) => {
    const p = editor.state.doc.child(row.index).attrs
    let pos = row.from
    return row.old.map((n) => {
      const from = pos
      pos += n.nodeSize
      const a = n.marks.find((m) => m.type.name === 'docTextStyle')?.attrs ?? {}
      const attr = resolve(editor, p, a)
      const toggle = (name: string) =>
        attr(
          a[name + 'Off'] === true ? false : n.marks.some((m) => m.type.name === name) ? true : null,
          name,
          'boolean',
        )
      const fontSize = attr(a.sizeHalfPoints, 'sizeHalfPoints', 'pt')
      const eastAsia = attr(a.font, 'font', 'family', 'eastAsiaFont')
      const latin = attr(a.fontAscii, 'fontAscii', 'family', 'asciiFont')
      const raw = typeof a.rawRPr === 'string' ? a.rawRPr.match(/<w:rFonts\b[^>]*>/)?.[0] : ''
      const slot = (k: string) =>
        raw?.match(new RegExp('\\bw:' + k + '=["\\x27]([^"\\x27]*)["\\x27]', 'i'))?.[1]
      const theme = (key: string, resolved: Value) => {
        const token = slot(key + 'Theme')
        return token ? { token, resolved: resolved.value, source: 'theme' } : null
      }
      const font: Record<string, Value> = {
        fontSize,
        complex: attr(a.csFont, 'csFont', 'family'),
        charSpacing: attr(a.charSpacingTwips, 'charSpacingTwips', 'twip'),
        charScale: attr(a.charScalePct, 'charScalePct', 'percent'),
        emphasis: attr(a.em, 'em', 'enum'),
        rtl: attr(a.rtl, 'rtl', 'boolean'),
        eastAsia,
        latin,
        bold: toggle('bold'),
        italic: toggle('italic'),
        underline: toggle('underline'),
        strike: toggle('strike'),
        color: attr(a.color, 'color', 'hex'),
        baseline: attr(a.vertAlign, 'vertAlign', 'enum'),
        highlight: attr(a.highlight, 'highlight', 'hex'),
      }
      return {
        blockIndex: row.index,
        from,
        to: pos,
        fontSizePt: fontSize.value,
        source: fontSize.source,
        font,
        faces: {
          declared: {
            eastAsia: slot('eastAsia') ?? (slot('eastAsiaTheme') ? null : eastAsia.direct),
            latin: slot('ascii') ?? (slot('asciiTheme') ? null : latin.direct),
          },
          theme: { eastAsia: theme('eastAsia', eastAsia), latin: theme('ascii', latin) },
          display: value(null, 'family', 'unknown', null, 'unavailable'),
        },
      }
    })
  })
}
type ParagraphSource = (index: number) => Block | undefined
export function paragraphInfo(editor: Editor, index: number, original?: ParagraphSource) {
  const p = editor.state.doc.child(index).attrs
  const attr = resolve(editor, p)
  const block =
    Number.isSafeInteger(p.docxIndex) && p.docxIndex >= 0 ? original?.(p.docxIndex) : undefined
  const source =
    block && block.docxIndex === p.docxIndex && (block.styleId ?? null) === (p.styleId ?? null)
      ? block
      : undefined
  const props: Record<string, Value> = {}
  for (const k of ['keepLines', 'keepNext', 'widowControl', 'bidi', 'pageBreakBefore'] as const) {
    const direct = source?.format?.[k]
    props[k] = source
      ? attr(k in p && p[k] !== (direct ?? false) ? p[k] : direct, k, 'boolean')
      : value(null, 'boolean', 'unknown', null, 'unavailable')
  }
  for (const k of ['spaceBeforeAuto', 'spaceAfterAuto', 'contextualSpacing'] as const)
    props[k] = attr(p[k], k, 'boolean')
  for (const k of ['spaceBefore', 'spaceAfter', 'indentLeft', 'indentRight', 'indentFirstLine'])
    props[k] = attr(p[k], k + 'Twips', 'twip')
  // PM stores a character indent as a font-dependent twip projection. Its authoring
  // unit comes from the same-generation XML, including zeroes that clear a style.
  const info = source?.charIndentInfo
  const styles = editor.storage.listNumbering.styles
  const style = styles?.get(p.styleId)
  for (const k of ['firstLine', 'hanging', 'left', 'right'] as const) {
    const field = k === 'left' ? 'indentLeft' : k === 'right' ? 'indentRight' : 'indentFirstLine'
    const key = 'indent' + k[0].toUpperCase() + k.slice(1) + 'Chars'
    const current = source && (source.format?.[field] ?? null) === (p[field] ?? null)
    const v = info?.effective[k]
    props[key] = current
      ? value(null, 'char', 'unset')
      : value(null, 'char', 'unknown', null, 'unavailable')
    if (!current) {
      if (!source && style?.display?.indentChars?.[k] != null)
        props[field] = value(null, 'char', 'unknown', null, 'unavailable')
      continue
    }
    if (v === undefined) continue
    const isDirect = info?.direct?.[k] !== undefined
    const styleId = info?.styleIds[k]
    const styleChain: string[] = []
    let next = style?.styleId
    while (!isDirect && next && !styleChain.includes(next) && styleChain.length < 32) {
      styleChain.push(next)
      if (next === styleId) break
      next = styles?.get(next)?.basedOn
    }
    const chars: Value = {
      ...value(
        v / 100,
        'char',
        isDirect ? 'direct' : styleId ? 'paragraphStyle' : 'unknown',
        isDirect ? v / 100 : null,
      ),
      rawHundredths: v,
      ...(isDirect ? {} : { styleId, styleChain }),
    }
    props[key] = chars
    // A zero cancels inherited characters. A simultaneous absolute indent still wins.
    if (v !== 0 || (p[field] == null && props[field].unit !== 'char'))
      props[field] =
        k === 'hanging' && v !== 0
          ? { ...chars, value: -v / 100, direct: isDirect ? -v / 100 : null }
          : chars
  }
  return {
    blockIndex: index,
    styleId: p.styleId ?? null,
    ...props,
    align: attr(p.align, 'align', 'enum'),
    lineSpacing: attr(p.lineSpacing, 'lineSpacing', 'multiple'),
    lineRule: attr(p.lineRule, 'lineRule', 'enum'),
    lineRawTwips: attr(p.lineRawTwips, 'lineRawTwips', 'twip'),
  }
}
export function formatSelection(
  editor: Editor,
  rows: Rows,
  i: ChangeRequest,
  original?: ParagraphSource,
) {
  const fields = (i.args.fields ?? ['font', 'paragraph']) as string[]
  const source = runInfo(editor, rows)
  const sizes = new Set(source.map((r) => r.fontSizePt))
  const fontSizeStatus =
    !fields.includes('font') || sizes.has(null) ? 'unknown' : sizes.size === 1 ? 'uniform' : 'mixed'
  // Bound even a single enormous PM text node. Each offset is a fragment, not a UTF-16 index.
  const all = source.flatMap((r) => {
    const split: typeof source = []
    for (let from = r.from; from < r.to; ) {
      let to = Math.min(r.to, from + 512)
      if (to < r.to && /[\uD800-\uDBFF]$/.test(editor.state.doc.textBetween(from, to))) to--
      split.push({ ...r, from, to })
      from = to
    }
    return split
  })
  const meta = page(i, all.length)
  const chunk = all.slice(meta.offset, meta.offset + meta.limit)
  const runs = fields.includes('font')
    ? chunk
    : chunk.map(({ blockIndex, from, to }) => ({ blockIndex, from, to }))
  const paragraphs = fields.includes('paragraph')
    ? [...new Set(chunk.map((r) => r.blockIndex))].map((index) =>
        paragraphInfo(editor, index, original),
      )
    : []
  // Paragraph-only reads grant layout metadata, never the selected words.
  const text = fields.includes('font')
    ? chunk
        .map(
          (r, k) =>
            (k && chunk[k - 1].blockIndex !== r.blockIndex ? '\n' : '') +
            editor.state.doc.textBetween(r.from, r.to),
        )
        .join('')
    : undefined
  return {
    ...meta,
    ...(text === undefined ? {} : { text }),
    runs,
    paragraphs,
    restricted: fields.includes('font') ? ['displayFontUnavailable'] : [],
    fontSizePt: fontSizeStatus === 'uniform' ? source[0].fontSizePt : null,
    fontSizeStatus,
  }
}
