// Native Science DW-001. Edit only borders and row pagination flags in original table XML.
import { generateTableModelXml, splitXmlChildren } from './generate'
import { unsafeRoundtrip } from './package-integrity'
import { escapeXmlAttr } from './xml-utils'
import {
  inspectTableGrid,
  restoreContinuationBorders,
  sameBorder,
  sameTableGeometry,
  tableDirectBorders,
  tableSides,
} from './table-grid'
import type { CellBorder, TableBorders, TableModel } from './types'

type Child = { name: string; xml: string }
function rewrite(xml: string, tag: string, change: (items: Child[]) => void) {
  const open = /^<([\w:.-]+)(?=\s|\/?>)(?:"[^"]*"|'[^']*'|[^"'>])*>/.exec(xml)
  if (!open || open[1] !== tag) unsafeRoundtrip('无法确认原表标签 ' + tag)
  const end = '</' + tag + '>'
  const empty = open[0].endsWith('/>')
  if (!empty && !xml.endsWith(end)) unsafeRoundtrip('原表标签不完整 ' + tag)
  const inner = empty ? '' : xml.slice(open[0].length, -end.length)
  const items: Child[] = []
  let from = 0
  for (const ch of splitXmlChildren(inner)) {
    const at = inner.indexOf(ch.xml, from)
    if (at < 0) unsafeRoundtrip('无法定位原表子节点')
    if (at > from) items.push({ name: '', xml: inner.slice(from, at) })
    items.push(ch)
    from = at + ch.xml.length
  }
  if (from < inner.length) items.push({ name: '', xml: inner.slice(from) })
  change(items)
  const next = items.map((c) => c.xml).join('')
  return next === inner ? xml : open[0].replace(/\/>$/, '>') + next + end
}
function child(items: Child[], name: string, before: string[]) {
  const found = items.filter((c) => c.name === name)
  if (found.length > 1) unsafeRoundtrip('重复的表格属性 ' + name)
  if (found[0]) return found[0]
  const at = items.findIndex((c) => before.includes(c.name))
  const result = { name, xml: '<' + name + '/>' }
  items.splice(at < 0 ? items.length : at, 0, result)
  return result
}
function edgeXml(name: string, b?: CellBorder) {
  if (!b) return ''
  const val = escapeXmlAttr(b.style)
  if (
    !/^[A-Za-z][A-Za-z0-9]*$/.test(val) ||
    (b.szEighths != null && (!Number.isSafeInteger(b.szEighths) || b.szEighths < 0))
  )
    unsafeRoundtrip('无效表格边框 ' + name)
  const size = b.szEighths === undefined ? '' : ' w:sz="' + b.szEighths + '"'
  const color = b.color === undefined ? '' : ' w:color="' + escapeXmlAttr(b.color) + '"'
  return '<' + name + ' w:val="' + val + '"' + size + color + '/>'
}
const order = [...tableSides, 'insideH', 'insideV', 'tl2br', 'tr2bl'] as const
function patch(items: Child[], kind: 'tbl' | 'tc', before?: TableBorders, after?: TableBorders) {
  const keys = order.filter((k) => !sameBorder(before?.[k], after?.[k]))
  if (!keys.length) return
  const propName = 'w:' + kind + 'Pr'
  const props = child(
    items,
    propName,
    items.map((c) => c.name),
  )
  const name = 'w:' + kind + 'Borders'
  props.xml = rewrite(props.xml, propName, (children) => {
    const later =
      kind === 'tbl'
        ? [
            'shd',
            'tblLayout',
            'tblCellMar',
            'tblLook',
            'tblCaption',
            'tblDescription',
            'tblPrChange',
          ]
        : [
            'shd',
            'noWrap',
            'tcMar',
            'textDirection',
            'tcFitText',
            'vAlign',
            'hideMark',
            'cellIns',
            'cellDel',
            'cellMerge',
            'tcPrChange',
          ]
    const borders = child(
      children,
      name,
      later.map((k) => 'w:' + k),
    )
    borders.xml = rewrite(borders.xml, name, (sides) => {
      for (const key of keys) {
        const alias = key === 'left' ? 'w:start' : key === 'right' ? 'w:end' : undefined
        const tag = 'w:' + key
        const useAlias = alias && sides.some((s) => s.name === alias)
        if (useAlias && sides.some((s) => s.name === tag))
          unsafeRoundtrip('边框存在双重方向定义 ' + tag)
        const target = child(
          sides,
          useAlias ? alias : tag,
          order.slice(order.indexOf(key) + 1).map((k) => 'w:' + k),
        )
        target.xml = edgeXml(target.name, after?.[key])
      }
    })
  })
}

// A newly inserted cell has no raw tcPr. Copy only the neighbour's direct
// flow settings, never its grid span, revision history or cell-specific IDs.
export function copiedCellFlowXml(raw?: string | null): string | null {
  if (!raw) return null
  const flow = ['w:noWrap', 'w:tcMar', 'w:textDirection', 'w:tcFitText']
  let xml = ''
  rewrite(raw, 'w:tcPr', (items) => {
    xml = items.filter((item) => flow.includes(item.name)).map((item) => item.xml).join('')
  })
  return xml ? '<w:tcPr>' + xml + '</w:tcPr>' : null
}

// Only direct trPr children participate. Never rewrite historic flags inside trPrChange.
function rowFlags(raw: string, header?: boolean | null, cantSplit?: boolean) {
  if (header == null && cantSplit === undefined) return raw
  if (!raw && !header && !cantSplit) return ''
  const result = rewrite(raw || '<w:trPr/>', 'w:trPr', (items) => {
    const later = ['w:tblCellSpacing', 'w:jc', 'w:hidden', 'w:ins', 'w:del', 'w:trPrChange']
    const flag = (name: string, enabled: boolean | null | undefined, before: string[]) => {
      if (enabled == null) return
      const found = items.filter((item) => item.name === name)
      if (found.length > 1) unsafeRoundtrip('重复的表格行属性 ' + name)
      const present = !!found.length && !/\sw:val\s*=\s*["'](?:false|0|off)["']/.test(found[0].xml)
      if (present !== enabled) child(items, name, before).xml = enabled ? '<' + name + '/>' : ''
    }
    flag('w:cantSplit', cantSplit, ['w:trHeight', 'w:tblHeader', ...later])
    flag('w:tblHeader', header, later)
  })
  return /^<w:trPr>\s*<\/w:trPr>$/.test(result) ? '' : result
}

// Structural edits regenerate rows. Apply the same pagination and direct table
// borders to the template, without flattening inherited style borders.
export function generateTableWithLayout(model: TableModel, xml?: string, source?: TableModel) {
  const rawTrPrs = model.rows.map(
    (_, r) => rowFlags(model.rawTrPrs?.[r] ?? '', model.repeatHeaderRows?.[r], model.rowCantSplit?.[r]) || null,
  )
  if (xml && source && model.borders) {
    const before = source.borderContext ? source.borderContext.direct : source.borders
    const after = tableDirectBorders(model.borders, source)
    if (order.some((key) => !sameBorder(before?.[key], after[key]))) {
      xml = rewrite(xml, 'w:tbl', (items) => patch(items, 'tbl', before, after))
    }
  }
  return generateTableModelXml({ ...model, rawTrPrs, repeatHeaderRows: undefined }, xml)
}

/** The caller has compared structure and non-layout attrs against the original PM signature.
 * Physical continuation cells have their own tcPr, never clone their owner. */
export function patchTableBorders(
  xml: string,
  original: TableModel,
  model: TableModel,
  tableBorders?: TableBorders,
) {
  if (!sameTableGeometry(original, model)) unsafeRoundtrip('表格几何已变化，无法原位写边框')
  const grid = inspectTableGrid(original)
  const problem = grid.issues.find((i) => i.reason !== 'gridBefore/gridAfter')
  if (problem)
    unsafeRoundtrip('表格行 ' + problem.row + ' 列 ' + problem.col + ' ' + problem.reason)
  if (/<!--|<!\[CDATA\[|<\?/.test(xml)) unsafeRoundtrip('原表含无法映射的标记')
  const current = { ...model, rows: model.rows.map((row) => row.map((cell) => ({ ...cell }))) }
  restoreContinuationBorders(current, original)
  const direct = tableDirectBorders(tableBorders, original)
  return rewrite(xml, 'w:tbl', (items) => {
    patch(
      items,
      'tbl',
      original.borderContext ? original.borderContext.direct : original.borders,
      direct,
    )
    const rows = items.filter((c) => c.name === 'w:tr')
    if (rows.length !== current.rows.length) unsafeRoundtrip('表格行与原稿不一致')
    rows.forEach((row, r) => {
      row.xml = rewrite(row.xml, 'w:tr', (children) => {
        const header = current.repeatHeaderRows?.[r]
        const split = current.rowCantSplit?.[r]
        if (header != null || (split !== undefined && split !== !!original.rowCantSplit?.[r])) {
          const props = child(children, 'w:trPr', ['w:tc'])
          props.xml = rowFlags(props.xml, header, split)
        }
        const cells = children.filter((c) => c.name === 'w:tc')
        const physical = current.rows[r].filter((c) => !c.gridGap)
        const prior = original.rows[r].filter((c) => !c.gridGap)
        if (cells.length !== physical.length) unsafeRoundtrip('表格行 ' + r + ' 单元格与原稿不一致')
        cells.forEach((tc, c) => {
          tc.xml = rewrite(tc.xml, 'w:tc', (content) =>
            patch(content, 'tc', prior[c].borders, physical[c].borders),
          )
        })
      })
    })
  })
}

/** Strip only the direct formatting targeted by Clear Table Style. Keep
 * nested tables, run formatting, cell geometry and unknown markup intact. */
export function clearTableStyleXml(xml: string): string {
  if (/<!--|<!\[CDATA\[|<\?/.test(xml)) unsafeRoundtrip('原表含无法映射的标记')
  function strip(items: Child[], tag: string, names: string[]) {
    for (const item of items) {
      if (item.name !== tag) continue
      item.xml = rewrite(item.xml, tag, (props) => {
        for (const prop of props) if (names.includes(prop.name)) prop.xml = ''
      })
    }
  }
  return rewrite(xml, 'w:tbl', (children) => {
    strip(children, 'w:tblPr', ['w:tblStyle', 'w:tblBorders'])
    for (const row of children) {
      if (row.name !== 'w:tr') continue
      row.xml = rewrite(row.xml, row.name, (cells) => {
        for (const cell of cells) {
          if (cell.name !== 'w:tc') continue
          cell.xml = rewrite(cell.xml, cell.name, (content) => {
            strip(content, 'w:tcPr', ['w:tcBorders', 'w:shd'])
          })
        }
      })
    }
  })
}
