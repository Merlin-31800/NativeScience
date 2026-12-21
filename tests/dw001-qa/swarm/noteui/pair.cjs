// Same Chromium, input, document model, reference marks and in-memory store.
// The App history and real persistence are verified separately in live.spec.mjs.
const { chromium } = require('playwright')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const { bundle } = require('../../paired-tools.cjs')
const hash = (b) => createHash('sha256').update(b).digest('hex')
const extra = (r) =>
  'export {parseDocx,nextNoteId,readSections} from "@genoffice/docx-engine";' +
  'export {pmDocOptions,blocksToPmDoc} from "./' +
  r +
  '/editor/convert";'
async function sample(data) {
  const a = window.app
  const p = await a.parseDocx(Uint8Array.from(atob(data), (x) => x.charCodeAt(0)))
  const ed = new a.Editor({
    element: document.createElement('div'),
    extensions: a.editorExtensions,
    content: a.blocksToPmDoc(p.blocks, a.readSections(p), a.pmDocOptions(p)),
  })
  const list = (kind) => p[kind + 's']
  const notes = {
    list,
    add(kind, text) {
      const id = a.nextNoteId(list(kind))
      list(kind).push({ id, text })
      return id
    },
    remove(kind, id) {
      const i = list(kind).findIndex((n) => n.id === id)
      if (i < 0) return false
      list(kind).splice(i, 1)
      return true
    },
    replace(kind, id, next) {
      const i = list(kind).findIndex((n) => n.id === id)
      if (i < 0) return false
      list(kind)[i] = next
      return true
    },
  }
  const steps = []
  const act = (name, input = {}) => {
    const t = performance.now()
    const result = a.executeTool(
      ed,
      { name, id: String(steps.length), input },
      {},
      undefined,
      undefined,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      notes,
    )
    const ms = performance.now() - t
    steps.push({
      name,
      input,
      ms,
      result,
      values: [p.footnotes, p.endnotes].map((ns) => ns.map((n) => [n.id, n.text])),
    })
  }
  try {
    act('read_notes')
    act('edit_note', { id: '1', find: 'A', replace: 'B' })
    act('edit_note', {
      kind: 'footnote',
      id: '1',
      find: 'missing',
      replace: 'B',
    })
    act('edit_note', { kind: 'footnote', id: '1', find: 'A', replace: 'B' })
    act('read_notes')
    act('delete_note', { kind: 'footnote', id: '1' })
    act('insert_footnote', { blockIndex: 2, text: 'Fresh A' })
    act('edit_note', {
      kind: 'footnote',
      id: '1',
      find: 'Fresh',
      replace: '新脚注',
    })
    act('edit_note', {
      kind: 'endnote',
      id: '1',
      find: 'End',
      replace: '新尾注',
    })
    act('read_notes')
    const calls = Array.from({ length: 2000 }, (_, i) => ({
      id: 'cycle-' + i,
      name: 'edit_note',
      input: { kind: 'footnote', id: '1', find: i % 2 ? 'B' : 'A', replace: i % 2 ? 'A' : 'B' },
    }))
    const start = performance.now()
    for (const call of calls) {
      const r = a.executeTool(
        ed,
        call,
        {},
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        notes,
      )
      if (!r.mutated || r.isError) throw Error('edit failed')
    }
    const batchMs = performance.now() - start
    if (p.footnotes[0].text !== '新脚注 A' || p.endnotes[0].text !== '新尾注 A')
      throw Error('note mismatch')
    return { steps, batchMs }
  } finally {
    ed.destroy()
  }
}
module.exports = async function pair(root, data, live) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = {
    sha256: hash(data),
    browser: browser.version(),
    scope: 'executeTool only, in-memory note lists, first run + 10 warm, alternating order',
    sides: [],
  }
  try {
    const pages = []
    for (const local of [false, true]) {
      const page = await browser.newPage({ offline: true })
      await page.route('https://fixture.invalid/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><body></body>',
        }),
      )
      await page.goto('https://fixture.invalid/')
      const js = await bundle(local, extra)
      await page.addScriptTag({ content: js })
      pages.push(page)
      report.sides.push({ local, bundle: hash(js), samples: [] })
    }
    const strip = (steps) => steps.map(({ ms, ...rest }) => rest)
    for (let i = 0; i < 11; i++) {
      for (const side of i % 2 ? [1, 0] : [0, 1]) {
        const { steps, batchMs } = await pages[side].evaluate(sample, data.toString('base64'))
        const s = report.sides[side]
        s.samples.push({ stepsMs: steps.map((r) => r.ms), twoThousandEditsMs: batchMs })
        s.steps ??= strip(steps)
        assert.deepEqual(strip(steps), s.steps)
        assert.deepEqual(
          steps.map((r) => !!r.result.isError),
          [false, true, true, false, false, false, false, false, false, false],
        )
        assert.deepEqual(steps[4].values, [[['1', 'Foot B']], [['1', 'End A']]])
        assert.deepEqual(steps[9].values, [[['1', '新脚注 A']], [['1', '新尾注 A']]])
        assert.match(steps[9].result.output, /mark 1 in block 2/)
      }
    }
    assert.deepEqual(report.sides[0].steps, report.sides[1].steps)
    for (const [i, j] of [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 6],
      [4, 7],
    ]) {
      const a = report.sides[0].steps[i],
        b = live.steps[j]
      assert.deepEqual(
        [a.name, a.input, a.result.output, a.result.mutated],
        [b.name, b.input, b.r.output, b.r.mutated],
      )
    }
    for (const s of report.sides) {
      const times = s.samples
        .slice(1)
        .map((t) => t.twoThousandEditsMs / 2000)
        .sort((a, b) => a - b)
      s.medianEditMs = (times[4] + times[5]) / 2
      console.log(s.local ? 'local' : 'upstream', s.medianEditMs)
    }
    report.passed = true
  } finally {
    await browser.close()
    fs.writeFileSync(join(root, 'pair.json'), JSON.stringify(report, null, 2), {
      flag: 'wx',
    })
  }
}
