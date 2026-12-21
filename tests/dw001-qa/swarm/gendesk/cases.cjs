'use strict'
const assert = require('node:assert/strict')
const { deflateSync, crc32 } = require('node:zlib')
const { DOMParser } = require('@xmldom/xmldom')
const JSZip = require('jszip')
const path = require('node:path').posix

// Offline provider fixture. One blue, horizontal 640×360 image, no external download.
function geometry() {
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const chunk = (type, data) => {
    const raw = Buffer.concat([Buffer.from(type), data])
    return Buffer.concat([u32(data.length), raw, u32(crc32(raw))])
  }
  const raw = Buffer.alloc(360 * (1 + 640 * 3))
  for (let y=0; y<360; y++) for (let x=0; x<640; x++) {
    const offset = y*1921+1+x*3
    raw.writeUIntBE(Math.abs(x-320)+Math.abs(y-180)<150 ? 0x0048ae : 0x83c6ff, offset, 3)
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR', Buffer.concat([u32(640),u32(360),Buffer.from([8,2,0,0,0])])),
    chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))
  ])
}
const imageBytes = geometry()
const args = {prompt:'Blue geometric illustration, landscape format.',aspectRatio:'16:9',maxWidthPx:320}
async function inspect(bytes) {
  const zip = await JSZip.loadAsync(bytes,{checkCRC32:true})
  const xml = async name => new DOMParser().parseFromString(await zip.file(name).async('string'),'application/xml')
  const doc = await xml('word/document.xml')
  const text = Array.from(doc.getElementsByTagName('w:t'),n=>n.textContent).join('')
  return {zip,xml,doc,text}
}

module.exports = [{
  name:'generate_image',
  prompt:'请生成一张横向蓝色几何图并插入光标处，不要搜索现有图片。',
  args,
  imageBytes,
  providers:{
    async aiGenerateImage(request) {
      assert.deepEqual(request, {prompt:args.prompt,aspectRatio:args.aspectRatio})
      return {url:'https://fixture.invalid/generated.png'}
    }
  },
  async verify({before,after,output,side}){
    assert(Buffer.isBuffer(before) && Buffer.isBuffer(after))
    if (side==='local') {
      // The production registry explicitly has no authorized image-generation service.
      assert.match(output,/no image-generation provider/i)
      assert.match(output,/No image was inserted/)
      assert.doesNotMatch(output,/use docx_image_search/i)
      assert(before.equals(after))
      return
    }
    assert.equal(side,'up')
    assert.match(output,/Inserted the image \(320×180px\)\./)
    const a = await inspect(before), b = await inspect(after)
    assert.equal(a.doc.getElementsByTagName('w:drawing').length,0)
    assert.equal(b.doc.getElementsByTagName('w:drawing').length,1)
    assert.equal(b.text,a.text)
    const only = list => { assert.equal(list.length,1); return list[0] }
    const extent = only(b.doc.getElementsByTagName('wp:extent'))
    assert.equal(extent.getAttribute('cx'), String(320*9525))
    assert.equal(extent.getAttribute('cy'), String(180*9525))
    const blip = only(b.doc.getElementsByTagName('a:blip'))
    assert(!blip.hasAttribute('r:link'))
    const embed = blip.getAttribute('r:embed')
    assert(embed)
    const links = await b.xml('word/_rels/document.xml.rels')
    const rel = only(Array.from(links.getElementsByTagName('Relationship')).filter(n=>n.getAttribute('Id')===embed))
    assert.match(rel.getAttribute('Type'),/\/image$/)
    assert.notEqual(rel.getAttribute('TargetMode'),'External')
    const media = only(b.zip.file(/^word\/media\/[^/]+$/))
    assert.equal(media.name,path.join('word',rel.getAttribute('Target')))
    assert((await media.async('nodebuffer')).equals(imageBytes))
  }
}]
