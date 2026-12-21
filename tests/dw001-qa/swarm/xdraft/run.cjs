// Same bytes in Chrome, real view switching and local storage, no external services.
const { localFiles, render, out } = require('../vtable/run.cjs')
const { build, sha } = require('../updesk/build.cjs')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const fs = require('node:fs')
const assert = require('node:assert/strict')

async function fixture() {
  const zip = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/layout/inputs/format.docx'))
  const part = 'word/document.xml'
  const xml = await zip.file(part).async('string')
  const body =
    Array.from({ length: 34 }, (_, i) => {
      const text = i === 20 ? '连续长段落需要跨页。'.repeat(77) : '批量复核正文及分页位置。'
      return (
        '<w:p><w:pPr>' +
        (i === 16 ? '<w:pageBreakBefore/>' : '') +
        '<w:widowControl w:val="0"/><w:spacing w:lineRule="exact" w:line="360" w:after="60"/></w:pPr><w:r><w:t>ROW ' +
        (i + 1) +
        ' ' +
        text +
        '</w:t>' +
        (i === 11 ? '<w:br w:type="page"/>' : '') +
        '</w:r></w:p>'
      )
    }).join('') +
    '<w:sectPr><w:pgSz w:w="8640" w:h="6600"/><w:pgMar w:left="900" w:right="900" w:top="900" w:bottom="900"/></w:sectPr>'
  zip.file(part, xml.replace(/<w:body[^>]*>[\s\S]*?<\/w:body>/, '<w:body>' + body + '</w:body>'), {
    createFolders: false,
    date: new Date('2020-01-01T00:00:00Z'),
  })
  return zip.generateAsync({ type: 'nodebuffer' })
}
function measure() {
  const pm = document.querySelector('.doc-page')
  const box = pm.getBoundingClientRect()
  const all = (q) => Array.from(document.querySelectorAll(q))
  const sc = pm.closest('.editor-scroll')
  const rect = (el) => {
    const r = el.getBoundingClientRect()
    return [r.x - box.x, r.y - box.y, r.width, r.height]
  }
  const rows = [...pm.children].filter((n) => n.matches('p,h1,h2')).map(rect)
  return {
    mode: pm.closest('.doc-zoom').className,
    width: box.width,
    rows,
    offset: [box.x - sc.getBoundingClientRect().x, box.y - sc.getBoundingClientRect().y],
    text: [...pm.children].filter((n) => n.matches('p,h1,h2')).map((n) => n.innerText),
    chip: all('.doc-fmt-chip').map(rect),
    marks: all('.doc-fmt-label').map((n) => n.innerText),
    forced: all('.page-break-before').map((n) => getComputedStyle(n, '::before').content),
    rules: all('.draft-break').map(rect),
    style: all('.draft-break').map((n) => getComputedStyle(n).borderTopStyle),
    color: all('.draft-break').map((n) => getComputedStyle(n).borderTopColor),
    printGaps: all('.doc-page .page-gap').length,
    viewport: [sc.clientWidth, sc.scrollWidth],
    scrollTop: sc.scrollTop,
    zoom: getComputedStyle(pm.closest('.doc-zoom')).zoom,
    model: window.__aidocs?.editor.state.doc.toJSON(),
  }
}
async function inspect(page, side, record, edit) {
  const id = edit ? side : side + '-reopen'
  const watch = async (trigger) =>
    page.evaluate((trigger) => {
      window.draftMs = undefined
      const handle = () => {
        const t = performance.now()
        const prev = [...document.querySelectorAll('.draft-break')]
          .map((n) => n.style.top)
          .join(',')
        const frame = () => {
          const curr = [...document.querySelectorAll('.draft-break')]
            .map((n) => n.style.top)
            .join(',')
          if (curr && curr !== prev) {
            requestAnimationFrame(() => {
              window.draftMs = performance.now() - t
            })
          } else if (performance.now() - t < 3000) requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      }
      document.addEventListener(trigger, handle, { capture: true, once: true })
    }, trigger)
  const save = async (name) => {
    if (name === 'draft' || name === 'edited')
      await page.waitForFunction(() => window.draftMs > 0, null, { timeout: 5000 })
    await page.waitForTimeout(580)
    const m = (record[name] = await page.evaluate(measure))
    console.log(
      side,
      name,
      m.mode,
      m.zoom,
      m.printGaps,
      m.rules.map((x) => x[1]),
      m.rows[0],
      m.marks,
      m.forced,
    )
    if (name === 'draft' || name === 'edited')
      m.responseMs = await page.evaluate(() => window.draftMs)
    await page.screenshot({ path: out + '/' + id + '-' + name + '.png' })
    if (name === 'draft') {
      const r = await page.locator('.editor-scroll').boundingBox()
      m.crop = sha(
        await page.screenshot({
          clip: { ...r, width: m.viewport[0], height: Math.min(600, r.height) },
          caret: 'hide',
          path: out + '/' + id + '-canvas.png',
        }),
      )
    }
  }
  const pick = (label) => page.getByText(label, { exact: true }).first().click()
  const top = () => page.locator('.editor-scroll').evaluate((n) => n.scrollTo(0, 0))
  await top()
  await save('print')
  await pick('视图')
  await watch('click')
  await pick(side === 'up' ? '草稿' : '草稿视图')
  await top()
  await save('draft')
  if (!edit) {
    const label = page
      .locator('.doc-page > p')
      .filter({ has: page.locator('br.doc-page-br') })
      .first()
    const before = await label.innerText()
    await label.click({ position: { x: 21, y: 12 } })
    await page.keyboard.insertText('定位')
    await page.waitForFunction(() =>
      document.querySelector('.doc-page p:has(br.doc-page-br)').innerText.includes('定位'),
    )
    assert(
      await page
        .locator('.doc-page')
        .first()
        .evaluate((n) => n === document.activeElement),
    )
    await page.keyboard.press('Control+z')
    await page.waitForFunction(
      () => !document.querySelector('.doc-page p:has(br.doc-page-br)').innerText.includes('定位'),
    )
    assert.equal(await label.innerText(), before)
    record.breakTypingUndo = true
    return
  }
  const first = page.locator('.doc-page > p').first()
  await first.click()
  await page.keyboard.press('End')
  await watch('keydown')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('草稿追加正文')
  await save('edited')
  await page.evaluate(() => {
    window.desktop.listPrinters = async () => []
    window.print = window.desktop.print = () => {
      throw Error('unexpected print')
    }
    window.menu('print')
  })
  await page.locator('.print-preview-zoom .pv-page').first().waitFor()
  await page.waitForTimeout(380)
  record.preview = await page.evaluate(() => ({
    rules: document.querySelectorAll('.draft-break').length,
    count: document.querySelectorAll('.pv-page').length,
    visible: document.querySelectorAll('.pv-page .draft-break').length,
  }))
  await page.screenshot({ path: out + '/' + side + '-preview.png' })
  await page.keyboard.press('Escape')
  await save('restored')
}
function verify({ up, local, saved, input }) {
  assert.notEqual(input, saved)
  assert.deepEqual(local.print.rows, up.print.rows)
  assert.deepEqual(local.reopen.print.rows, up.reopen.print.rows)
  assert.equal(up.draft.rows.length, 34)
  assert.equal(up.edited.rows.length, 35)
  assert.deepEqual(up.draft.marks, ['分页符'])
  assert.deepEqual(up.draft.forced, ['"分页符"'])
  assert.equal(up.draft.rules.length, 4)
  assert.deepEqual(up.draft.style, Array(4).fill('dotted'))
  assert.deepEqual(local.preview, up.preview)
  assert.equal(up.preview.visible, 0)
  assert.equal(up.preview.rules, 0)
  assert(up.preview.count > 1)
  for (const side of [up, local]) {
    assert.deepEqual(side.print.model, side.draft.model)
    assert.deepEqual(side.edited.model, side.restored.model)
    assert.deepEqual(side.reopen.print.model, side.reopen.draft.model)
    assert.equal(side.print.printGaps, 6)
    assert.equal(side.reopen.breakTypingUndo, true)
    assert.equal(side.print.rules.length, 0)
    assert.notDeepEqual(side.edited.rules, side.draft.rules)
    assert.deepEqual(side.restored.rules, side.edited.rules)
    assert.deepEqual(side.reopen.draft.rules, side.edited.rules)
    assert.equal(side.edited.text[1], '草稿追加正文')
    assert.equal(side.reopen.draft.text[1], '草稿追加正文')
    for (const state of [side.draft, side.edited, side.reopen.draft]) assert(state.responseMs > 0)
  }
  for (const phase of ['draft', 'edited', 'restored', 'reopen']) {
    const read = (s) => (phase === 'reopen' ? s.reopen.draft : s[phase])
    const a = read(up),
      b = read(local)
    console.log(phase, a.responseMs, b.responseMs, a.offset, b.offset, a.color[0], b.color[0])
    assert.match(b.mode, /view-draft/)
    assert.equal(b.printGaps, 0)
    console.log('chip', a.chip, b.chip)
    if (a.crop) console.log('canvas png equal', a.crop === b.crop)
    for (const k of [
      'marks',
      'forced',
      'style',
      'color',
      'offset',
      'width',
      'viewport',
      'text',
      'rows',
      'rules',
    ]) {
      assert.deepEqual(b[k], a[k], phase + ' ' + k)
    }
  }
  console.log('PASS')
}
async function main() {
  console.log(out)
  const { files, meta } = await build()
  files['index.html'] = Buffer.from(
    files['index.html'].toString().replace('</head>', '<script src="./menu.js"></script></head>'),
  )
  const own = await localFiles(files['index.html'])
  files['menu.js'] = own['menu.js'] = Buffer.from(
    'window.desktop.onMenuCommand=fn=>{window.menu=fn;return ()=>{if(window.menu===fn)delete window.menu}}',
  )
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const bytes = await fixture()
  assert.equal(meta.rev, '0688a85052a5e9143e2f25c38c61b73fb4a9a026')
  fs.writeFileSync(out + '/input.docx', bytes)
  const report = { rev: meta.rev, input: sha(bytes) }
  try {
    for (const side of ['up', 'local']) {
      const state = (report[side] = {})
      await render(browser, side === 'up' ? files : own, side === 'local', bytes, 'draft', {
        height: 960,
        ready: '.doc-page p',
        edit:
          side === 'local' ? async (page) => page.locator('.doc-page').first().focus() : undefined,
        inspect: async (page, row) => {
          state.ms = row.visibleMs
          await inspect(page, side, state, true)
        },
      })
      fs.writeFileSync(out + '/draft.json', JSON.stringify(report, null, 2))
    }
    const saved = fs.readFileSync(out + '/draft.docx')
    report.saved = sha(saved)
    for (const side of ['up', 'local']) {
      const state = (report[side].reopen = {})
      await render(browser, side === 'up' ? files : own, side === 'local', saved, 'reopen', {
        height: 960,
        ready: '.doc-page p',
        inspect: async (page, row) => {
          state.ms = row.visibleMs
          await inspect(page, side, state, false)
        },
      })
      fs.writeFileSync(out + '/draft.json', JSON.stringify(report, null, 2))
    }
    verify(report)
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
