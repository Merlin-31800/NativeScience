// R8-27. Each run must start with the three original paragraphs, not an edited sample.
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
const args = {
  afterBlockIndex: 1,
  text: '示例 A & B\nSecond line',
  anchor: 'page',
  wrap: 'none',
  x: '240px',
  y: '150px',
  width: '216px',
  height: '96px',
  bold: true,
  align: 'right',
  fontSize: '13.5pt',
  color: '#7533AC',
  fill: '#F3EEDC',
  borderColor: '#198154',
}
const all = (node, tag) => Array.from(node.getElementsByTagName(tag))
function one(node, tag) {
  const items = all(node, tag)
  assert.equal(items.length, 1, tag)
  return items[0]
}
const children = (node) => Array.from(node.childNodes).filter((n) => n.nodeType === 1)
async function read(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const xml = await zip.file('word/document.xml').async('string')
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  const body = one(doc, 'w:body')
  return { body, blocks: children(body) }
}

async function verify({ before, after, output, side }) {
  assert(['up', 'local'].includes(side))
  const receipt =
    'Inserted a 216x96px text box after block 1 (it is block 2; later indexes shifted by one).'
  assert(output === receipt || (side === 'local' && output === 'applied'), String(output))
  const source = await read(before)
  const { body, blocks } = await read(after)
  assert.deepEqual(
    source.blocks.map((n) => n.tagName),
    ['w:p', 'w:p', 'w:p', 'w:sectPr'],
  )
  assert.deepEqual(
    source.blocks.slice(0, 3).map((n) => one(n, 'w:t').textContent),
    ['left', 'middle', 'right'],
  )
  assert.deepEqual(
    blocks.map((n) => n.tagName),
    ['w:p', 'w:p', 'w:p', 'w:p', 'w:sectPr'],
  )
  const retained = [blocks[0], blocks[1], blocks[3], blocks[4]]
  const normalize = (node) => String(node).replace(/ xml:space="preserve"/g, '')
  assert.deepEqual(
    retained.map(normalize),
    source.blocks.map(normalize),
    'surrounding content or section changed',
  )
  one(retained[1], 'w:b')
  const anchor = one(blocks[2], 'wp:anchor')
  assert.equal(one(body, 'wp:anchor'), anchor)
  assert.equal(all(body, 'wp:inline').length, 0)
  one(anchor, 'wp:wrapNone')
  one(anchor, 'a:noAutofit')
  for (const [axis, pixels] of [
    ['H', 240],
    ['V', 150],
  ]) {
    const position = one(anchor, 'wp:position' + axis)
    assert.equal(position.getAttribute('relativeFrom'), 'page')
    assert.equal(one(position, 'wp:posOffset').textContent, String(pixels * 9525))
  }
  for (const tag of ['wp:extent', 'a:ext']) {
    const extent = one(anchor, tag)
    assert.equal(extent.getAttribute('cx'), String(216 * 9525))
    assert.equal(extent.getAttribute('cy'), String(96 * 9525))
  }
  assert.equal(one(anchor, 'a:xfrm').getAttribute('rot') || '0', '0')
  assert.deepEqual(
    all(anchor, 'a:srgbClr').map((n) => n.getAttribute('val')),
    ['F3EEDC', '198154'],
  )
  // The DrawingML choice and the VML fallback describe the same shape.
  const rich = one(anchor, 'w:txbxContent')
  const fallback = one(one(blocks[2], 'mc:Fallback'), 'v:rect')
  assert.equal(all(body, 'w:txbxContent').length, 2)
  assert.equal(String(one(fallback, 'w:txbxContent')), String(rich))
  assert.equal(
    fallback.getAttribute('style'),
    'position:absolute;margin-left:180pt;margin-top:112.5pt;width:162pt;height:72pt',
  )
  const lines = all(rich, 'w:p')
  assert.deepEqual(
    lines.map((p) => one(p, 'w:t').textContent),
    args.text.split('\n'),
  )
  for (const p of lines) {
    assert(!['0', 'false', 'off'].includes(one(p, 'w:b').getAttribute('w:val')))
    assert.equal(one(p, 'w:sz').getAttribute('w:val'), '27')
    assert.equal(one(p, 'w:color').getAttribute('w:val'), '7533AC')
    assert.equal(one(p, 'w:jc').getAttribute('w:val'), 'right')
  }
}

module.exports = [
  {
    name: 'insert_text_box',
    prompt:
      '第二段后插入宽 216、高 96 像素文本框，距页面左边 240、上边 150 像素，不环绕。两段文字为“示例 A & B”和“Second line”，右对齐、13.5 磅加粗，字色 #7533AC，填充 #F3EEDC，边框 #198154。保留正文。',
    args,
    verify,
  },
]
