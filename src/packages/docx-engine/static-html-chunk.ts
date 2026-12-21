// Display-only fallback for hosts without the GenOffice HTML converter.
// parse5 builds an inert tree. Never attach markup to a DOM, resolve URLs,
// copy attributes into XML, or write the preview back to the source package.
import JSZip from 'jszip'
import { parse, type DefaultTreeAdapterTypes as Html } from 'parse5'
import { escapeXmlText } from './xml-utils'

const skipped = new Set([
  'head',
  'script',
  'style',
  'template',
  'iframe',
  'object',
  'embed',
  'noscript',
  'svg',
  'math',
  'form',
])
const block =
  /^(?:p|div|section|article|li|h[1-6]|header|footer|blockquote|pre|address|aside|main|figure|figcaption|hr)$/
const properties = new Map([
  ['b', '<w:b/>'],
  ['strong', '<w:b/>'],
  ['i', '<w:i/>'],
  ['em', '<w:i/>'],
  ['u', '<w:u w:val="single"/>'],
  ['s', '<w:strike/>'],
  ['del', '<w:strike/>'],
  ['sup', '<w:vertAlign w:val="superscript"/>'],
  ['sub', '<w:vertAlign w:val="subscript"/>'],
])

function visible(node: Html.ChildNode): node is Html.Element {
  return (
    'tagName' in node && !skipped.has(node.tagName) && !node.attrs.some((a) => a.name === 'hidden')
  )
}

// GenOffice applies a small page fit reduction to the A4 browser view,
// with 16px of outer space on each side of the viewport.
const fit = 0.94
const twips = (px: number) => Math.round((px * 15 * fit * 794) / (794 + 32))
const size = Math.round(16 * 1.5 * fit)
const afterTable =
  '<w:p><w:pPr><w:spacing w:after="0" w:before="0" w:line="' +
  twips(8) +
  '" w:lineRule="exact"/></w:pPr><w:r><w:rPr><w:sz w:val="2"/></w:rPr><w:t/></w:r></w:p>'
const edges = ['top', 'left', 'bottom', 'right']
const noBorder = (side: string) => '<w:' + side + ' w:val="none" w:sz="0"/>'
const padding = edges
  .map((side) => '<w:' + side + ' w:type="dxa" w:w="' + twips(1) + '"/>')
  .join('')

function cellText(node: Html.ChildNode, depth = 0): string {
  if ('value' in node) return node.value
  if (depth > 96 || !visible(node)) return ''
  return node.childNodes.map((c) => cellText(c, depth + 1)).join('')
}

function tableXml(table: Html.Element, render: (node: Html.Element) => string): string {
  const rows = table.childNodes
    .filter(visible)
    .flatMap((group) =>
      /^(thead|tbody|tfoot)$/.test(group.tagName) ? group.childNodes.filter(visible) : [group],
    )
    .filter((row) => row.tagName === 'tr')
    .map((row) =>
      row.childNodes
        .filter(visible)
        .filter((cell) => cell.tagName === 'td' || cell.tagName === 'th'),
    )
    .filter((row) => row.length)
  if (!rows.length) return ''
  const columns = rows.reduce((n, row) => Math.max(n, row.length), 0)
  if (columns > 63 || rows.length > 1024) throw Error('altChunk table too large')
  const ctx =
    typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('2d')
  if (ctx) ctx.font = '16px "Times New Roman"'
  // Natural columns include two 1px paddings, 2px cell spacing and a leading gap.
  const widths = Array<number>(columns).fill(0)
  for (const row of rows)
    row.forEach((cell, i) => {
      const text = cellText(cell).replace(/\s+/g, ' ').trim()
      const measured = ctx?.measureText(text).width ?? text.length * 8
      widths[i] = Math.max(widths[i], Math.round(measured + 4 + (i === 0 ? 2 : 0)))
    })
  const total = widths.reduce((sum, w) => sum + w, 0)
  const width = Math.min(twips(total), twips(794 - 48))
  const cols = widths.map((w) => Math.round((width * w) / total))
  const grid = cols.map((w) => '<w:gridCol w:w="' + w + '"/>').join('')
  const body = rows
    .map(
      (row) =>
        '<w:tr><w:trPr><w:cantSplit/></w:trPr>' +
        row
          .map((cell, i) => {
            const content = render(cell)
            const props =
              '<w:tcPr><w:tcW w:type="dxa" w:w="' +
              cols[i] +
              '"/><w:tcBorders>' +
              edges.map(noBorder).join('') +
              '</w:tcBorders><w:tcMar>' +
              padding +
              '</w:tcMar><w:vAlign w:val="center"/></w:tcPr>'
            return (
              '<w:tc>' + props + content + (content.endsWith('</w:p>') ? '' : '<w:p/>') + '</w:tc>'
            )
          })
          .join('') +
        '</w:tr>',
    )
    .join('')
  const borders = [...edges, 'insideH', 'insideV'].map(noBorder).join('')
  return (
    '<w:tbl><w:tblPr><w:tblW w:type="dxa" w:w="' +
    width +
    '"/><w:tblBorders>' +
    borders +
    '</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>' +
    grid +
    '</w:tblGrid>' +
    body +
    '</w:tbl>' +
    afterTable
  )
}

export async function staticHtmlChunkDocx(html: string): Promise<Uint8Array | null> {
  if (html.length > 2 * 1024 * 1024) return null
  let remaining = 50000
  function render(root: Html.ParentNode, depth: number, base: string): string {
    const blocks: string[] = []
    let runs = ''
    let space = false
    // Defer closing the run until the next text node so a trailing space
    // stays in its own style and whitespace at the end of a line is dropped.
    let lineStart = true
    function flush() {
      if (runs) {
        if (!lineStart) runs += '</w:t></w:r>'
        const cell = 'tagName' in root
        const followsTable = blocks.at(-1)?.endsWith(afterTable)
        const before = cell ? 0 : twips(followsTable ? 2 : 16)
        const after = cell ? ' w:after="0"' : followsTable ? '' : ' w:after="' + twips(16) + '"'
        const props =
          '<w:pPr>' +
          (cell ? '<w:keepNext/>' : '') +
          '<w:spacing w:before="' +
          before +
          '"' +
          after +
          '/></w:pPr>'
        const eastAsia = /[\u3000-\u9fff]/.test(runs) ? 'SimSun' : 'Times New Roman'
        const font =
          '<w:rFonts w:ascii="Times New Roman" w:eastAsia="' +
          eastAsia +
          '" w:hAnsi="Times New Roman"/><w:noProof/><w:color w:val="000000"/><w:sz w:val="' +
          size +
          '"/>'
        blocks.push('<w:p>' + props + runs.replaceAll('<w:rPr>', '<w:rPr>' + font) + '</w:p>')
      }
      runs = ''
      space = false
      lineStart = true
    }
    function visit(node: Html.ChildNode, level: number, fmt: string) {
      if (--remaining < 0 || level > 96) throw Error('altChunk HTML too complex')
      if ('value' in node) {
        const text = node.value.replace(/[ \t\r\n\f]+/g, ' ')
        const content = text.replace(/^ | $/g, '')
        if (content) {
          if (!lineStart && space) runs += ' '
          if (!lineStart) runs += '</w:t></w:r>'
          const prefix = !lineStart && !space && text.startsWith(' ') ? ' ' : ''
          runs +=
            '<w:r>' +
            '<w:rPr>' +
            fmt +
            '</w:rPr>' +
            '<w:t xml:space="preserve">' +
            prefix +
            escapeXmlText(content)
          lineStart = false
        }
        space = text.endsWith(' ')
        return
      }
      if (!visible(node)) return
      const tag = node.tagName
      if (tag === 'br') {
        if (!lineStart) runs += '</w:t></w:r>'
        runs += '<w:r><w:br/></w:r>'
        lineStart = true
        return
      }
      if (tag === 'table') {
        flush()
        blocks.push(
          tableXml(node, (cell) =>
            render(cell, level + 3, fmt + (cell.tagName === 'th' ? '<w:b/>' : '')),
          ),
        )
        return
      }
      const isBlock = block.test(tag)
      if (isBlock) flush()
      const style = properties.get(tag) ?? ''
      const childFmt = fmt.includes(style) ? fmt : fmt + style
      for (const child of node.childNodes) visit(child, level + 1, childFmt)
      if (isBlock) flush()
    }
    for (const node of root.childNodes) visit(node, depth, base)
    flush()
    return blocks.join('')
  }
  const body = render(parse(html), 0, '')
  if (!body) return null
  const z = new JSZip()
  z.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  )
  z.file(
    '_rels/.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rDoc" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  )
  z.file(
    'word/document.xml',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      body +
      '</w:body></w:document>',
  )
  return z.generateAsync({ type: 'uint8array' })
}
