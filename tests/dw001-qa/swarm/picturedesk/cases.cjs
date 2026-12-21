// R8-28 and R8-29. The same 800x400 PNG is used by the offline cell test.
const assert = require('node:assert/strict')
const { crc32, deflateSync } = require('node:zlib')
const { posix } = require('node:path')
const { DOMParser } = require('@xmldom/xmldom')
const JSZip = require('jszip')

function png() {
  const u32 = (x) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(x)
    return b
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    return Buffer.concat([u32(data.length), body, u32(crc32(body))])
  }
  const rows = Buffer.alloc(101 * 400)
  for (let y = 0; y < 400; y++) {
    const start = y * 101 + 1 + (y < 200 ? 0 : 50)
    rows.fill(255, start, start + 50)
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([u32(800), u32(400), Buffer.from([1, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
const bytes = png()
const url = 'data:image/png;base64,' + bytes.toString('base64')
const altText = '图 1 & 2 <PNG>'
const elements = (root, name) => Array.from(root.getElementsByTagName(name))
const only = (root, name) => {
  const a = elements(root, name)
  assert.equal(a.length, 1, name)
  return a[0]
}
const attr = (node, name) => node.getAttribute(name)
async function xml(zip, path) {
  return new DOMParser().parseFromString(await zip.file(path).async('string'), 'application/xml')
}
async function checkDrawing(zip, doc, width, height, floating) {
  const drawing = only(doc, 'w:drawing')
  const frame = only(drawing, floating ? 'wp:anchor' : 'wp:inline')
  assert.equal(elements(drawing, floating ? 'wp:inline' : 'wp:anchor').length, 0)
  for (const node of [only(frame, 'wp:extent'), only(only(frame, 'a:xfrm'), 'a:ext')]) {
    assert.equal(Number(attr(node, 'cx')), width * 9525)
    assert.equal(Number(attr(node, 'cy')), height * 9525)
  }
  if (floating) {
    assert.equal(attr(only(frame, 'wp:docPr'), 'descr'), altText)
    only(frame, 'wp:wrapSquare')
    for (const [axis, px] of [
      ['H', 24],
      ['V', 12],
    ]) {
      const pos = only(frame, 'wp:position' + axis)
      assert.equal(attr(pos, 'relativeFrom'), 'page')
      assert.equal(Number(only(pos, 'wp:posOffset').textContent), px * 9525)
    }
  }
  const blip = only(frame, 'a:blip')
  assert(!attr(blip, 'r:link'))
  const id = attr(blip, 'r:embed')
  assert(id)
  const rels = await xml(zip, 'word/_rels/document.xml.rels')
  const matches = elements(rels, 'Relationship').filter((r) => attr(r, 'Id') === id)
  assert.equal(matches.length, 1)
  assert.match(attr(matches[0], 'Type'), /\/image$/)
  assert.notEqual(attr(matches[0], 'TargetMode'), 'External')
  const target = posix.resolve('/word', attr(matches[0], 'Target')).slice(1)
  assert.match(target, /^word\/media\/[^/]+\.png$/i)
  assert.deepEqual(
    zip.file(/^word\/media\/[^/]+$/).map((e) => e.name),
    [target],
  )
  assert.deepEqual(await zip.file(target).async('nodebuffer'), bytes)
  const types = await xml(zip, '[Content_Types].xml')
  assert(
    elements(types, 'Default').some(
      (n) => attr(n, 'Extension') === 'png' && attr(n, 'ContentType') === 'image/png',
    ) ||
      elements(types, 'Override').some(
        (n) => attr(n, 'PartName') === '/' + target && attr(n, 'ContentType') === 'image/png',
      ),
  )
}
function verify(floating) {
  return async ({ before, after, output, side }) => {
    assert.notDeepEqual(before, after)
    assert.equal(
      output,
      side === 'local'
        ? 'applied'
        : floating
          ? 'Inserted the floating picture (320x160px) after block 1.'
          : 'Inserted the image (320×160px).',
    )
    const zip = await JSZip.loadAsync(after, { checkCRC32: true })
    const doc = await xml(zip, 'word/document.xml')
    await checkDrawing(zip, doc, 320, 160, floating)
    const paras = elements(doc, 'w:p')
    const runs = paras.map((p) =>
      elements(p, 'w:t')
        .map((n) => n.textContent)
        .join(''),
    )
    assert.deepEqual(
      runs,
      floating ? ['left', 'middle', '', 'right'] : ['left', 'middle', 'right', ''],
    )
    assert.equal(elements(paras[floating ? 2 : 3], 'w:drawing').length, 1)
    const bold = only(paras[1], 'w:b')
    assert(!['false', '0', 'off'].includes(attr(bold, 'w:val')))
    const source = await JSZip.loadAsync(before)
    for (const f of source.file(/.+/)) {
      if (
        ['word/document.xml', 'word/_rels/document.xml.rels', '[Content_Types].xml'].includes(
          f.name,
        )
      )
        continue
      assert.deepEqual(
        await zip.file(f.name).async('nodebuffer'),
        await f.async('nodebuffer'),
        f.name,
      )
    }
  }
}

module.exports = [
  {
    name: 'insert_picture',
    prompt:
      '在第二段后插入提供的浮图，宽 320 像素，按页面左 24 上 12 像素定位，四周环绕，替代文字为“图 1 & 2 <PNG>”。',
    args: {
      afterBlockIndex: 1,
      url,
      width: '320px',
      altText,
      float: { anchor: 'page', x: '24px', y: '12px', wrap: 'square' },
    },
    verify: verify(true),
  },
  {
    name: 'insert_image',
    prompt: '将提供的 800×400 PNG 等比缩小至最大宽度 320 像素，插在文末。',
    args: { url, maxWidthPx: 320 },
    upArgs: { url: 'https://fixture.invalid/pic.png', maxWidthPx: 320 },
    png: bytes,
    verify: verify(false),
  },
]
module.exports.checkDrawing = checkDrawing
