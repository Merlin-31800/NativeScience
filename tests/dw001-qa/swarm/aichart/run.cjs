// Offline model responses; real desktop tool calls, storage, cold reopen and pinned upstream UI.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
const { buildBlankDocx } = require('../../../../src/packages/docx-engine/blank.ts')
const { run, reopen, upstream, sha } = require('../wpflow/drivers.cjs')
const materials = JSON.parse(
  fs.readFileSync(process.argv[2] || path.resolve(__dirname, '../aidata/materials.json'), 'utf8'),
)
const { groups, initialMgPerL } = materials.conditions
const categories = materials.data.map((x) => String(x.timeMin))
const series = groups.map((name) => ({
  name,
  values: materials.data.map((row) => Number((row[name + '_mgPerL'] / initialMgPerL).toFixed(4))),
}))
assert.deepEqual(
  series.map((s) => s.values),
  [
    [1, 0.85, 0.71, 0.62, 0.54, 0.46, 0.4],
    [1, 0.78, 0.6, 0.45, 0.34, 0.26, 0.2],
  ],
)
const formulas = [
  '\\eta=\\frac{C_0-C_t}{C_0}\\times 100\\%',
  '\\ln(\\frac{C_0}{C_t})=k_{\\mathrm{app}}t',
  'q_t=\\frac{(C_0-C_t)V}{m}',
]
const title = '合成测试　时间 t（min）与 Ct/C0'
const prompt =
  '在说明段后插入降解率、对数关系、表观去除量三式，按模板默认右对齐。依模拟数据绘制 A1 与 A2 两系列折线图，补入 A2 在 30 min 的校正值 0.45，不改 A1。'
const initial = structuredClone(series)
// Simulate a transcription error (prior value duplicated) and correct it on the real native chart.
initial[1].values[3] = series[1].values[2]
const steps = [
  {
    name: 'docx_insert_content',
    args: {
      afterBlockIndex: 0,
      html: formulas.map((f) => '<formula>' + f + '</formula>').join(''),
    },
  },
  {
    name: 'docx_insert_chart',
    args: { afterBlockIndex: 3, kind: 'line', categories, series: initial, title },
  },
  {
    name: 'docx_edit_chart',
    args: {
      blockIndex: 4,
      series: [
        { index: 1, values: categories.map((_, i) => (i === 3 ? series[1].values[i] : null)) },
      ],
    },
  },
].map((x) => ({ ...x, expect: 'applied' }))
const load = (buf) => JSZip.loadAsync(buf, { checkCRC32: true })
const xml = async (z, file) =>
  new DOMParser().parseFromString(await z.file(file).async('string'), 'application/xml')
const all = (node, tag) => Array.from(node.getElementsByTagName(tag))
function one(node, tag) {
  const a = all(node, tag)
  assert.equal(a.length, 1, tag)
  return a[0]
}
const documentPart = 'word/document.xml'
const intro = '实验记录（合成数据）',
  end = '仅用于测试'
const ns = 'http://schemas.openxmlformats.org/officeDocument/2006/'
async function inputFile() {
  const z = await load(await buildBlankDocx())
  const subst = async (key, before, after) => {
    const text = await z.file(key).async('string')
    assert(text.includes(before))
    z.file(key, text.replace(before, after))
  }
  await subst(
    documentPart,
    '<w:p/>',
    [intro, end].map((s) => '<w:p><w:r><w:t>' + s + '</w:t></w:r></w:p>').join(''),
  )
  z.file(
    'word/settings.xml',
    '<w:settings xmlns:w="' +
      ns +
      'wordprocessingml" xmlns:m="' +
      ns +
      'math"><m:mathPr><m:defJc m:val="right"/></m:mathPr></w:settings>',
  )
  await subst(
    '[Content_Types].xml',
    '</Types>',
    '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>',
  )
  await subst(
    'word/_rels/document.xml.rels',
    '</Relationships>',
    '<Relationship Id="rIdSettings" Type="' +
      ns +
      'relationships/settings" Target="settings.xml"/></Relationships>',
  )
  return z.generateAsync({ type: 'nodebuffer' })
}
async function linked(z, part, id, type) {
  const p = path.posix
  const rels = await xml(z, p.join(p.dirname(part), '_rels', p.basename(part) + '.rels'))
  const hits = all(rels, 'Relationship').filter(
    (x) =>
      (!id || x.getAttribute('Id') === id) &&
      x.getAttribute('Type') === ns + 'relationships/' + type,
  )
  assert.equal(hits.length, 1, type)
  assert.notEqual(hits[0].getAttribute('TargetMode'), 'External')
  const dest = p.resolve('/', p.dirname(part), hits[0].getAttribute('Target')).slice(1)
  assert(z.file(dest))
  return dest
}
async function check(bytes) {
  const z = await load(bytes)
  const d = await xml(z, documentPart)
  assert.deepEqual(
    all(d, 'w:t').map((n) => n.textContent),
    [intro, end],
  )
  const paragraphs = all(d, 'w:p')
  assert.equal(paragraphs.length, 6)
  const maths = all(d, 'm:oMathPara')
  assert.equal(maths.length, 3)
  const formulaTokens = maths.map((node, i) => {
    assert.equal(one(paragraphs[i + 1], 'm:oMathPara'), node)
    assert.equal(all(node, 'm:jc').length, 0)
    const e = one(node, 'm:oMath')
    one(e, 'm:f')
    assert.equal(all(e, 'm:sSub').length, 3)
    return all(e, 'm:t')
      .map((n) => n.textContent)
      .join('')
  })
  assert.deepEqual(formulaTokens, ['η=C0-CtC0×100%', 'ln(C0Ct)=kappt', 'qt=(C0-Ct)Vm'])
  assert.equal(one(await xml(z, 'word/settings.xml'), 'm:defJc').getAttribute('m:val'), 'right')
  const chartPart = await linked(
    z,
    documentPart,
    one(paragraphs[4], 'c:chart').getAttribute('r:id'),
    'chart',
  )
  const chart = await xml(z, chartPart)
  assert.equal(one(one(chart, 'c:title'), 'a:t').textContent, title)
  const lines = all(one(chart, 'c:lineChart'), 'c:ser')
  assert.equal(lines.length, 2)
  const bookPart = await linked(
    z,
    chartPart,
    one(chart, 'c:externalData').getAttribute('r:id'),
    'package',
  )
  const book = await load(await z.file(bookPart).async('nodebuffer'))
  const root = await linked(book, '', null, 'officeDocument')
  const sheet = one(await xml(book, root), 'sheet')
  const cells = all(
    await xml(book, await linked(book, root, sheet.getAttribute('r:id'), 'worksheet')),
    'c',
  )
  const strings = all(await xml(book, await linked(book, root, null, 'sharedStrings')), 'si').map(
    (n) => n.textContent,
  )
  function cell(address) {
    const c = cells.find((el) => el.getAttribute('r') === address)
    assert(c, address)
    if (c.getAttribute('t') === 'inlineStr') return one(c, 't').textContent
    const v = one(c, 'v').textContent
    return c.getAttribute('t') === 's' ? strings[Number(v)] : Number(v)
  }
  const points = (n, k) => all(one(n, k), 'c:pt').map((p) => one(p, 'c:v').textContent)
  assert.deepEqual(
    categories.map((_, i) => cell('A' + (2 + i))),
    categories,
  )
  lines.forEach((line, i) => {
    const col = ['B', 'C'][i]
    assert.equal(cell(col + '1'), series[i].name)
    assert.deepEqual(points(line, 'c:tx'), [series[i].name])
    assert.deepEqual(points(line, 'c:cat'), categories)
    assert.deepEqual(points(line, 'c:val').map(Number), series[i].values)
    assert.deepEqual(
      categories.map((_, j) => cell(col + (2 + j))),
      series[i].values,
    )
  })
  return {
    formulaTokens,
    categories,
    series,
    chartPart,
    bookPart,
    maths: maths.map((e) => e.toString()),
  }
}
function probe() {
  const equations = [],
    charts = []
  window.__aidocs.editor.state.doc.forEach((node) => {
    const f = node.attrs.formulaDisplay
    if (f) equations.push([f.mathBreaks?.align, f.tokens.join('')])
    const c = node.attrs.chartDisplay
    if (c)
      charts.push({
        kind: c.kind,
        series: c.series.map((x) => ({ name: x.name, values: x.values })),
        categories: c.categories,
      })
  })
  return { equations, charts }
}
async function main() {
  fs.mkdirSync('.tmp/aichart', { recursive: true })
  const dir = fs.mkdtempSync(path.resolve('.tmp/aichart/run-'))
  console.log('evidence', dir)
  const put = (name, data) =>
    fs.writeFileSync(
      path.join(dir, name),
      Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2),
      { flag: 'wx' },
    )
  const input = await inputFile()
  put('seed.docx', input)
  put('steps.json', steps)
  const { after, meta } = await upstream(input, prompt, steps)
  put('up.docx', after)
  const up = await check(after)
  let bytes, local
  const edit = await run({
    input,
    steps,
    prompt,
    verify: async ({ after }) => {
      bytes = after
      put('local.docx', bytes)
      local = await check(bytes)
    },
  })
  assert.equal(meta.input, edit.before)
  assert.equal(sha(bytes), edit.after)
  const cold = await reopen(edit, bytes, probe)
  put('cold.json', cold)
  assert.deepEqual(
    cold.probe.equations,
    up.formulaTokens.map((t) => ['right', t]),
  )
  assert.deepEqual(cold.probe.charts, [{ kind: 'line', series, categories }])
  assert.deepEqual(local.formulaTokens, up.formulaTokens)
  assert.deepEqual(local.maths, up.maths)
  put('verified.json', {
    meta,
    edit: edit.dir,
    manifest: edit.manifest,
    receipts: edit.receipts,
    saved: edit.after,
    cold: cold.dir,
    probe: cold.probe,
  })
  console.log('PASS', dir)
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
