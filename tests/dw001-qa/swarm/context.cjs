// Run with node tests/dw001-qa/swarm/context.cjs from an isolated DW-001 checkout.
// This exercises real renderer tools and editors. No model, IPC, persistence or network.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const digest = (text) => createHash('sha256').update(text).digest('hex')
const text = (text, marks) => ({ type: 'text', text, ...(marks ? { marks } : {}) })
const para = (...content) => ({ type: 'docParagraph', content })
const list = (body, numId = '1', attrs = {}) => ({
  type: 'docListItem',
  attrs: { numId, ilvl: 0, kind: 'ordered', ...attrs },
  content: [text(body)],
})
const table = (...cells) => ({
  type: 'docTable',
  content: [
    { type: 'docTableRow', content: cells.map((content) => ({ type: 'docTableCell', content })) },
  ],
})
const level = (numId, numFmt, lvlText) => [
  numId,
  {
    numId,
    abstractNumId: numId,
    levels: { 0: { numFmt, lvlText, start: 1 } },
    startOverrides: {},
  },
]
const defs = [level('1', 'decimal', '%1.'), level('2', 'bullet', '•'), level('3', 'bullet', 'o')]
const samples = [
  ['adjacent', [para(text('Alpha')), para(text('Beta')), para(text('Gamma'))], [3, 14, 16]],
  ['table', [table([para(text('Left'))], [para(text('Right'))])], [2, 9, 10]],
  ['multi-para-cell', [table([para(text('a')), para(text('b'))], [para(text('cc'))])], [3, 4, 6]],
  ['decimal', [list('one'), list('two')], [4, 6, 7]],
  ['bullets', [list('one', '2'), list('two', '3')], [3, 6, 7]],
  [
    'deleted-list',
    [list('one'), list('gone', '1', { blockRevision: { kind: 'del' } }), list('two')],
    [4, 6, 7],
  ],
  ['cell-list', [table([list('one')], [list('two')])], [4, 6, 7]],
  [
    'inline-deletion',
    [para(text('No'), text('old', [{ type: 'del' }]), text(' Change'))],
    [2, 8, 9],
  ],
  [
    'math-ruby',
    [
      para({ type: 'docInlineMath', attrs: { text: 'x+y' } }, text(' '), {
        type: 'docRuby',
        attrs: { base: '字', rt: 'zi' },
      }),
    ],
    [2, 4, 5],
  ],
  [
    'nested',
    [
      table([
        {
          type: 'docNestedTable',
          attrs: { model: { rows: [[{ paras: ['Red', 'Blue'], colSpan: 1, rowSpan: 1 }]] } },
        },
      ]),
    ],
    [2, 7, 8],
  ],
  [
    'nested-list',
    [
      table([
        {
          type: 'docNestedTable',
          attrs: {
            model: {
              rows: [
                [
                  {
                    paras: ['Red'],
                    richParas: [{ list: { numId: '1', ilvl: 0 }, runs: [{ text: 'Red' }] }],
                    colSpan: 1,
                    rowSpan: 1,
                  },
                ],
              ],
            },
          },
        },
      ]),
    ],
    [2, 3, 3],
  ],
  ['mixed', [para(text('a→b 0.75 p<0.05 a/b 汉……字'))], [10, 20, 24]],
  ['long', Array.from({ length: 400 }, () => para(text('Alpha beta'))), [800, 3600, 4399]],
]
function run({ content, defs }) {
  const { Editor, editorExtensions, executeTool } = window.app
  const ed = new Editor({ extensions: editorExtensions, content: { type: 'doc', content } })
  try {
    ed.storage.listNumbering.defs = new Map(defs)
    const start = ed.state.doc
    const selection = ed.state.selection
    let updates = 0
    ed.on('update', () => updates++)
    const call = { name: 'get_document_context', input: {} }
    const ids = { ordered: null, bullet: null }
    const read = () => executeTool(ed, call, ids)
    const t = performance.now()
    const result = read()
    const firstMs = performance.now() - t
    if (result.isError || result.mutated !== false || typeof result.output !== 'string')
      throw Error('bad response')
    for (let i = 0; i < 4; i++) read()
    const repeats = content.length > 50 ? 40 : 500
    const batchesMs = []
    for (let j = 0; j < 7; j++) {
      const t0 = performance.now()
      for (let i = 0; i < repeats; i++) {
        const r = read()
        if (r.output !== result.output || r.isError || r.mutated !== false)
          throw Error('unstable response')
      }
      batchesMs.push((performance.now() - t0) / repeats)
    }
    if (updates || ed.state.doc !== start || !ed.state.selection.eq(selection))
      throw Error('read changed document')
    return {
      result,
      firstMs,
      repeats,
      batchesMs,
      medianMs: [...batchesMs].sort((a, b) => a - b)[3],
    }
  } finally {
    ed.destroy()
  }
}
async function main() {
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const report = {
    browser: browser.version(),
    tool: 'get_document_context',
    defs,
    samples,
    variants: {},
  }
  const errors = []
  try {
    for (const variant of ['upstream', 'local']) {
      const code = await bundle(variant === 'local')
      const page = await browser.newPage({ locale: 'zh-CN', offline: true })
      page.on('pageerror', (e) => errors.push(e.message))
      await page.route('**/*', (route) => {
        errors.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html lang="zh-CN"><body></body></html>',
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      const rows = {}
      for (const [name, content] of samples) {
        rows[name] = await page.evaluate(run, { content, defs })
      }
      report.variants[variant] = { bundle: digest(code), rows }
      await page.close()
    }
  } finally {
    await browser.close()
  }
  const { upstream, local } = report.variants
  for (const [name, , expected] of samples) {
    const up = upstream.rows[name],
      here = local.rows[name]
    const match =
      /Full-text stats: words (\d+), characters \(no spaces\) (\d+), characters \(with spaces\) (\d+)/.exec(
        up.result.output,
      )
    const stats = match?.slice(1).map(Number)
    if (String(stats) !== String(expected))
      errors.push(name + ' unexpected reference stats ' + stats)
    try {
      assert.deepEqual(here.result, up.result)
    } catch {
      errors.push(name + ' output differs')
    }
    console.log(name, stats, up.medianMs.toFixed(4), here.medianMs.toFixed(4))
  }
  fs.mkdirSync('.tmp/context', { recursive: true })
  fs.writeFileSync(
    '.tmp/context/report.json',
    JSON.stringify({ ...report, errors }, null, 2) + '\n',
  )
  assert.deepEqual(errors, [])
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
