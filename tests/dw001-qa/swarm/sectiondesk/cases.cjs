// DW-001 R8-21,22,23,26. Independent OOXML fixtures and checks for the two UI drivers.
const assert = require('node:assert/strict')
const { posix } = require('node:path')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')

const document = 'word/document.xml'
const rels = 'word/_rels/document.xml.rels'
const types = '[Content_Types].xml'
const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships'
const mime = (kind) =>
  'application/vnd.openxmlformats-officedocument.wordprocessingml.' + kind + '+xml'
const attr = (el, name) => el.getAttribute(name)
const all = (el, name) => Array.from(el.getElementsByTagName(name))
const xml = async (z, p) => {
  assert(z.file(p), 'missing ' + p)
  return new DOMParser().parseFromString(await z.file(p).async('string'), 'application/xml')
}
function one(el, name, where = () => true) {
  const hits = all(el, name).filter(where)
  assert.equal(hits.length, 1, name + ' count')
  return hits[0]
}

// Build existing relationships directly. Do not use a successful tool result as a prerequisite.
async function withPart(bytes, kind) {
  const zip = await JSZip.loadAsync(bytes)
  const tag = kind === 'header' ? 'hdr' : 'ftr'
  const dest = kind + '1.xml'
  const picture = kind === 'footer'
  const image =
    '<w:r><w:pict><v:shape id="seal" style="width:9pt;height:9pt"><v:imagedata r:id="rIdLogo"/></v:shape></w:pict></w:r>'
  zip.file(
    'word/' + dest,
    `<w:${tag} xmlns:w="${w}" xmlns:r="${r}" xmlns:v="urn:schemas-microsoft-com:vml"><w:p><w:r><w:t>KEEP-${kind}</w:t></w:r>${picture ? image : ''}</w:p></w:${tag}>`,
  )
  if (picture) {
    zip.file(
      'word/_rels/footer1.xml.rels',
      `<Relationships xmlns="${pkg}"><Relationship Id="rIdLogo" Type="${r}/image" Target="media/seal.png"/></Relationships>`,
    )
    zip.file(
      'word/media/seal.png',
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    )
  }
  const content = await zip.file(types).async('string')
  const png = picture ? '<Override PartName="/word/media/seal.png" ContentType="image/png"/>' : ''
  zip.file(
    types,
    content.replace(
      '</Types>',
      `<Override PartName="/word/${dest}" ContentType="${mime(kind)}"/>${png}</Types>`,
    ),
  )
  const references = await zip.file(rels).async('string')
  zip.file(
    rels,
    references.replace(
      '</Relationships>',
      `<Relationship Id="rIdKeep" Type="${r}/${kind}" Target="${dest}"/></Relationships>`,
    ),
  )
  const body = await zip.file(document).async('string')
  zip.file(
    document,
    body.replace('<w:sectPr>', `<w:sectPr><w:${kind}Reference w:type="default" r:id="rIdKeep"/>`),
  )
  return pack(zip)
}

// Keep timestamps stable if the two drivers seed separately from identical input.
function pack(zip) {
  zip.forEach((_, entry) => {
    entry.date = new Date('2020-01-01T00:00:00Z')
  })
  return zip.generateAsync({ type: 'nodebuffer' })
}

async function twoSections(bytes) {
  const zip = await JSZip.loadAsync(bytes)
  const original = await zip.file(document).async('string')
  const first =
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1200" w:bottom="1200" w:left="900" w:right="900" w:header="600" w:footer="600" w:gutter="60"/><w:pgNumType w:start="7"/></w:sectPr>'
  const second =
    '<w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="144"/></w:sectPr>'
  zip.file(
    document,
    original
      .replace(/<w:sectPr>[\s\S]*?<\/w:sectPr>/, second)
      .replace('</w:p>', '</w:p><w:p><w:pPr>' + first + '</w:pPr></w:p>'),
  )
  return pack(zip)
}

async function part(zip, section, kind, view) {
  const ref = one(section, 'w:' + kind + 'Reference', (el) => attr(el, 'w:type') === view)
  const id = attr(ref, 'r:id')
  assert(id)
  const rel = one(await xml(zip, rels), 'Relationship', (el) => attr(el, 'Id') === id)
  assert.equal(attr(rel, 'Type'), r + '/' + kind)
  assert.notEqual(attr(rel, 'TargetMode'), 'External')
  const target = posix.resolve('/word', attr(rel, 'Target'))
  assert(target.startsWith('/word/'))
  const type = one(await xml(zip, types), 'Override', (el) => attr(el, 'PartName') === target)
  assert.equal(attr(type, 'ContentType'), mime(kind))
  return xml(zip, target.slice(1))
}

async function inspect({ before, after, output, side }, receipt, allowed = []) {
  assert.equal(typeof output, 'string')
  if (side === 'local') assert.equal(output, 'applied')
  else {
    assert.equal(side, 'up')
    assert.match(output, receipt)
  }
  const original = await JSZip.loadAsync(before, { checkCRC32: true })
  const zip = await JSZip.loadAsync(after, { checkCRC32: true })
  const files = (z) => Object.keys(z.files).filter((f) => !z.files[f].dir)
  for (const f of files(original)) {
    assert(zip.file(f), 'lost ' + f)
    if (f === document || allowed.includes(f)) continue
    assert.deepEqual(
      await zip.file(f).async('nodebuffer'),
      await original.file(f).async('nodebuffer'),
      f,
    )
  }
  const body = one(await xml(zip, document), 'w:body')
  const paras = all(body, 'w:p')
  assert.deepEqual(
    paras.filter((el) => all(el, 'w:t').length).map((el) => el.textContent),
    ['left', 'middle', 'right'],
  )
  one(
    paras.find((el) => el.textContent === 'middle'),
    'w:b',
  )
  const sections = all(body, 'w:sectPr')
  const originalBody = one(await xml(original, document), 'w:body')
  const textParas = (node) =>
    all(node, 'w:p')
      .filter((p) => all(p, 'w:t').length)
      .map((p) => p.toString())
  assert.deepEqual(textParas(body), textParas(originalBody), 'body markup changed')
  const old = all(originalBody, 'w:sectPr')
  return {
    zip,
    sections,
    paras,
    old,
    added: files(zip).filter((f) => !original.file(f)),
  }
}

module.exports = [
  {
    name: 'set_header_footer',
    prompt: '仅首页页脚写入“第 {PAGE} 页”，使用动态页码，保留默认页脚和其中的图片。',
    args: { kind: 'footer', view: 'first', text: '第 {PAGE} 页' },
    seed: (bytes) => withPart(bytes, 'footer'),
    async verify(result) {
      const { zip, sections, added } = await inspect(
        result,
        /^Updated the footer \(first-page variant\)\.$/,
        [types, rels],
      )
      assert.equal(sections.length, 1)
      assert.equal(added.length, 1)
      assert.match(added[0], /^word\/footer\d+\.xml$/)
      const [section] = sections
      for (const [file, tag] of [
        [types, 'Override'],
        [rels, 'Relationship'],
      ]) {
        const original = await JSZip.loadAsync(result.before)
        const previous = all(await xml(original, file), tag).map((el) => el.toString())
        const next = all(await xml(zip, file), tag).map((el) => el.toString())
        assert.equal(next.length, previous.length + 1)
        for (const entry of previous) assert(next.includes(entry), entry)
      }
      assert.equal(all(section, 'w:footerReference').length, 2)
      assert(!['0', 'false'].includes(attr(one(section, 'w:titlePg'), 'w:val')))
      const keep = await part(zip, section, 'footer', 'default')
      assert.equal(one(keep, 'w:t').textContent, 'KEEP-footer')
      assert.equal(attr(one(keep, 'v:imagedata'), 'r:id'), 'rIdLogo')
      const first = await part(zip, section, 'footer', 'first')
      const text = all(first, 'w:t')
        .map((n) => n.textContent)
        .join('')
      assert.match(text, /^第\s*\d*\s*页$/)
      const simple = all(first, 'w:fldSimple')
      const instruction = simple.length
        ? attr(one(first, 'w:fldSimple'), 'w:instr')
        : one(first, 'w:instrText').textContent
      assert.match(instruction, /^\s*PAGE\b/)
      if (!simple.length) {
        const codes = all(first, 'w:fldChar').map((el) => attr(el, 'w:fldCharType'))
        assert.deepEqual(
          codes.filter((c) => c !== 'separate'),
          ['begin', 'end'],
        )
      }
    },
  },
  {
    name: 'set_page_setup',
    prompt: '仅将第二节改为横向，右边距设为 0.5 英寸，保留第一节、装订线和其余页边距。',
    args: { section: 1, orientation: 'landscape', margins: { right: '0.5in' } },
    seed: twoSections,
    async verify(result) {
      const { sections, old, added } = await inspect(result, /^Page setup updated\.\nsection 1 /)
      assert.deepEqual(added, [])
      assert.equal(sections.length, 2)
      assert.equal(sections[0].toString(), old[0].toString())
      assert.equal(attr(one(sections[1], 'w:type'), 'w:val'), 'nextPage')
      const size = one(sections[1], 'w:pgSz')
      assert.deepEqual(
        ['w:w', 'w:h', 'w:orient'].map((k) => attr(size, k)),
        ['16838', '11906', 'landscape'],
      )
      const margins = one(sections[1], 'w:pgMar')
      for (const [key, v] of Object.entries({
        right: 720,
        top: 1440,
        bottom: 1440,
        left: 1440,
        header: 708,
        footer: 708,
        gutter: 144,
      }))
        assert.equal(attr(margins, 'w:' + key), String(v), key)
    },
  },
  {
    name: 'insert_section_break',
    prompt: '在第一个段落 left 后插入一个偶数页分节符，保留页面尺寸和原有文字。',
    args: { type: 'evenPage', afterBlockIndex: 0 },
    async verify(result) {
      const { sections, old, paras, added } = await inspect(
        result,
        /^Inserted a evenPage section break after block 0;/,
      )
      assert.deepEqual(added, [])
      assert.equal(sections.length, 2)
      assert.equal(paras.length, 4)
      assert.equal(one(paras[1], 'w:sectPr'), sections[0])
      assert.equal(sections[1].parentNode.nodeName, 'w:body')
      assert.equal(attr(one(sections[1], 'w:type'), 'w:val'), 'evenPage')
      for (const section of sections)
        for (const key of ['w:pgSz', 'w:pgMar'])
          assert.equal(one(section, key).toString(), one(old[0], key).toString())
    },
  },
  {
    name: 'set_watermark',
    prompt: '在已有页眉的文档上添加居中文字水印“草稿”，保留原页眉。',
    args: { text: '草稿' },
    seed: (bytes) => withPart(bytes, 'header'),
    async verify(result) {
      const { zip, sections, added } = await inspect(result, /^Watermark set to "草稿"\.$/, [
        'word/header1.xml',
      ])
      assert.deepEqual(added, [])
      assert.equal(sections.length, 1)
      const header = await part(zip, sections[0], 'header', 'default')
      assert.equal(one(header, 'w:t').textContent, 'KEEP-header')
      const shape = one(header, 'v:shape')
      assert.equal(attr(one(shape, 'v:textpath'), 'string'), '草稿')
      const style = attr(shape, 'style')
      for (const field of [
        'mso-position-horizontal:center',
        'mso-position-vertical:center',
        'position:absolute',
      ])
        assert(style.split(';').includes(field), field)
      assert.match(style, /z-index:-\d+/)
    },
  },
]
