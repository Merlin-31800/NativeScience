const JSZip = require('jszip')
const { buildBlankDocx } = require('../../../../src/packages/docx-engine/blank.ts')
async function seed() {
  const z = await JSZip.loadAsync(await buildBlankDocx())
  const xml = await z.file('word/document.xml').async('string')
  const paras =
    '<w:p><w:r><w:t>摘要</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章　材料与表征</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>样品 A2</w:t></w:r></w:p>'
  z.file('word/document.xml', xml.replace('<w:p/>', paras))
  z.forEach((_, part) => {
    part.date = new Date(2020, 0, 1)
  })
  return z.generateAsync({ type: 'nodebuffer' })
}
const cases = [
  {
    name: 'insert_section_break',
    prompt: '摘要后分节，正文另起一页。',
    args: { afterBlockIndex: 0, type: 'nextPage' },
  },
  {
    name: 'set_page_setup',
    prompt: '前置页用大写罗马数字从 1 开始，A4 纸，装订线 0.5 厘米。',
    args: {
      section: 0,
      paper: 'A4',
      margins: { left: '3cm', right: '2.5cm', top: '2.5cm', bottom: '2.5cm', gutter: '0.5cm' },
      pageNumberFormat: 'upperRoman',
      pageNumberStart: 1,
    },
  },
  {
    name: 'set_page_setup',
    prompt: '正文从 1 重新编号，使用十进制数字，区分首页。',
    args: { section: 1, pageNumberFormat: 'decimal', pageNumberStart: 1, titlePg: true },
  },
  {
    name: 'set_header_footer',
    prompt: '默认页脚写入两行，第一行页码，第二行总页数。',
    args: { kind: 'footer', view: 'default', text: '第 {PAGE} 页\\n共 {NUMPAGES} 页' },
  },
  {
    name: 'set_header_footer',
    prompt: '偶数页页眉显示论文题目。',
    args: { kind: 'header', view: 'even', text: '材料性能研究' },
  },
  {
    name: 'set_header_footer',
    prompt: '首页页脚保留页码。',
    args: { kind: 'footer', view: 'first', text: '{PAGE}' },
  },
]
module.exports = { seed, cases }
