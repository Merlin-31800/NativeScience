// R8-27. Run from the project root after preparing the pinned upstream dependencies.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const sha = (b) => createHash('sha256').update(b).digest('hex')
const out = '.tmp/textbox'
const fixture = { text: 'Box', width: 100, height: 55, x: 0, y: 0, fontSize: '12pt' }
const extra = (r) =>
  [
    "export { undo, redo, closeHistory } from '@tiptap/pm/history'",
    "export { buildBlankDocx, parseDocx, saveDocx } from '@genoffice/docx-engine'",
    "export { pmDocToSavePlan, blocksToPmDoc } from './" + r + "/editor/convert'",
    "export { buildStandaloneHtml } from './" + r + "/html-export'",
  ].join(';\n')

async function setup(bytes) {
  const api = window.app
  const raw = bytes ? new Uint8Array(bytes) : await api.buildBlankDocx()
  const parsed = await api.parseDocx(raw)
  const ed = new api.Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: api.editorExtensions,
    content: api.blocksToPmDoc(parsed.blocks, parsed.sections),
    editorProps: { attributes: { class: 'doc-page' } },
  })
  window.ed = ed
  window.state = () => {
    const n = ed.getJSON().content.find((item) => item.attrs?.textboxes?.length)
    const box = n.attrs.textboxes[0]
    const el = ed.view.dom.querySelector('.doc-textbox')
    return {
      width: box.widthPx,
      height: box.heightPx,
      angle: box.rotDeg ?? 0,
      turn: el.parentElement.style.transform,
      body: el.style.transform,
      text: el.textContent,
    }
  }
  window.save = async () => {
    const start = performance.now()
    const plan = api.pmDocToSavePlan(ed.getJSON(), parsed.blocks)
    const saved = await api.saveDocx(parsed, plan.saveBlocks)
    return { ms: performance.now() - start, bytes: [...saved] }
  }
  window.frame = () =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now()))),
    )
  window.viewHistory = (direction) => {
    api[direction](ed.view.state, ed.view.dispatch)
    return window.state()
  }
  window.call = async (input) => {
    const start = performance.now()
    const result = await api.executeTool(ed, { name: 'insert_text_box', input }, {})
    const receipt = performance.now()
    const frame = await window.frame()
    return { result, receiptMs: receipt - start, frameMs: frame - start, html: ed.getHTML() }
  }
  return [...raw]
}

async function drag(page, rotate) {
  await page.evaluate(() => {
    window.ed.view.focus()
    window.ed.view.dispatch(window.app.closeHistory(window.ed.view.state.tr))
  })
  const box = page.locator('.doc-textbox')
  const rect = await box.boundingBox()
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
  const selector = rotate ? '.box-rotate-handle' : '.box-resize-handle'
  const grip = await page.locator(selector).boundingBox()
  assert(grip, selector)
  const x = grip.x + grip.width / 2,
    y = grip.y + grip.height / 2
  await page.mouse.move(x, y)
  assert.equal(
    await page.evaluate(
      ({ x, y, selector }) => document.elementFromPoint(x, y)?.matches(selector),
      { x, y, selector },
    ),
    true,
    selector,
  )
  if (rotate) await page.keyboard.down('Shift')
  await page.mouse.down()
  if (rotate === 'clear') await page.mouse.move(rect.x + rect.width / 2, rect.y - 20, { steps: 5 })
  else if (rotate)
    await page.mouse.move(rect.x + rect.width + 15, rect.y + rect.height / 2 + 4, { steps: 5 })
  else await page.mouse.move(x + 30, y + 20, { steps: 5 })
  await page.evaluate(() =>
    window.addEventListener('mouseup', () => (window.upAt = performance.now()), {
      once: true,
      capture: true,
    }),
  )
  await page.mouse.up()
  if (rotate) await page.keyboard.up('Shift')
  return page.evaluate(async () => ({
    value: window.state(),
    frameMs: (await window.frame()) - window.upAt,
  }))
}

async function one(browser, isLocal, seed) {
  const label = isLocal ? 'local' : 'up'
  const code = await bundle(isLocal, extra)
  const base = isLocal
    ? 'src/renderer/src/components/word'
    : '.tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer'
  const css = fs.readFileSync(base + '/styles.css', 'utf8')
  const errors = []
  async function open(bytes) {
    const page = await browser.newPage({
      locale: 'zh-CN',
      offline: true,
      viewport: { width: 1440, height: 900 },
    })
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.route('**/*', (r) => r.abort())
    await page.route(
      'https://fixture.invalid/',
      (r) =>
        r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
      { times: 1 },
    )
    await page.goto('https://fixture.invalid/')
    await page.addStyleTag({ content: css })
    await page.addStyleTag({
      content: 'body{padding:120px} .doc-page{width:700px;min-height:280px}',
    })
    await page.addScriptTag({ content: code })
    const initial = await page.evaluate(setup, bytes)
    return { page, initial }
  }
  const { page, initial } = await open(seed)
  const inserted = await page.evaluate((x) => window.call(x), fixture)
  assert.equal(inserted.result.mutated, true)
  const resize = await drag(page, false)
  assert.equal(resize.value.width, 163)
  assert.equal(resize.value.height, 93)
  const turn = await drag(page, true)
  assert.equal(turn.value.angle, 90)
  assert.equal(turn.value.turn, 'rotate(90deg)')
  assert.equal(turn.value.body, '')
  const undo = await page.evaluate(() => window.viewHistory('undo'))
  const redo = await page.evaluate(() => window.viewHistory('redo'))
  assert.deepEqual(undo, resize.value)
  assert.deepEqual(redo, turn.value)
  const exported = await page.evaluate(() =>
    window.app.buildStandaloneHtml(window.ed.view.dom, { title: 'Box' }),
  )
  if (isLocal) assert(!/box-(?:rotate|resize)-handle/.test(exported))
  const saved = await page.evaluate(() => window.save())
  await page.close()
  const buffer = Buffer.from(saved.bytes)
  fs.writeFileSync(out + '/' + label + '.docx', buffer)
  const zip = await JSZip.loadAsync(buffer)
  const xml = await zip.file('word/document.xml').async('string')
  assert.match(xml, /<a:xfrm\b[^>]*\brot="5400000"/)
  assert.match(xml, /<wp:extent\b[^>]*cx="1552575"[^>]*cy="885825"/)
  const reload = await open(saved.bytes)
  const reopened = await reload.page.evaluate(() => window.state())
  assert.deepEqual(reopened, turn.value)
  const cleared = await drag(reload.page, 'clear')
  assert.equal(cleared.value.angle, 0)
  assert.equal(cleared.value.turn, '')
  const resaved = await reload.page.evaluate(() => window.save())
  const second = await JSZip.loadAsync(Buffer.from(resaved.bytes))
  const secondXml = await second.file('word/document.xml').async('string')
  assert.doesNotMatch(secondXml, /<a:xfrm\b[^>]*\brot=/)
  assert.match(secondXml, /<w:t[^>]*>Box<\/w:t>/)
  const guarded = await reload.page.evaluate(() => {
    const before = window.state()
    window.ed.setEditable(false)
    const grip = document.querySelector('.box-rotate-handle')
    grip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 50, clientY: 20 }))
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 250, clientY: 300 }))
    window.dispatchEvent(new MouseEvent('mouseup', { clientX: 250, clientY: 300 }))
    return { before, after: window.state() }
  })
  assert.deepEqual(guarded.before, guarded.after)
  await reload.page.close()
  const floating = await open(initial)
  const floatingInput = { ...fixture, wrap: 'none', x: 30, y: 45 }
  const floated = await floating.page.evaluate((x) => window.call(x), floatingInput)
  assert.equal(floated.result.mutated, true)
  const positioned = await floating.page.evaluate(() => {
    const rotator = document.querySelector('.doc-protected-floating > .box-rotator')
    const box = rotator.querySelector('.doc-textbox')
    return [
      getComputedStyle(rotator).position,
      rotator.offsetLeft,
      rotator.offsetTop,
      getComputedStyle(box).position,
    ]
  })
  assert.deepEqual(positioned, ['absolute', 40, 60, 'static'])
  const rotatedFloat = await drag(floating.page, true)
  assert.equal(rotatedFloat.value.angle, 90)
  assert.equal(rotatedFloat.value.body, '')
  await floating.page.close()
  assert.deepEqual(errors, [])
  const data = {
    seedSha256: sha(Buffer.from(initial)),
    browser: browser.version(),
    floatingInput,
    positioned,
    rotatedFloat,
    timingMethod:
      'Tool call through receipt, call or mouseup capture through two animation frames, save plan through ZIP bytes. Single samples in ms.',
    scriptSha256: sha(code),
    cssSha256: sha(css),
    fixture,
    result: inserted.result,
    html: inserted.html,
    resize,
    turn,
    undo,
    redo,
    reopened,
    cleared,
    guarded,
    receiptMs: inserted.receiptMs,
    insertFrameMs: inserted.frameMs,
    saveMs: saved.ms,
    docxSha256: sha(buffer),
  }
  fs.writeFileSync(out + '/' + label + '.json', JSON.stringify(data, null, 2))
  console.log(label, data.receiptMs, data.insertFrameMs, resize.frameMs, turn.frameMs, saved.ms)
  return { data, initial }
}

async function main() {
  fs.mkdirSync(out, { recursive: true })
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  try {
    console.log(browser.version())
    const up = await one(browser, false)
    const local = await one(browser, true, up.initial)
    for (const key of ['seedSha256', 'result', 'html', 'undo', 'redo', 'reopened'])
      assert.deepEqual(local.data[key], up.data[key], key)
    console.log('R8-27 editor / gesture / XML / fresh-page assertions passed')
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
