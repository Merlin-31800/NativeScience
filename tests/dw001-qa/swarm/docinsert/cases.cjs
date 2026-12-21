// R8-03. The only intended document change is one paragraph after "left".
const assert = require('node:assert/strict')
const { DOMParser } = require('@xmldom/xmldom')
const JSZip = require('jszip')

const children = (node) => Array.from(node.childNodes).filter((c) => c.nodeType === 1)
const tags = (node, name) => Array.from(node.getElementsByTagName('w:' + name))
const text = (p) =>
  tags(p, 't')
    .map((t) => t.textContent)
    .join('')
const marked = (run, name) =>
  tags(run, name).some((tag) => !/^(0|false|off)$/i.test(tag.getAttribute('w:val')))

async function inspect(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const xml = await zip.file('word/document.xml').async('string')
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  const body = children(tags(doc, 'body')[0])
  const styles = await zip.file('word/styles.xml').async('string')
  return { body, styles }
}

module.exports = [
  {
    name: 'insert_content',
    prompt:
      '在第一段 left 后插入一段，加粗的 B、一个制表符、斜体的 42。保留 middle 的加粗和其余段落原样。',
    args: { afterBlockIndex: 0, html: '<p><b>B</b><span data-tab></span><i>42</i></p>' },
    async verify({ before, after, output, side }) {
      const editorReceipt = /^Inserted 1 block\(s\) after block 0\./
      assert.equal(typeof output, 'string')
      // The closed-file tool emits a commit receipt. The editor identifies the insertion site.
      if (side !== 'local' || output !== 'applied') assert.match(output, editorReceipt)
      const source = await inspect(before)
      const saved = await inspect(after)
      const p = source.body.filter((n) => n.nodeName === 'w:p')
      assert.deepEqual(p.map(text), ['left', 'middle', 'right'])
      assert(marked(p[1], 'b'), 'middle must already be bold')
      const original = saved.body.slice()
      const [inserted] = original.splice(1, 1)
      assert.equal(inserted.nodeName, 'w:p')
      assert.deepEqual(
        original.map(String),
        source.body.map(String),
        'original paragraphs or section changed',
      )
      assert.equal(saved.styles, source.styles, 'styles.xml changed')
      assert(children(inserted).every((n) => ['w:pPr', 'w:r'].includes(n.nodeName)))
      const runs = children(inserted).filter((n) => n.nodeName === 'w:r')
      const tokens = runs.flatMap((run) =>
        children(run)
          .filter((n) => n.nodeName !== 'w:rPr')
          .map((n) => ({
            value: n.nodeName === 'w:t' ? n.textContent : n.nodeName,
            bold: marked(run, 'b'),
            italic: marked(run, 'i'),
          })),
      )
      assert.deepEqual(
        tokens.map((t) => t.value),
        ['B', 'w:tab', '42'],
      )
      assert.deepEqual(tokens[0], { value: 'B', bold: true, italic: false })
      assert.deepEqual(tokens[2], { value: '42', bold: false, italic: true })
    },
  },
]
