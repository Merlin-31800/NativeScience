// R8-04. Distinct relationships, pixels and drawing ids let the oracle
// distinguish the requested second picture from an arbitrary retained image.
const assert = require('node:assert/strict')
const { crc32, deflateSync } = require('node:zlib')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')

const body = 'word/document.xml'
const rels = 'word/_rels/document.xml.rels'
const imageRel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'
const png = (rgb) => {
  const word = (n) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  const chunk = (name, bytes) => {
    const data = Buffer.concat([Buffer.from(name), bytes])
    return Buffer.concat([word(bytes.length), data, word(crc32(data))])
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([word(1), word(1), Buffer.from([8, 2, 0, 0, 0])])),
    chunk('IDAT', deflateSync(Buffer.from([0, ...rgb]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
const pixels = [png([255, 0, 0]), png([0, 0, 255])]
const drawing = (id) =>
  [
    '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">',
    '<wp:extent cx="152400" cy="152400"/>',
    '<wp:docPr id="' + id + '" name="Marker ' + id + '"/>',
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">',
    '<pic:pic><pic:nvPicPr><pic:cNvPr id="' +
      id +
      '" name="marker' +
      id +
      '.png"/><pic:cNvPicPr/></pic:nvPicPr>',
    '<pic:blipFill><a:blip r:embed="rMarker' +
      id +
      '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>',
    '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="152400" cy="152400"/></a:xfrm>',
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>',
    '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>',
  ].join('')
const xml = async (zip, key) => zip.file(key).async('string')
const parse = (s) => new DOMParser().parseFromString(s, 'application/xml')
const list = (el, tag) => Array.from(el.getElementsByTagName(tag))
const attr = (el, tag, key) => list(el, tag).map((node) => node.getAttribute(key))
const text = (el) =>
  list(el, 'w:t')
    .map((n) => n.textContent)
    .join('')

async function seed(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const doc = await xml(zip, body)
  const paragraphs = list(parse(doc), 'w:p')
  assert.deepEqual(paragraphs.map(text), ['left', 'middle', 'right'])
  assert.equal(list(parse(doc), 'w:drawing').length, 0)
  let i = 0
  zip.file(
    body,
    doc.replace(/<\/w:p>/g, (end) => (++i === 2 ? drawing(1) + drawing(2) + end : end)),
  )
  let rel = await xml(zip, rels)
  for (const id of [1, 2]) {
    const path = 'media/marker' + id + '.png'
    assert(!zip.file('word/' + path))
    assert(!rel.includes('rMarker' + id))
    zip.file('word/' + path, pixels[id - 1], { createFolders: false })
    rel = rel.replace(
      '</Relationships>',
      '<Relationship Id="rMarker' +
        id +
        '" Type="' +
        imageRel +
        '" Target="' +
        path +
        '"/></Relationships>',
    )
  }
  zip.file(rels, rel)
  const types = await xml(zip, '[Content_Types].xml')
  if (!/Extension="png"/i.test(types))
    zip.file(
      '[Content_Types].xml',
      types.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>'),
    )
  return zip.generateAsync({ type: 'nodebuffer' })
}

async function verify({ before, after, output, side }) {
  assert(['local', 'up'].includes(side))
  assert.equal(typeof output, 'string')
  if (side === 'up' || output.startsWith('Replaced blocks')) {
    assert.match(output, /^Replaced blocks 1-1 with 1 block/)
    assert.match(output, /\b1 picture\(s\).*deleted/)
  } else if (process.env.DW_EXPECT_WARNING === '0') {
    // Explicitly for replaying the pre-integration baseline on its isolated branch.
    assert.equal(output, 'applied')
  } else {
    assert.deepEqual(JSON.parse(output), { status: 'applied', deletedPictures: 1 })
  }
  const [base, saved] = await Promise.all(
    [before, after].map((bytes) => JSZip.loadAsync(bytes, { checkCRC32: true })),
  )
  const [src, dst] = await Promise.all(
    [base, saved].map(async (zip) => parse(await xml(zip, body))),
  )
  const oldP = list(src, 'w:p'),
    newP = list(dst, 'w:p')
  assert.deepEqual(oldP.map(text), ['left', 'middle', 'right'])
  assert.deepEqual(newP.map(text), ['left', 'Revised', 'right'])
  for (const n of [0, 2]) assert.equal(newP[n].toString(), oldP[n].toString())
  assert.equal(list(dst, 'w:sectPr')[0].toString(), list(src, 'w:sectPr')[0].toString())
  assert.deepEqual(attr(oldP[1], 'a:blip', 'r:embed'), ['rMarker1', 'rMarker2'])
  assert.equal(list(dst, 'w:drawing').length, 1)
  assert.deepEqual(attr(newP[1], 'a:blip', 'r:embed'), ['rMarker2'])
  assert.deepEqual(attr(newP[1], 'wp:docPr', 'id'), ['2'])
  assert.equal(list(newP[1], 'w:drawing')[0].toString(), list(oldP[1], 'w:drawing')[1].toString())
  const relationships = list(parse(await xml(saved, rels)), 'Relationship')
  const keep = relationships.filter((r) => r.getAttribute('Id') === 'rMarker2')
  assert.equal(keep.length, 1)
  assert.equal(keep[0].getAttribute('Type'), imageRel)
  assert.equal(keep[0].getAttribute('Target'), 'media/marker2.png')
  assert.notEqual(keep[0].getAttribute('TargetMode'), 'External')
  assert.deepEqual(await saved.file('word/media/marker2.png').async('nodebuffer'), pixels[1])
  assert.equal(
    list(newP[1], 'w:r').filter((r) => text(r) === 'Revised' && list(r, 'w:b').length === 1).length,
    1,
  )
}

module.exports = [
  {
    name: 'replace_blocks',
    prompt:
      '只替换第 2 段为加粗的 Revised，后面只保留该段第二张蓝图，删除第一张红图。不得改动其余段落。告知删图数量。',
    args: {
      startBlockIndex: 1,
      endBlockIndex: 1,
      html: '<p><b>Revised</b><img src="doc:1.1"></p>',
    },
    seed,
    verify,
  },
]
