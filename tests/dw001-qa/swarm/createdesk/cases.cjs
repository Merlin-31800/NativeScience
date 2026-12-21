// R8-30. The driver must supply the new file as 'after' and keep the source separately.
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
const title = 'size'
const first = '阶段一'
const bold = '复核通过'
const label = '状态：'
const text = (node) => Array.from(node.getElementsByTagName('w:t'), (t) => t.textContent).join('')

module.exports = [
  {
    name: 'create_document',
    prompt:
      '新建一个名为“size”的独立 Word 文档，第一段写“阶段一”，第二段写“状态：复核通过”，仅“复核通过”加粗。保留当前文档。',
    args: {
      type: 'docx',
      title,
      content: '<p>阶段一</p><p>状态：<b>复核通过</b></p>',
    },
    async verify({ before, after, output, side }) {
      assert(Buffer.isBuffer(before) && Buffer.isBuffer(after))
      assert(
        !after.equals(before),
        'A new file, not the previous active document, must be measured.',
      )
      assert.equal(typeof output, 'string')
      if (side === 'local') {
        assert.match(output, /Created DOCX with 2 blocks \(full-formatting content mode\)/)
      } else {
        assert.equal(side, 'up')
        assert.match(output, /Created the new document/)
        assert(output.includes(title))
      }
      const zip = await JSZip.loadAsync(after, { checkCRC32: true })
      const document = new DOMParser().parseFromString(
        await zip.file('word/document.xml').async('string'),
        'application/xml',
      )
      const paragraphs = Array.from(document.getElementsByTagName('w:p'))
      assert.deepEqual(paragraphs.map(text), [first, label + bold])
      const styled = Array.from(document.getElementsByTagName('w:r')).filter((run) => {
        const mark = run.getElementsByTagName('w:b')[0]
        return mark && !['0', 'false', 'off'].includes(mark.getAttribute('w:val'))
      })
      assert.equal(styled.map(text).join(''), bold)
    },
  },
]
