// From the integrated checkout root: node tests/dw001-qa/swarm/wprun/run.cjs
// Offline fixed tool calls, real local Electron write and GenOffice renderer save.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
const { buildBlankDocx } = require('../../../../src/packages/docx-engine/blank.ts')
const [two] = require('../docreplace/cases.cjs')
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const doc = 'word/document.xml'
const alt = '蓝图 B & “侧面” <48>'
const prompt =
  '把第二段里的第二张图等比缩放到宽 48 像素，替代文字改为“' +
  alt +
  '”。同段第一张图不要动。第三段的独立图片改为宽 64 像素，替代文字为“独立图”。'
const args = {
  ops: [
    {
      op: 'setImageProperties',
      target: { blockIndexes: [1] },
      pictureIndex: 1,
      widthPx: 48,
      altText: alt,
    },
    { op: 'setImageProperties', target: { blockIndexes: [2] }, widthPx: 64, altText: '独立图' },
  ],
}
const nodes = (x, tag) => Array.from(x.getElementsByTagName(tag))
const one = (x, tag) => {
  const found = nodes(x, tag)
  assert.equal(found.length, 1, tag)
  return found[0]
}
const parse = (xml) => new DOMParser().parseFromString(xml, 'application/xml')
const text = (p) =>
  nodes(p, 'w:t')
    .map((n) => n.textContent)
    .join('')
const paths = (zip) =>
  Object.keys(zip.files)
    .filter((k) => !zip.files[k].dir)
    .sort()
async function seed() {
  const z = await JSZip.loadAsync(await buildBlankDocx())
  const paragraphs = ['left', 'middle', 'right']
    .map((t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>')
    .join('')
  z.file(doc, (await z.file(doc).async('string')).replace('<w:p/>', paragraphs))
  const s = await JSZip.loadAsync(await two.seed(await z.generateAsync({ type: 'nodebuffer' })))
  const xml = (await s.file(doc).async('string'))
    .replace('name="Marker 1"', 'name="Marker 1" descr="保留"')
    .replace('name="Marker 2"', 'name="Marker 2" descr="旧蓝图"')
    .replace('>left<', '>实验记录<')
    .replace('>middle<', '>对照图与样品图<')
    .replace('>right<', '>原始记录<')
  const run = xml.match(/<w:r><w:drawing>[\s\S]+?<\/w:drawing><\/w:r>/)[0]
  const block = run
    .replaceAll('id="1"', 'id="3"')
    .replace('Marker 1', 'Marker 3')
    .replace('保留', '原独立图')
  s.file(
    doc,
    xml.replace('<w:p><w:r><w:t>原始记录', '<w:p>' + block + '</w:p><w:p><w:r><w:t>原始记录'),
  )
  return s.generateAsync({ type: 'nodebuffer' })
}
async function inspect(bytes) {
  const z = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const xml = parse(await z.file(doc).async('string'))
  const paragraphs = nodes(xml, 'w:p')
  assert.deepEqual(paragraphs.map(text), ['实验记录', '对照图与样品图', '', '原始记录'])
  assert.deepEqual(
    paragraphs.map((p) => nodes(p, 'wp:inline').length),
    [0, 2, 1, 0],
  )
  const pictures = nodes(xml, 'wp:inline').map((el) => {
    const prop = one(el, 'wp:docPr')
    const size = (t) => ['cx', 'cy'].map((k) => Number(one(el, t).getAttribute(k)) / 9525)
    const widthHeight = size('wp:extent')
    assert.deepEqual(size('a:ext'), widthHeight)
    return [
      prop.getAttribute('id'),
      one(el, 'a:blip').getAttribute('r:embed'),
      prop.getAttribute('descr'),
      ...widthHeight,
    ]
  })
  return { z, pictures, paragraphs }
}
// Executed in the renderer of a fresh Electron process after the local write.
async function inspectReopened() {
  const host = document.querySelector('[data-word-host] .ProseMirror')
  const pictures = () => Array.from(host.querySelectorAll('img[data-inline-image]'))
  for (let i = 0; i < 80 && pictures().length < 2; i++) await new Promise((r) => setTimeout(r, 30))
  const inline = await Promise.all(
    pictures().map(async (img) => {
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0, 1, 1)
      const css = getComputedStyle(img)
      return [parseFloat(css.width), parseFloat(css.height), ...ctx.getImageData(0, 0, 1, 1).data]
    }),
  )
  const blocks = []
  window.__aidocs.editor.state.doc.forEach((n) => {
    if (n.attrs.blockType === 'image') blocks.push([n.attrs.imageWidthPx, n.attrs.imageHeightPx])
  })
  return { inline, blocks }
}
async function main() {
  const base = path.resolve('.tmp/wprun')
  fs.mkdirSync(base, { recursive: true })
  const out = fs.mkdtempSync(path.join(base, 'run-'))
  const write = (file, data) => fs.writeFileSync(path.join(out, file), data, { flag: 'wx' })
  console.log(out)
  const before = await seed()
  write('input.docx', before)
  const original = await inspect(before)
  const first = ['1', 'rMarker1', '保留', 16, 16]
  assert.deepEqual(original.pictures, [
    first,
    ['2', 'rMarker2', '旧蓝图', 16, 16],
    ['3', 'rMarker1', '原独立图', 16, 16],
  ])
  const results = { input: sha(before), prompt, args }
  async function verify(side, after) {
    write(side + '.docx', after)
    const saved = await inspect(after)
    results[side].pictures = saved.pictures
    results[side].sha = sha(after)
    assert.deepEqual(saved.pictures, [
      first,
      ['2', 'rMarker2', alt, 48, 48],
      ['3', 'rMarker1', '独立图', 64, 64],
    ])
    assert.equal(
      nodes(saved.paragraphs[1], 'w:drawing')[0].toString(),
      nodes(original.paragraphs[1], 'w:drawing')[0].toString(),
    )
    assert.deepEqual(paths(original.z), paths(saved.z))
    for (const k of paths(original.z))
      if (k !== doc)
        assert.deepEqual(
          await saved.z.file(k).async('nodebuffer'),
          await original.z.file(k).async('nodebuffer'),
          k,
        )
    results[side].verified = true
  }
  try {
    const driver = await require('../updesk/run.cjs').createDriver()
    try {
      const { after, ...up } = await driver.run({ name: 'apply_ops', prompt, args, before })
      results.up = up
      assert.equal(up.input, results.input)
      assert.equal(up.body, up.reopenedBody)
      assert(up.reopenedBody.includes('对照图与样品图'))
      await verify('up', after)
      console.log('up', up.out, up.output)
    } finally {
      await driver.close()
    }
    const { run, reopen } = require('../wpflow/drivers.cjs')
    const edit = await run({
      input: before,
      prompt,
      steps: [{ name: 'docx_apply_ops', args }],
      verify: async ({ after, output, pass, root }) => {
        results.local = { root, output, doc: pass.doc }
        assert.equal(output, 'applied')
        assert(pass.doc.rendered && !pass.doc.dirty && pass.doc.text.includes('对照图与样品图'))
        await verify('local', after)
      },
    })
    assert.deepEqual(results.local.pictures, results.up.pictures)
    assert.equal(edit.before, results.input)
    assert.equal(edit.after, results.local.sha)
    const cold = await reopen(edit, fs.readFileSync(path.join(out, 'local.docx')), inspectReopened)
    results.cold = { dir: cold.dir, hash: cold.hash, ...cold.probe }
    // Chromium returns subpixel widths when the editor is zoomed; XML extents above must match exactly.
    assert.equal(cold.probe.inline.length, 2)
    cold.probe.inline.forEach(([w, h, ...pixel], i) => {
      const px = [16, 48][i]
      assert(Math.abs(w - px) < 0.1 && Math.abs(h - px) < 0.1)
      assert.deepEqual(pixel, i === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255])
    })
    assert.deepEqual(cold.probe.blocks, [[64, 64]])
    assert.equal(cold.text, edit.pass.doc.text)
    console.log('verified', out)
  } catch (e) {
    results.error = e.message
    throw e
  } finally {
    write('report.json', JSON.stringify(results, null, 2))
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
