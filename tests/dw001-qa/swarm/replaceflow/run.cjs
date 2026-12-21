// node tests/dw001-qa/swarm/replaceflow/run.cjs
// Storage and approval run in Vitest. Browser timings are editor-only on that same PM input.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { join, resolve } = require('node:path')
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require('node:fs')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const sha = (data) => createHash('sha256').update(data).digest('hex')
const root = resolve('.tmp/replaceflow')
mkdirSync(root, { recursive: true })
const run = mkdtempSync(join(root, 'run-'))
console.log(run)
for (const spec of ['flow', 'reopen']) {
  execFileSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--config',
      join(__dirname, 'vitest.config.mjs'),
      join(__dirname, spec + '.fixture.mjs'),
    ],
    { env: { ...process.env, DW_REPLACE_DIR: run }, stdio: 'inherit', windowsHide: true },
  )
}
const { input, args, second, cross, expected, times } = JSON.parse(
  readFileSync(join(run, 'live.json')),
)
const cold = JSON.parse(readFileSync(join(run, 'reopen.json')))

async function evaluate({ input, args, second, cross, kind }) {
  const { Editor, editorExtensions, executeTool, undo, redo, planRange, parts } = window.app
  const ed = new Editor({ extensions: editorExtensions, content: input })
  try {
    const target = kind === 'cross' ? cross : second
    ed.commands.setTextSelection({ from: target.to, to: target.from })
    const doc = ed.state.doc
    const scope = { startIndex: 0, endIndex: kind === 'cross' ? 1 : 0, isRange: true, ...target }
    ed.commands.setTextSelection({ from: 1, to: second.from })
    const start = performance.now()
    let rejected = false
    if (kind === 'plan') {
      const plan = planRange(ed, parts(doc, target.from, target.to), args.html, undefined, true)
      if (plan.warnings.length) throw Error('unexpected warning')
      plan.apply()
    } else {
      const out = await executeTool(
        ed,
        { name: 'replace_selection', input: args },
        { ordered: null, bullet: null },
        undefined,
        undefined,
        { doc, scope },
      )
      rejected = !!out.isError
    }
    const ms = performance.now() - start
    const after = ed.state.doc
    const { from, to } = ed.state.selection
    const undone = undo(ed.state, ed.view.dispatch)
    const restored = ed.state.doc.eq(doc)
    const redone = undone && redo(ed.state, ed.view.dispatch) && ed.state.doc.eq(after)
    return {
      ms,
      result: {
        rejected,
        changed: !after.eq(doc),
        from,
        to,
        highlighted: after.firstChild.attrs.aiChanged,
        restored,
        undone,
        redone,
        paragraphs: after
          .toJSON()
          .content.map((n) => n.content.map((c) => [c.text, (c.marks ?? []).map((m) => m.type)])),
      },
    }
  } finally {
    ed.destroy()
  }
}

async function compare() {
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const evidence = {
    head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    upstream: '0688a85052a5e9143e2f25c38c61b73fb4a9a026',
    browser: browser.version(),
    inputSha: sha(JSON.stringify(input)),
    bundles: {},
    rows: [],
    source: Object.fromEntries(
      [
        __filename,
        join(__dirname, 'flow.fixture.mjs'),
        join(__dirname, 'reopen.fixture.mjs'),
        'src/renderer/src/components/word/ai/writing.ts',
        'src/renderer/src/components/word/ai/writing-range.ts',
      ].map((path) => [path, sha(readFileSync(path))]),
    ),
  }
  try {
    const pages = {}
    for (const local of [false, true]) {
      const code = await bundle(
        local,
        (r) =>
          "export {undo,redo} from '@tiptap/pm/history';" +
          (local ? "export {planRange, parts} from './" + r + "/ai/writing-range';" : ''),
      )
      const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
      await page.route('**/*', (r) => r.abort())
      await page.route(
        'https://fixture.invalid/',
        (r) =>
          r.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><body></body>',
            headers: {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
            },
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      const side = local ? 'local' : 'upstream'
      evidence.bundles[side] = sha(code)
      pages[side] = page
    }
    for (let i = 0; i < 7; i++) {
      const row = {}
      for (const side of i % 2 ? ['local', 'upstream'] : ['upstream', 'local']) {
        for (const kind of side === 'local' ? ['replace', 'cross', 'plan'] : ['replace', 'cross']) {
          row[side + '-' + kind] = await pages[side].evaluate(evaluate, {
            input,
            args,
            second,
            cross,
            kind,
          })
        }
      }
      evidence.rows.push(row)
      const upstream = row['upstream-replace'].result
      assert.deepEqual(row['local-replace'].result, upstream)
      assert.deepEqual(row['local-plan'].result, upstream)
      assert.deepEqual(row['local-cross'].result, row['upstream-cross'].result)
      const rejected = row['upstream-cross'].result
      assert(rejected.rejected && !rejected.changed && !rejected.undone)
      assert(
        !upstream.rejected &&
          upstream.changed &&
          upstream.highlighted &&
          upstream.restored &&
          upstream.redone,
      )
      assert.deepEqual([upstream.from, upstream.to], [second.from, second.from + args.html.length])
      const inherited = input.content[0].content[1].marks.map((mark) => mark.type)
      assert(inherited.includes('bold'))
      assert.deepEqual(upstream.paragraphs, [
        [
          [expected[0].slice(0, second.from - 1), []],
          [args.html, inherited],
        ],
        [[expected[1], []]],
      ])
    }
    const timing = {}
    for (const key of Object.keys(evidence.rows[0])) {
      const ms = evidence.rows
        .slice(1)
        .map((row) => row[key].ms)
        .sort((a, b) => a - b)
      timing[key] = {
        first: evidence.rows[0][key].ms,
        min: ms[0],
        median: (ms[2] + ms[3]) / 2,
        max: ms[5],
      }
    }
    console.log({ times, reopenMs: cold.ms, browserEditorMs: timing })
    writeFileSync(join(run, 'paired.json'), JSON.stringify({ ...evidence, timing }, null, 2))
  } finally {
    await browser.close()
  }
}
compare().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
