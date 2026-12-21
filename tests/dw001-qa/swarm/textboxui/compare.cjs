// R8-27. Real Chromium editor, original CSS, generated in-memory DOCX.
// Run from repository root: node tests/dw001-qa/swarm/textboxui/compare.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { bundle } = require('../../paired-tools.cjs')
const sha = (b) => createHash('sha256').update(b).digest('hex')
const common = {
  text: '中文 A & B <42>\nSecond line',
  width: '216px',
  height: '96px',
  x: '54px',
  y: '30px',
  align: 'right',
  bold: true,
  color: '#7533AC',
  fill: '#F3EEDC',
  borderColor: '#198154',
  fontSize: '13.5pt',
  afterBlockIndex: 1,
}
const variants = {
  band: { ...common, anchor: 'paragraph', wrap: 'topAndBottom' },
  page: {
    ...common,
    anchor: 'page',
    wrap: 'none',
    x: '240px',
    y: '150px',
    fill: null,
    borderColor: null,
  },
  zoom: { ...common, anchor: 'paragraph', wrap: 'none', x: '190px', y: '100px' },
}
const extra = (r) =>
  [
    "export { undo,redo,closeHistory } from '@tiptap/pm/history'",
    "export { buildBlankDocx,parseDocx,saveDocx } from '@genoffice/docx-engine'",
    "export { pmDocToSavePlan, blocksToPmDoc } from './" + r + "/editor/convert'",
  ].join(';\n')
const dir = '.tmp/textboxui'
fs.mkdirSync(dir, { recursive: true })
const out = fs.mkdtempSync(path.join(dir, 'run-'))
console.log(out)
const write = (file, value) => fs.writeFileSync(path.join(out, file), value)
const dump = (file, data) => write(file, JSON.stringify(data, null, 2) + '\n')

async function seed(page) {
  const zip = await JSZip.loadAsync(
    Buffer.from(await page.evaluate(async () => [...(await window.app.buildBlankDocx())])),
  )
  const f = 'word/document.xml'
  const xml = await zip.file(f).async('string')
  assert.match(xml, /<w:p\/>/)
  zip.file(
    f,
    xml.replace(
      '<w:p/>',
      ['First', 'Middle', 'Final']
        .map((t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>')
        .join(''),
    ),
  )
  const b = await zip.generateAsync({ type: 'nodebuffer' })
  write('seed.docx', b)
  return [...b]
}
async function install() {
  const a = window.app
  const host = document.body.appendChild(document.createElement('div'))
  host.className = 'doc-zoom'
  window.frame = () =>
    new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(() => r(performance.now()))),
    )
  window.mount = async (bytes, zoom = 1) => {
    window.ed?.destroy()
    host.replaceChildren()
    host.style.zoom = zoom
    const raw = new Uint8Array(bytes)
    const start = performance.now()
    const parsed = await a.parseDocx(raw)
    const ed = (window.ed = new a.Editor({
      element: host,
      extensions: a.editorExtensions,
      content: a.blocksToPmDoc(parsed.blocks, parsed.sections),
      editorProps: { attributes: { class: 'doc-page' } },
    }))
    const ms = performance.now() - start
    window.save = async () => {
      const start = performance.now()
      const plan = a.pmDocToSavePlan(ed.getJSON(), parsed.blocks)
      const b = await a.saveDocx(parsed, plan.saveBlocks)
      return { ms: performance.now() - start, bytes: [...b] }
    }
    return ms
  }
  window.insert = async (input) => {
    const t = performance.now()
    const result = await a.executeTool(window.ed, { name: 'insert_text_box', input }, {})
    return { result, ms: performance.now() - t }
  }
  window.measure = () => {
    const ed = window.ed
    const dom = ed.view.dom
    const json = ed.getJSON().content
    const box = json[2].attrs.textboxes[0]
    const el = dom.querySelector('.doc-textbox')
    const coords = (node) => {
      const { x, y, width, height } = node.getBoundingClientRect()
      return { x, y, width, height }
    }
    const p = [...el.querySelectorAll('.doc-textbox-para')]
    const style = getComputedStyle(p[0].querySelector('span') ?? p[0])
    const shape = getComputedStyle(el)
    return {
      text: p.map((n) => n.textContent),
      align: getComputedStyle(p[0]).textAlign,
      size: style.fontSize,
      weight: style.fontWeight,
      color: style.color,
      fill: shape.backgroundColor,
      border: shape.borderTopColor,
      width: box.widthPx,
      height: box.heightPx,
      angle: box.rotDeg ?? 0,
      rect: coords(el),
      neighbors: [...dom.querySelectorAll(':scope>p')].map((n) => [n.textContent, coords(n)]),
      transform: el.parentElement.style.transform,
    }
  }
}
async function open(browser, side) {
  const p = await browser.newPage({
    offline: true,
    locale: 'zh-CN',
    viewport: { width: 1280, height: 840 },
  })
  p.on('pageerror', (e) => side.errors.push(e.message))
  await p.route('**/*', (r) => r.abort())
  await p.route(
    'https://fixture.invalid/',
    (r) =>
      r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
    { times: 1 },
  )
  await p.goto('https://fixture.invalid/')
  await p.addStyleTag({ content: side.css })
  await p.addStyleTag({
    content:
      'body{padding:120px;background:white}.doc-page{position:relative;width:700px;min-height:400px}',
  })
  await p.addScriptTag({ content: side.code })
  await p.evaluate(install)
  return p
}
async function capture(page, name) {
  await page.mouse.move(5, 5)
  await page.evaluate(async () => {
    window.ed.view.dom.blur()
    await document.fonts.ready
    await window.frame()
  })
  const data = await page.evaluate(() => window.measure())
  // Compare the actual document area (shape + all paragraphs), excluding the host window's page shadow.
  const nodes = [data.rect, ...data.neighbors.map((n) => n[1])]
  const x = Math.floor(Math.min(...nodes.map((n) => n.x))) - 16
  const y = Math.floor(Math.min(...nodes.map((n) => n.y))) - 16
  const width = Math.ceil(Math.max(...nodes.map((n) => n.x + n.width))) - x + 16
  const height = Math.ceil(Math.max(...nodes.map((n) => n.y + n.height))) - y + 16
  data.clip = { x, y, width, height }
  const bytes = await page.screenshot({ clip: data.clip, animations: 'disabled', caret: 'hide' })
  write(name + '.png', bytes)
  return { ...data, sha256: sha(bytes) }
}
async function gesture(p, mode) {
  await p.evaluate(() => {
    const ed = window.ed
    ed.view.focus()
    ed.view.dispatch(window.app.closeHistory(ed.view.state.tr))
  })
  const b = await p.locator('.doc-textbox').boundingBox()
  const x = b.x + b.width / 2,
    y = b.y + b.height / 2
  await p.mouse.move(x, y)
  const sel = mode === 'min' ? '.box-resize-handle' : '.box-rotate-handle'
  const g = await p.locator(sel).boundingBox()
  assert(g, sel)
  await p.mouse.move(g.x + g.width / 2, g.y + g.height / 2)
  assert(
    await p.evaluate(
      ({ g, sel }) =>
        document.elementFromPoint(g.x + g.width / 2, g.y + g.height / 2)?.matches(sel),
      { g, sel },
    ),
    sel,
  )
  if (mode !== 'min') await p.keyboard.down('Shift')
  await p.mouse.down()
  if (mode === 'min') await p.mouse.move(60, 60, { steps: 4 })
  else if (mode === 'wrap') await p.mouse.move(x - 30, y - 120, { steps: 4 })
  else await p.mouse.move(x, y - 120, { steps: 4 })
  await p.mouse.up()
  if (mode !== 'min') await p.keyboard.up('Shift')
  return p.evaluate(() => window.measure())
}
async function checkSaved(saved, fixture, name, expected) {
  const bytes = Buffer.from(saved.bytes)
  write(name + '.docx', bytes)
  const zip = await JSZip.loadAsync(bytes)
  const xml = await zip.file('word/document.xml').async('string')
  const [a, b, c, d] = ['>First<', '>Middle<', '<wp:anchor ', '>Final<'].map((t) => xml.indexOf(t))
  assert(a >= 0 && a < b && b < c && c < d)
  assert.equal((xml.match(/<wp:anchor /g) || []).length, 1)
  assert(
    xml.includes(
      '<wp:positionH relativeFrom="' +
        (fixture.anchor === 'page' ? 'page' : 'column') +
        '"><wp:posOffset>' +
        parseInt(fixture.x) * 9525 +
        '</wp:posOffset>',
    ),
  )
  assert(
    xml.includes(
      '<wp:positionV relativeFrom="' +
        fixture.anchor +
        '"><wp:posOffset>' +
        parseInt(fixture.y) * 9525 +
        '</wp:posOffset>',
    ),
  )
  assert(
    xml.includes(
      '<wp:extent cx="' + expected.width * 9525 + '" cy="' + expected.height * 9525 + '"',
    ),
  )
  assert(xml.includes(fixture.wrap === 'none' ? '<wp:wrapNone/>' : '<wp:wrapTopAndBottom/>'))
  if (expected.angle) assert(xml.includes('rot="' + expected.angle * 60000 + '"'))
  const content = xml.match(/<w:txbxContent>[\s\S]*?<\/w:txbxContent>/)[0]
  assert.match(content, /<w:b\b/)
  for (const v of [
    'w:val="right"',
    'w:val="7533AC"',
    'w:val="27"',
    '中文 A &amp; B &lt;42',
    'Second line',
  ])
    assert(content.includes(v), v)
  return { docx: sha(bytes), content: sha(content) }
}
async function sample(browser, side, initial, key) {
  const p = await open(browser, side)
  const name = side.name + '-' + key,
    fixture = variants[key]
  const zoom = key === 'zoom' ? 1.25 : 1
  const start = await p.evaluate(({ initial, zoom }) => window.mount(initial, zoom), {
    initial,
    zoom,
  })
  const before = await p.evaluate(() => window.ed.getJSON())
  assert.equal(before.content.length, 3)
  const inserted = await p.evaluate((input) => window.insert(input), fixture)
  assert.equal(inserted.result.mutated, true)
  const first = await capture(p, name + '-insert')
  dump(name + '-insert.json', first)
  assert.deepEqual(first.text, fixture.text.split('\n'))
  assert.equal(first.align, fixture.align)
  assert.deepEqual([first.width, first.height], [216, 96])
  assert.equal(first.color, 'rgb(117, 51, 172)')
  assert.equal(first.size, '18px')
  assert(+first.weight >= 600)
  assert.deepEqual(
    first.neighbors.map((row) => row[0]),
    ['First', 'Middle', 'Final'],
  )
  let edited = first
  if (key === 'zoom') {
    const small = await gesture(p, 'min')
    assert.deepEqual([small.width, small.height], [24, 8])
    const restored = await p.evaluate(() => {
      const v = window.ed.view
      window.app.undo(v.state, v.dispatch)
      return window.measure()
    })
    assert.deepEqual([restored.width, restored.height], [216, 96])
    const wrapped = await gesture(p, 'wrap')
    assert.equal(wrapped.angle, 345)
    const zero = await gesture(p, 'zero')
    assert.equal(zero.angle, 0)
    await p.evaluate(() => {
      const v = window.ed.view
      window.app.undo(v.state, v.dispatch)
    })
    edited = await capture(p, name + '-turn')
    assert.equal(edited.angle, 345)
    dump(name + '-gestures.json', { small, restored, wrapped, zero })
  }
  const saved = await p.evaluate(() => window.save())
  const xml = await checkSaved(saved, fixture, name, edited)
  await p.close()
  const reopened = await open(browser, side)
  const load = await reopened.evaluate(({ saved, zoom }) => window.mount(saved.bytes, zoom), {
    saved,
    zoom,
  })
  const after = await capture(reopened, name + '-reopen')
  dump(name + '-reopen.json', after)
  await reopened.close()
  for (const field of [
    'text',
    'align',
    'size',
    'weight',
    'color',
    'width',
    'height',
    'angle',
    'transform',
  ])
    assert.deepEqual(after[field], edited[field], field)
  const shifted = {
    x: after.rect.x - edited.rect.x,
    y: after.rect.y - edited.rect.y,
    nextY: after.neighbors[2][1].y - edited.neighbors[2][1].y,
  }
  console.log(name, shifted)
  return {
    input: fixture,
    receipt: inserted.result,
    first,
    edited,
    after,
    shifted,
    xml,
    ms: { mount: start, insert: inserted.ms, save: saved.ms, reopen: load },
  }
}
async function main() {
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  try {
    const sides = []
    for (const name of ['up', 'local']) {
      const r =
        name === 'up'
          ? '.tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer'
          : 'src/renderer/src/components/word'
      const code = await bundle(name === 'local', extra)
      const css = fs.readFileSync(r + '/styles.css', 'utf8')
      const side = {
        name,
        code,
        css,
        errors: [],
        data: { code: sha(code), css: sha(css), cases: {}, times: [] },
      }
      side.p = await open(browser, side)
      sides.push(side)
    }
    const initial = await seed(sides[0].p)
    for (const key of Object.keys(variants)) {
      for (const side of sides) side.data.cases[key] = await sample(browser, side, initial, key)
      const [u, l] = sides.map((s) => s.data.cases[key])
      for (const f of ['receipt', 'first', 'edited', 'after', 'shifted'])
        assert.deepEqual(l[f], u[f], key + ' ' + f)
      assert.equal(u.xml.content, l.xml.content)
    }
    // Word can also import a square-wrapped variant of the same saved shape.
    const zip = await JSZip.loadAsync(fs.readFileSync(path.join(out, 'up-band.docx')))
    const file = 'word/document.xml'
    const xml = await zip.file(file).async('string')
    zip.file(file, xml.replace('<wp:wrapTopAndBottom/>', '<wp:wrapSquare wrapText="bothSides"/>'))
    const square = await zip.generateAsync({ type: 'nodebuffer' })
    write('square.docx', square)
    for (const side of sides) {
      const sideWrap = await side.p.evaluate(
        async (bytes) => {
          await window.mount(bytes)
          const { textboxes, anchorLine } = window.ed.getJSON().content[2].attrs
          return {
            side: textboxes[0].wrapSide,
            hasLine: !!anchorLine,
            sideShapes: document.querySelectorAll('.doc-protected-wrapside .doc-textbox').length,
          }
        },
        [...square],
      )
      console.log('square', side.name, sideWrap)
      assert.deepEqual(sideWrap, { side: 'left', hasLine: false, sideShapes: 1 })
      side.data.sideWrap = sideWrap
    }
    for (let i = 0; i < 7; i++) {
      for (const s of i % 2 ? [...sides].reverse() : sides) {
        const t = await s.p.evaluate(
          async ({ initial, input }) => {
            const mount = await window.mount(initial)
            const inserted = await window.insert(input)
            if (!inserted.result.mutated) throw Error('insert failed')
            const saved = await window.save()
            const reopen = await window.mount(saved.bytes)
            const text = window.measure().text
            return { mount, insert: inserted.ms, save: saved.ms, reopen, text }
          },
          { initial, input: variants.band },
        )
        assert.deepEqual(t.text, common.text.split('\n'))
        delete t.text
        s.data.times.push(t)
      }
    }
    const results = {
      browser: browser.version(),
      input: sha(Buffer.from(initial)),
      method:
        'Chromium + production editor + save to ZIP bytes + new editor. Alternating order, first two rounds excluded. Milliseconds per band case, no IPC, external requests, disk or paint.',
    }
    for (const s of sides) {
      assert.deepEqual(s.errors, [])
      results[s.name] = s.data
      s.data.median = Object.fromEntries(
        Object.keys(s.data.times[0]).map((k) => [
          k,
          s.data.times
            .slice(2)
            .map((t) => t[k])
            .sort((a, b) => a - b)[2],
        ]),
      )
      console.log(s.name, s.data.median)
    }
    dump('results.json', results)
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
