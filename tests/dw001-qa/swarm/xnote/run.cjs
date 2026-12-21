// node tests/dw001-qa/swarm/xnote/run.cjs
// Fixed GenOffice panel + offline stream fixture vs. production closed-document
// ToolRegistry + DocxStorage. Compare both saved packages in both renderers.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require('playwright')
const { build, sha } = require('../updesk/build.cjs')
const { out, localFiles, render } = require('../vtable/run.cjs')
const { edits, test } = require('./cases.cjs')
const read = name => fs.readFileSync(path.join(out, name))
const save = (name, value) => fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2))
const source = fs.readFileSync(require.resolve('../updesk/run.cjs'), 'utf8')
// Reuse the offline desktop mock, but allow negative tool receipts and no save.
const setup = source.slice(source.indexOf('function setup('), source.indexOf('async function createDriver('))
assert(setup.startsWith('function setup('))

async function upstream(browser, files, before, step) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1440 },
    locale: 'zh-CN', offline: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(12000)
  const base = 'https://docs.invalid/'
  let after = before
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    const url = route.request().url()
    const key = url.startsWith(base) && url.slice(base.length)
    const data = key === 'input.docx' ? before :
      ({ 'main.tsx': files['main.js'], 'parse-worker.ts': files['parse-worker.js'] })[key] || files[key]
    if (!data) {
      errors.push(url)
      return route.abort()
    }
    const type = ({ html: 'text/html', css: 'text/css', tsx: 'text/javascript', ts: 'text/javascript',
      ttf: 'font/ttf', png: 'image/png' })[key.split('.').pop()] || 'application/octet-stream'
    return route.fulfill({ contentType: type, body: Buffer.from(data) })
  })
  await page.exposeFunction('saveBytes', (file, data) => {
    assert(!step.reject)
    assert.equal(file, 'D:/DW001-Fixture/input.docx')
    assert.equal(before, after)
    after = Buffer.from(data, 'base64')
    fs.writeFileSync(path.join(out, 'up-result.docx'), after, { flag: 'wx' })
  })
  const config = { name: test.name, args: step.args, prompt: step.prompt, hash: sha(before) }
  await page.addInitScript('(' + setup + ')(' + JSON.stringify(config) + ')')
  try {
    await page.goto(base + 'index.html')
    await page.waitForFunction(() => document.body.innerText.includes('已打开 input.docx'))
    const notes = page.locator('.page-note-text')
    await notes.nth(1).waitFor({ state: 'attached' })
    const first = await notes.allTextContents()
    const composer = page.locator('.ai-composer textarea:visible').first()
    await composer.fill(step.prompt)
    const sent = await page.evaluate(() => performance.now())
    await composer.press('Enter')
    await page.waitForFunction(() => window.fixture.turns.some(t => t.result.length))
    await page.getByText('DW001-RECEIPT', { exact: true }).first().waitFor()
    const turn = await page.evaluate(() => window.fixture.turns.find(t => t.result.length))
    const [result] = turn.result
    assert.equal(turn.result.length, 1)
    assert.equal(result.name, 'edit_note')
    assert.equal(!!result.isError, step.reject)
    const now = await notes.allTextContents()
    if (step.reject) {
      assert.match(result.output, step.reason)
      assert.deepEqual(now, first)
      assert(before.equals(after))
    } else {
      assert(first.some(n => n.includes('End seed')))
      assert(now.some(n => n.includes('End updated')))
      await page.keyboard.press('Control+s')
      await page.waitForFunction(() => window.fixture.saves.length > 0)
      await test.verify({ before, after, output: result.output, side: 'up' })
    }
    const saves = await page.evaluate(() => window.fixture.saves)
    assert.equal(saves.length, step.reject ? 0 : 1)
    assert.deepEqual(errors, [])
    return { key: step.key, before: sha(before), after: sha(after), result,
      receiptMs: turn.at - sent, saves, first, now }
  } finally {
    await page.screenshot({ path: path.join(out, 'up-call-' + step.key + '.png') })
    await page.close()
  }
}

function capture() {
  const root = document.querySelector('.page-wrap')
  const origin = root.getBoundingClientRect()
  const grab = sel => Array.from(root.querySelectorAll(sel), el => {
    const r = el.getBoundingClientRect()
    const css = getComputedStyle(el)
    return { text: el.textContent, kind: el.dataset.noteKind, id: el.dataset.noteRef,
      style: [css.fontSize, css.fontStyle, css.fontWeight, css.color],
      box: [r.x - origin.x, r.y - origin.y, r.width, r.height] }
  })
  return { refs: grab('.doc-note-ref'), notes: grab('.page-note-text') }
}

async function main() {
  console.log(out)
  execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config',
    path.join(__dirname, 'vitest.config.mjs')], {
    env: { ...process.env, XNOTE_DIR: out }, stdio: 'inherit',
  })
  const registry = JSON.parse(read('registry.json'))
  const before = read('input.docx')
  const { files, meta } = await build()
  const own = await localFiles(files['index.html'])
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = { rev: meta.rev, browser: browser.version(), input: sha(before),
    registry, panel: [], views: {} }
  try {
    for (const [i, step] of edits.entries()) {
      const row = await upstream(browser, files, before, step)
      report.panel.push(row)
      console.log(step.key, row.result.output)
      assert.equal(row.before, registry[i].before)
      assert.equal(!!row.result.isError, registry[i].isError)
      assert.equal(row.saves.length, registry[i].writes)
    }
    for (const [key, bytes] of [['initial', before], ['upstream', read('up-result.docx')],
      ['native', read('result.docx')]]) {
      const pair = report.views[key] = { sha: sha(bytes) }
      for (const local of [false, true]) {
        const side = local ? 'local' : 'up'
        const stats = await render(browser, local ? own : files, local, bytes, key, {
          ready: '.doc-note-ref',
          inspect: async page => { pair[side] = await page.evaluate(capture) },
        })
        const data = pair[side]
        data.visibleMs = stats.visibleMs
        assert.equal(data.refs.length, 2)
        assert.equal(data.notes.length, 2)
        assert.deepEqual(data.refs.map(({ text, kind, id }) => [text, kind, id]),
          [['1', 'footnote', '1'], ['i', 'endnote', '1']])
        assert.deepEqual(data.notes.map(n => n.text), ['Foot seed', key === 'initial' ? 'End seed' : 'End updated'])
        assert.deepEqual(data.notes[0], report.views.initial[side].notes[0])
        assert([...data.refs, ...data.notes].every(n => n.box[2] > 0 && n.box[3] > 0))
        if (key !== 'initial') assert.deepEqual(data.refs, report.views.initial[side].refs)
      }
      const items = data => [...data.refs, ...data.notes]
      const describe = data => items(data).map(({ box, ...rest }) => rest)
      const local = items(pair.local)
      pair.delta = Math.max(...items(pair.up).flatMap((item, i) =>
        item.box.map((x, j) => Math.abs(x - local[i].box[j]))))
      console.log(key, pair.delta)
      assert.deepEqual(describe(pair.local), describe(pair.up))
      assert(pair.delta <= 1, 'reference or note moved by more than one CSS pixel')
    }
    for (const side of ['up', 'local']) {
      assert.deepEqual(report.views.native[side].notes, report.views.upstream[side].notes)
    }
    report.pass = true
  } finally {
    save('xnote.json', report)
    await browser.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
