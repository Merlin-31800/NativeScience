// Windows, Node 24. Run from the checkout root with the current desktop build in out/.
'use strict'
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
const { buildBlankDocx } = require('../../../../src/packages/docx-engine/blank.ts')
const { run, reopen, upstream, sha } = require('./drivers.cjs')
const pictures = require('../picturedesk/cases.cjs')
const [intro, caption, appendix] = [
  '实验记录（2025 年，样品 A2）',
  '图 1　材料示意图',
  '附录 2　原始记录',
]
const heading = '材料与表征',
  body = '样品为 TiO2，比表面积为 48 m2·g−1。'
const expected = [intro, heading, body, '', caption, appendix]
const prompt =
  '在 size.docx 的实验记录后写一节“材料与表征”，正文写“样品为 TiO2，比表面积为 48 m2·g−1。”，数字 2 在化学式中设下标，单位中的 2 和 −1 设上标，48 加粗。正文 12 磅、固定行距 22 磅，两端对齐。将提供的示意图按宽度 320 像素插在图题前，页面左边距 3 cm。保留样品编号、年份和文末原文。'
// PM text starts one position into a block; the two preceding blocks each have two boundary tokens.
const start = intro.length + heading.length + 5
const target = { blockIndexes: [2] }
const digit = (index, baseline) => ({
  op: 'setFont',
  target: { ...target, range: { from: start + index, to: start + index + 1 } },
  baseline,
})
const steps = [
  {
    name: 'docx_insert_content',
    args: { afterBlockIndex: 0, html: '<h2>' + heading + '</h2><p>' + body + '</p>' },
  },
  {
    name: 'docx_apply_ops',
    args: {
      ops: [
        { op: 'setFont', target, fontSize: 12 },
        { op: 'setParagraphFormat', target, align: 'justify', lineSpacing: '22pt' },
        { op: 'setMatchedFont', target, text: '48', bold: true },
        { op: 'setMatchedFont', target, text: '−1', baseline: 'superscript' },
        digit(body.indexOf('2'), 'subscript'),
        digit(body.lastIndexOf('2'), 'superscript'),
      ],
    },
  },
  {
    name: 'docx_insert_picture',
    args: { url: pictures[0].args.url, afterBlockIndex: 2, width: '320px', altText: '材料示意图' },
  },
  { name: 'docx_set_page_setup', args: { section: 0, margins: { left: '3cm' } } },
].map((step) => ({ ...step, expect: 'applied' }))

async function seed() {
  const z = await JSZip.loadAsync(await buildBlankDocx())
  const xml = await z.file('word/document.xml').async('string')
  assert(xml.includes('<w:p/>'))
  const paras = [intro, caption, appendix]
    .map(
      (t) =>
        '<w:p><w:r>' +
        (t === caption ? '<w:rPr><w:b/><w:bCs/></w:rPr>' : '') +
        '<w:t xml:space="preserve">' +
        t +
        '</w:t></w:r></w:p>',
    )
    .join('')
  z.file('word/document.xml', xml.replace('<w:p/>', paras))
  return z.generateAsync({ type: 'nodebuffer' })
}
const nodes = (root, k) => Array.from(root.getElementsByTagName(k))
const one = (root, k) => {
  const a = nodes(root, k)
  assert.equal(a.length, 1, k)
  return a[0]
}
const text = (p) =>
  nodes(p, 'w:t')
    .map((t) => t.textContent)
    .join('')
function checkRuns(runs) {
  assert.equal(runs.map((r) => r.text).join(''), body)
  assert.deepEqual(
    runs.filter((r) => r.vertical !== 'baseline').map((r) => [r.text, r.vertical]),
    [
      ['2', 'sub'],
      ['2', 'super'],
      ['−1', 'super'],
    ],
  )
  assert.equal(
    runs
      .filter((r) => Number(r.weight) >= 700)
      .map((r) => r.text)
      .join(''),
    '48',
  )
}
async function checkDoc(bytes) {
  const z = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const doc = new DOMParser().parseFromString(
    await z.file('word/document.xml').async('string'),
    'application/xml',
  )
  const ps = nodes(doc, 'w:p')
  assert.deepEqual(ps.map(text), expected)
  assert.equal(one(ps[1], 'w:pStyle').getAttribute('w:val'), 'Heading2')
  for (const i of [0, 4, 5]) assert.equal(nodes(ps[i], 'w:vertAlign').length, 0)
  one(ps[4], 'w:b')
  const p = ps[2],
    spacing = one(p, 'w:spacing')
  assert.equal(spacing.getAttribute('w:lineRule'), 'exact')
  assert.equal(spacing.getAttribute('w:line'), '440')
  assert.equal(one(p, 'w:jc').getAttribute('w:val'), 'both')
  checkRuns(
    nodes(p, 'w:r').map((r) => {
      assert.equal(one(r, 'w:sz').getAttribute('w:val'), '24')
      const v = nodes(r, 'w:vertAlign')[0]?.getAttribute('w:val')
      return {
        text: text(r),
        vertical: v ? v.replace(/script$/, '') : 'baseline',
        weight: nodes(r, 'w:b').length ? 700 : 400,
      }
    }),
  )
  assert.equal(one(ps[3], 'wp:docPr').getAttribute('descr'), '材料示意图')
  await pictures.checkDrawing(z, doc, 320, 160, false)
  assert.equal(one(doc, 'w:pgMar').getAttribute('w:left'), '1701')
  return z
}
function checkText(t) {
  assert.equal(t.replace(/\n/g, ''), expected.join(''))
}
async function main() {
  fs.mkdirSync('.tmp/wpflow', { recursive: true })
  const dir = fs.mkdtempSync(path.resolve('.tmp/wpflow', 'run-'))
  console.log('evidence', dir)
  const save = (file, value) =>
    fs.writeFileSync(
      path.join(dir, file),
      Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2),
      { flag: 'wx' },
    )
  const input = await seed()
  save('input.docx', input)
  save('plan.json', { prompt, steps })
  let bytes, local
  const edit = await run({
    input,
    prompt,
    steps,
    verify: async ({ after, pass }) => {
      bytes = after
      save('output.docx', bytes)
      checkText(pass.doc.text)
      local = await checkDoc(bytes)
    },
  })
  assert.equal(edit.before, sha(input))
  const cold = await reopen(edit, bytes)
  save('cold.json', cold)
  checkText(cold.text)
  checkRuns(cold.probe.runs)
  assert.deepEqual(cold.probe.images, [[800, 400]])
  assert.equal(cold.probe.alignment, 'justify')
  assert(Math.abs(parseFloat(cold.probe.line) - (22 * 96) / 72) < 0.01)
  const { after, meta } = await upstream(input, prompt, steps)
  save('upstream.docx', after)
  checkText(meta.reopenedBody)
  const up = await checkDoc(after)
  const parts = (z) =>
    Object.keys(z.files)
      .filter((k) => !z.files[k].dir)
      .sort()
  assert.deepEqual(parts(local), parts(up))
  const hashes = {}
  for (const k of parts(local)) {
    const b = await local.file(k).async('nodebuffer')
    assert.deepEqual(b, await up.file(k).async('nodebuffer'), k)
    hashes[k] = sha(b)
  }
  const report = {
    input: edit.before,
    manifest: edit.manifest,
    local: edit.after,
    editDir: edit.dir,
    coldDir: cold.dir,
    receipts: edit.receipts,
    upstream: meta,
    parts: hashes,
  }
  save('verified.json', report)
  console.log('PASS', dir)
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
