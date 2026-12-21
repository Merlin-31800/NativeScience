const JSZip = require('jszip')
const target = (k) => ({ blockIndexes: [k] })
const field = (k, type, args, result) => ({
  op: 'insertField',
  target: target(k),
  type,
  args,
  ...(result ? { result } : {}),
})
const citation =
  'ZOTERO_ITEM CSL_CITATION ' +
  JSON.stringify({
    citationID: 'local-1',
    citationItems: [{ id: 111, itemData: { title: '示例 & "Q"', type: 'book', id: 111 } }],
    properties: { formattedCitation: '[1]', plainCitation: '[1]' },
  })
const bookmark = { op: 'insertBookmark', target: target(2), name: 'FigB' }
const ops = [
  field(1, 'SEQ', 'Figure \\* ARABIC'),
  field(2, 'SEQ', 'Figure \\* ARABIC'),
  bookmark,
  field(0, 'REF', 'FigB \\h'),
  field(3, 'PAGEREF', 'FigB \\h', '1'),
  field(4, 'ADDIN', citation, '[1]'),
]
const prompt =
  '给两张图编号，书签 FigB 放第三段。正文引用该图，页码作为可刷新的域，文末插入给定的 Zotero 引用。'
async function seed(blank) {
  const z = await JSZip.loadAsync(blank)
  const part = 'word/document.xml'
  const xml = await z.file(part).async('string')
  const body = ['见', '图', '图', '所在页', '数据来源', '附录']
    .map((t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>')
    .join('')
  z.file(part, xml.replace(/<w:body>[\s\S]*?(?=<w:sectPr)/, '<w:body>' + body), {
    date: new Date('2020-01-01T00:00:00Z'),
  })
  return z.generateAsync({ type: 'nodebuffer' })
}
module.exports = { seed, ops, prompt, field, citation, bookmark }
