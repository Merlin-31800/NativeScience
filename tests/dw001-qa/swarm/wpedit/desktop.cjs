// Use WPFlow's verified output as the input for a second authoring turn.
// Only test setup duplicates the existing drawing; the product performs every layout edit.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { run, reopen, sha } = require('../wpflow/drivers.cjs')
const modes = [
  ['inline', '嵌入型', 'center', null, 'inline'],
  ['square', '四周型', 'right', 'square-right', 'wrapSquare'],
  ['tight', '紧密型', 'left', 'tight-left', 'wrapTight'],
  ['through', '穿越型', 'right', 'through-right', 'wrapThrough'],
  ['topAndBottom', '上下型', 'center', 'topBottom', 'wrapTopAndBottom'],
  ['behind', '衬于文字下方', 'left', 'behind', 'wrapNone'],
  ['inFront', '浮于文字上方', 'left', 'front', 'wrapNone'],
]
const prompt =
  '把正文中七张独立图依次改为嵌入居中、四周靠右、紧密靠左、穿越靠右、上下型、衬于文字下方、浮于文字上方。每张图宽度改成96像素，等比缩放，替代文字用对应布局的中文名称。保留全部正文和上下标。'
const target = { nodeType: 'image' }
const ops = modes.map(([wrap, altText, align], i) => ({
  op: 'setImageProperties',
  target,
  imageNumber: i + 1,
  wrap,
  align,
  altText,
  widthPx: 96,
}))
const load = (b) => JSZip.loadAsync(b, { checkCRC32: true })
const part = 'word/document.xml'
async function sample(parent) {
  const original = fs.readFileSync(path.join(parent, 'output.docx'))
  assert.equal(sha(original), JSON.parse(fs.readFileSync(path.join(parent, 'verified.json'))).local)
  const z = await load(original)
  const xml = await z.file(part).async('string')
  const entries = xml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)
  const drawings = entries.filter((p) => p.includes('<w:drawing>'))
  assert.equal(drawings.length, 1)
  const caption = entries.find((p) => p.includes('材料示意图') && p.includes('<w:t '))
  assert(caption && xml.includes(drawings[0] + caption))
  const para = (text) => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>'
  const gallery = modes
    .map(([, label], i) => {
      const drawing = drawings[0].replace(/<wp:docPr id="\d+"/, '<wp:docPr id="' + (401 + i) + '"')
      return (
        para('图 ' + (i + 1) + '　' + label) +
        drawing +
        para(
          '本段用于核对图文排布。观察图片与正文的相对位置、换行和图文层次。所有图片引用相同的示意图，单独设置每张图的布局应当互不影响。',
        )
      )
    })
    .join('')
  z.file(part, xml.replace(drawings[0] + caption, gallery))
  return z.generateAsync({ type: 'nodebuffer' })
}
async function probe() {
  const pictures = []
  window.__aidocs.editor.state.doc.forEach((n) => {
    if (n.attrs.blockType === 'image')
      pictures.push([
        n.attrs.imageWrap,
        n.attrs.imageAlt,
        n.attrs.imageWidthPx,
        n.attrs.imageHeightPx,
      ])
  })
  const host = document.querySelector('[data-word-host] .ProseMirror')
  for (let i = 0; i < 80 && host.querySelectorAll('img').length < 7; i++)
    await new Promise((r) => setTimeout(r, 40))
  const loaded = await Promise.all(
    [...host.querySelectorAll('img')].map(async (img) => {
      await img.decode()
      return [img.naturalWidth, img.naturalHeight]
    }),
  )
  return { pictures, loaded }
}
async function main() {
  assert(process.argv[2], 'Pass the verified WPFlow run directory')
  const input = await sample(process.argv[2])
  const base = path.resolve('.tmp/wpedit')
  fs.mkdirSync(base, { recursive: true })
  const dir = fs.mkdtempSync(path.join(base, 'desktop-'))
  console.log(dir)
  const save = (name, data) => fs.writeFileSync(path.join(dir, name), data, { flag: 'wx' })
  save('input.docx', input)
  const before = await load(input)
  let output
  const edit = await run({
    input,
    prompt,
    steps: [{ name: 'docx_apply_ops', args: { ops }, expect: 'applied' }],
    verify: async ({ after }) => {
      output = after
      save('output.docx', after)
      const z = await load(after)
      const xml = await z.file(part).async('string')
      const drawings = xml.match(/<w:drawing>[\s\S]*?<\/w:drawing>/g)
      assert.equal(drawings.length, 7)
      drawings.forEach((drawing, i) => {
        const [wrap, alt, align, , tag] = modes[i]
        assert(drawing.includes('<wp:' + tag))
        assert(drawing.includes('descr="' + alt + '"'))
        assert(drawing.includes('cx="914400" cy="457200"'))
        if (i) {
          assert(drawing.includes('<wp:anchor'))
          assert(drawing.includes('<wp:align>' + align + '</wp:align>'))
          assert(drawing.includes('behindDoc="' + (wrap === 'behind' ? 1 : 0) + '"'))
        }
      })
      const textAndSubscripts = (x) => x.match(/<w:t[ >][^<]*|<w:vertAlign[^>]*>/g)
      assert.deepEqual(
        textAndSubscripts(xml),
        textAndSubscripts(await before.file(part).async('string')),
      )
      for (const file of before.file(/^word\/media\//))
        assert.deepEqual(
          await file.async('nodebuffer'),
          await z.file(file.name).async('nodebuffer'),
        )
    },
  })
  const cold = await reopen(edit, output, probe)
  save('cold.json', JSON.stringify(cold, null, 2))
  assert.deepEqual(
    cold.probe.pictures,
    modes.map(([, alt, , value]) => [value, alt, 96, 48]),
  )
  assert.deepEqual(
    cold.probe.loaded,
    modes.map(() => [800, 400]),
  )
  assert.equal(cold.text, edit.pass.doc.text)
  save(
    'verified.json',
    JSON.stringify(
      {
        prompt,
        ops,
        editDir: edit.dir,
        coldDir: cold.dir,
        manifest: edit.manifest,
        before: edit.before,
        after: edit.after,
        probe: cold.probe,
      },
      null,
      2,
    ),
  )
  console.log('PASS', dir)
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
