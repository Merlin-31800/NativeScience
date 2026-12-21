// Only numeric measurements, toggles and known Word vocabulary cross this boundary.
// Custom font and style names, XML, text, drawing references and IDs are not receipts.
type Scalar = string | number | boolean
type Group = Record<string, Scalar>
type Rule = (v: unknown) => boolean
const oneOf =
  (...items: string[]): Rule =>
  (v) =>
    typeof v === 'string' && items.includes(v)
const number: Rule = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e7
const count: Rule = (v) => number(v) && Number.isSafeInteger(v) && Number(v) >= 0
const bool: Rule = (v) => typeof v === 'boolean'
const color: Rule = (v) => typeof v === 'string' && /^(?:auto|#?[a-f0-9]{6})$/i.test(v)
const family = oneOf(
  '宋体',
  '黑体',
  '楷体',
  '仿宋',
  '微软雅黑',
  '等线',
  '新宋体',
  '华文中宋',
  '华文仿宋',
  '华文楷体',
  '方正小标宋简体',
  'SimSun',
  'SimHei',
  'KaiTi',
  'FangSong',
  'Microsoft YaHei',
  'DengXian',
  'Times New Roman',
  'Arial',
  'Calibri',
  'Cambria',
  'Cambria Math',
  'Aptos',
  'Aptos Display',
  'Courier New',
  'Consolas',
  'Georgia',
  'Helvetica',
  'Verdana',
  'Tahoma',
  'Noto Sans CJK SC',
  'Noto Serif CJK SC',
)
const border = oneOf(
  'nil',
  'none',
  'single',
  'double',
  'dashed',
  'dotted',
  'thick',
  'dashSmallGap',
  'dotDash',
  'dotDotDash',
  'triple',
  'wave',
)
const schema: Record<string, Record<string, Rule>> = {
  font: {
    fontSizePt: number,
    eastAsia: family,
    latin: family,
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    baseline: oneOf('baseline', 'superscript', 'subscript'),
    charSpacingTwips: number,
    charScalePct: number,
    color,
    highlight: color,
    rtl: bool,
  },
  paragraph: {
    align: oneOf('left', 'center', 'right', 'both', 'justify', 'distribute', 'start', 'end'),
    lineRule: oneOf('auto', 'exact', 'atLeast'),
    lineSpacing: number,
    lineRawTwips: number,
    spaceBeforeTwips: number,
    spaceAfterTwips: number,
    indentLeftTwips: number,
    indentRightTwips: number,
    indentFirstLineTwips: number,
    indentLeftChars: number,
    indentRightChars: number,
    indentFirstLineChars: number,
    indentHangingChars: number,
    keepLines: bool,
    keepNext: bool,
    widowControl: bool,
    pageBreakBefore: bool,
    bidi: bool,
    contextualSpacing: bool,
    spaceBeforeAuto: bool,
    spaceAfterAuto: bool,
  },
  table: { rows: count, cols: count, headerRows: count },
  borders: {
    top: border,
    bottom: border,
    left: border,
    right: border,
    insideH: border,
    insideV: border,
    topEighthPt: number,
    bottomEighthPt: number,
    leftEighthPt: number,
    rightEighthPt: number,
    insideHEighthPt: number,
    insideVEighthPt: number,
  },
  image: {
    widthPx: number,
    heightPx: number,
    wrap: oneOf(
      'inline',
      'square-left',
      'square-right',
      'tight-left',
      'tight-right',
      'through-left',
      'through-right',
      'topAndBottom',
      'topBottom',
      'front',
      'behind',
      'inFront',
      'none',
    ),
  },
}
function assert(ok: unknown): asserts ok {
  if (!ok) throw new Error('INVALID_DRAFT_FORMAT')
}
function object(v: unknown): asserts v is Record<string, unknown> {
  assert(
    v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.getPrototypeOf(v) === Object.prototype,
  )
}
export function draftFormatGroup(group: string, values: Record<string, unknown>, strict = false) {
  const result: Group = {}
  assert(Object.hasOwn(schema, group))
  const rules = schema[group]
  for (const [key, value] of Object.entries(values)) {
    if (Object.hasOwn(rules, key) && (rules[key](value) || (group === 'font' && value === 'mixed')))
      result[key] = value as Scalar
    else assert(!strict)
  }
  return result
}
export type DraftFormatRow = { blockIndex: number } & Partial<
  Record<'font' | 'paragraph' | 'table' | 'borders' | 'image', Group>
>
export function parseDraftFormatting(value: unknown, blocks: number) {
  object(value)
  const { rows, offset, nextOffset } = value
  assert(
    Object.keys(value).length === 3 &&
      Array.isArray(rows) &&
      rows.length >= 1 &&
      rows.length <= 256,
  )
  assert(typeof offset === 'number' && count(offset) && offset < blocks)
  assert(
    nextOffset === null ||
      (typeof nextOffset === 'number' &&
        nextOffset === offset + rows.length &&
        nextOffset < blocks),
  )
  const projected: DraftFormatRow[] = rows.map((row, i) => {
    object(row)
    const { blockIndex, ...groups } = row
    assert(
      typeof blockIndex === 'number' &&
        count(blockIndex) &&
        blockIndex < blocks &&
        blockIndex >= offset &&
        (i === 0 || blockIndex === rows[0].blockIndex + i),
    )
    const out: DraftFormatRow = { blockIndex }
    for (const [name, group] of Object.entries(groups)) {
      object(group)
      Object.assign(out, { [name]: draftFormatGroup(name, group, true) })
    }
    return out
  })
  const data = { rows: projected, offset, nextOffset }
  assert(new TextEncoder().encode(JSON.stringify(data)).length <= 120 * 1024)
  return data
}
