// Candidate 7. The upstream file chooser returns synthetic CSV rows through its IPC contract.
// Local uses an actual file input and reads the same CSV. All rendering is offline.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { build, sha } = require('../updesk/build.cjs')
const { localFiles, render, out } = require('../vtable/run.cjs')
const frames = () =>
  new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))
const names = ['Amber', 'Beryl', 'Coral, C', 'Dawn', 'Elm']
const rows = names.map((Name, i) => ({ Name, 'Test No': 'R0' + (i + 1) }))
const csv = Buffer.from(
  'Name,Test No\r\n' + rows.map((r) => '"' + r.Name + '",' + r['Test No']).join('\r\n') + '\r\n',
)
async function fixture() {
  const z = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/layout/inputs/adjacent.docx'))
  const xml = await z.file('word/document.xml').async('string')
  const body =
    '<w:p><w:r><w:t xml:space="preserve">Recipient: </w:t></w:r>' +
    '<w:fldSimple w:instr=" MERGEFIELD Name "><w:r><w:t>«Name»</w:t></w:r></w:fldSimple></w:p>' +
    '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> MERGEFIELD "Test No" \\* MERGEFORMAT </w:instrText></w:r>' +
    '<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>«Test No»</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
  z.file('word/document.xml', xml.replace('<w:body>', '<w:body>' + body), {
    date: new Date(2025, 0, 1),
  })
  return z.generateAsync({ type: 'nodebuffer' })
}
async function check(p, side, log) {
  const local = side === 'local'
  const paper = p.locator('.doc-page').first()
  const base = await paper.innerText()
  const source = {
    path: 'D:/DW001-Fixture/records.csv',
    name: 'records.csv',
    fields: ['Name', 'Test No'],
    records: rows,
  }
  if (!local)
    await p.evaluate((source) => {
      window.desktop.pickMergeDataSource = async () => ({ ok: true, source })
    }, source)
  await p.locator('[data-tab=mailings]').first().click()
  await p.evaluate(frames)
  const number = p.locator('.mailings-field input').first()
  const status = p.getByTestId('mailings-record-status')
  const button = (text) => p.locator('.ribbon-body button').filter({ hasText: text }).first()

  assert(await number.isDisabled())
  if (local) {
    const chooser = p.waitForEvent('filechooser')
    await button('选择收件人').click()
    await (await chooser).setFiles({ name: 'records.csv', mimeType: 'text/csv', buffer: csv })
  } else await button('选择收件人').click()
  await p.waitForFunction(() => !document.querySelector('.mailings-field input')?.disabled)
  assert.equal(await number.inputValue(), '1')
  await button('预览结果').click()
  await p.evaluate(frames)
  for (const [input, target, submit] of [
    ['start', 1],
    ['3', 3],
    ['0', 1, 'Tab'],
    ['99', 5],
    ['-7', 1],
    ['4', 4],
    ['bad', 4],
    ['2.5', 4],
    ['', 4],
    ['上一条', 3],
    ['最后一条', 5],
    ['第一条', 1],
    ['下一条', 2],
  ]) {
    const nav = /条$/.test(input)
    if (!nav && input !== 'start') {
      await number.click()
      await p.keyboard.press('Control+a')
      await p.keyboard.press('Backspace')
      await p.keyboard.type(input)
    }
    const start = performance.now()
    if (nav) await p.getByRole('button', { name: input, exact: true }).click()
    else if (input !== 'start') await p.keyboard.press(submit || 'Enter')
    await p.evaluate(frames)
    const ms = performance.now() - start
    const values = await paper.locator('.doc-merge-preview').allTextContents()
    const item = {
      input,
      target,
      ms,
      value: await number.inputValue(),
      status: await status.innerText(),
      values,
      rects: await paper.evaluate((el) => {
        const box = el.getBoundingClientRect()
        return Array.from(el.querySelectorAll('.doc-merge-preview'), (e) => {
          const r = e.getBoundingClientRect()
          return [r.x - box.x, r.y - box.y, r.width, r.height]
        })
      }),
    }
    console.log(side, input, item.value, item.status, values)
    log.samples.push(item)
    assert.equal(item.value, String(target))
    assert.equal(item.status, '第 ' + target + ' 条，共 5 条')
    assert.deepEqual(values, Object.values(rows[target - 1]))
    assert(item.rects.every((r) => r[2] > 0 && r[3] > 0))
    if (input === '3' || input === 'bad')
      await p.screenshot({ path: out + '/' + side + '-' + input + '.png' })
  }
  await button('预览结果').click()
  await p.evaluate(frames)
  assert.equal(await paper.innerText(), base)
}
async function main() {
  console.log(out)
  const bytes = await fixture()
  fs.writeFileSync(out + '/input.docx', bytes)
  fs.writeFileSync(out + '/records.csv', csv)
  const { files, meta } = await build(),
    own = await localFiles(files['index.html'])
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = {
    source: meta.rev,
    input: sha(bytes),
    csv: sha(csv),
    browser: browser.version(),
    js: sha(own['main.js']),
    css: sha(own['main.css']),
  }
  try {
    for (const side of ['up', 'local']) {
      const local = side === 'local'
      await render(browser, local ? own : files, local, bytes, 'mail', {
        inspect: async (p, r) =>
          check(p, side, (report[side] = { visibleMs: r.visibleMs, samples: [] })),
      })
    }
    assert(fs.readFileSync(out + '/mail.docx').equals(bytes))
    await render(browser, own, true, bytes, 'save', {
      edit: async (p) => {
        await p.locator('[data-tab=mailings]').first().click()
        const chooser = p.waitForEvent('filechooser')
        const button = (text) => p.locator('.ribbon-body button').filter({ hasText: text }).first()
        await button('选择收件人').click()
        await (await chooser).setFiles({ name: 'records.csv', mimeType: 'text/csv', buffer: csv })
        await button('预览结果').click()
        const number = p.locator('.mailings-field input').first()
        await number.click()
        await p.keyboard.press('Control+a')
        await p.keyboard.type('3')
        await p.keyboard.press('Enter')
        const paper = p.locator('.doc-page').first()
        await paper.locator('p').first().click()
        await p.keyboard.press('Control+Home')
        await p.keyboard.type('Edited ')
        await p.evaluate(frames)
        assert.match(await paper.innerText(), /Edited Recipient/)
        assert.deepEqual(
          await paper.locator('.doc-merge-preview').allTextContents(),
          Object.values(rows[2]),
        )
        await p.screenshot({ path: out + '/local-save-preview.png' })
      },
    })
    const saved = fs.readFileSync(out + '/save.docx')
    const zip = await JSZip.loadAsync(saved)
    const xml = await zip.file('word/document.xml').async('string')
    assert.match(xml, /Edited/)
    assert.equal(xml.match(/MERGEFIELD/g)?.length, 2)
    for (const part of Object.keys(zip.files)) {
      const data = await zip.file(part)?.async('string')
      if (data) assert(!data.includes('Coral, C') && !data.includes('R03'), part)
    }
    report.saved = sha(saved)
    for (const side of ['up', 'local']) {
      const local = side === 'local'
      await render(browser, local ? own : files, local, saved, 'reopen', {
        inspect: async (p) => {
          const paper = p.locator('.doc-page').first()
          const shown = await paper.innerText()
          assert.match(shown, /Edited Recipient: «Name»/)
          assert.match(shown, /«Test No»/)
          assert.equal(await paper.locator('.doc-merge-preview').count(), 0)
          await p.locator('[data-tab=mailings]').first().click()
          assert(await p.locator('.mailings-field input').first().isDisabled())
        },
      })
    }
    report.maxDelta = Math.max(
      ...report.up.samples.flatMap((row, i) =>
        row.rects.flatMap((rect, j) =>
          rect.map((x, k) => Math.abs(x - report.local.samples[i].rects[j][k])),
        ),
      ),
    )
    console.log('Max field geometry delta', report.maxDelta)
    assert(report.maxDelta <= 1)
  } finally {
    fs.writeFileSync(out + '/report.json', JSON.stringify(report, null, 2))
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
