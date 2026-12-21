// Offline GenOffice 0688a850 vs local. Editor calls only, no model, IPC or disk.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const sha = (x) => createHash('sha256').update(x).digest('hex')

async function run(local) {
  const { Editor, editorExtensions, executeTool, undo, redo } = window.app
  const range = { startBlockIndex: 1, endBlockIndex: 1 }
  const picture = (id) => ({
    type: 'docInlineImage',
    attrs: {
      xml: '<w:drawing id="' + id + '"/>',
      dataUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      widthPx: id,
      heightPx: 1,
    },
  })
  const text = (value) => ({ type: 'text', text: value })
  const paragraph = (...content) => ({ type: 'docParagraph', content })
  const fixture = (pictures) => ({
    type: 'doc',
    content: [
      paragraph(text('Alpha')),
      pictures
        ? paragraph(text('X'), picture(1), text('Y'), picture(2), text('Z'))
        : paragraph(text('Alpha')),
      paragraph(text('Omega')),
    ],
  })
  const span = 'replace_selection',
    blocks = 'replace_blocks',
    insert = 'insert_content'
  const samples = [
    ['second', span, { html: '<strong>New</strong>' }],
    ['cross', span, { html: 'New' }, false, 1, 13],
    ['empty', span, { html: 'New' }, false, 8, 8],
    ['block-markup', span, { html: '<p>A</p><p>B</p>' }],
    ['echo', span, { html: '<tool_response>bad</tool_response>' }],
    ['invalid-json', insert, { html: '{"heading": 1}' }],
    ['invalid-range', blocks, { ...range, endBlockIndex: 9, html: '<p>bad</p>' }],
    [
      'table-style',
      blocks,
      { ...range, html: '<table><tr><th>A</th><th>B</th></tr></table>' },
      false,
      1,
      1,
    ],
    [
      'nested-insert',
      insert,
      { afterBlockIndex: 1, html: '<section>before<div><p>One</p><p>Two</p></div>after</section>' },
    ],
    ['nested-replace', blocks, { ...range, html: '<div><h2>A</h2><p>B</p></div>' }],
    ['tab-insert', insert, { afterBlockIndex: 1, html: '<p>A<span data-tab></span>B</p>' }],
    ['ignored-deleted', blocks, { ...range, html: '<p>X<img src="doc:1.0">Z</p>' }, true],
    ['picture-kept', blocks, { ...range, html: '<p>X<img src="doc:1.1">Z</p>' }, true],
    [
      'both-kept',
      blocks,
      { ...range, html: '<p>B<img src="doc:1.1"><img src="doc:1.0"></p>' },
      true,
    ],
    ['picture-removed', blocks, { ...range, html: '<p>B</p>' }, true],
    ['picture-inline', span, { html: '<b>B</b><img src="doc:1.1">' }, true],
    [
      'picture-insert',
      insert,
      { afterBlockIndex: 1, html: '<p><em>C<img src="doc:1.0"></em></p>' },
      true,
    ],
    [
      'list-insert',
      insert,
      { afterBlockIndex: 1, html: '<ul><li>C<img src="doc:1.0"></li></ul>' },
      true,
    ],
    ['unknown', blocks, { ...range, html: '<p>X<img src="doc:1.9"></p>' }, true],
  ]
  // The original has no Native Science authorization boundary. Verify it locally only.
  if (local)
    samples.push(
      [
        'other-block',
        blocks,
        { startBlockIndex: 0, endBlockIndex: 0, html: '<p>bad<img src="doc:1.0"></p>' },
        true,
      ],
      ['outside-selection', span, { html: '<img src="doc:1.1">' }, true, 8, 9],
      ['outside-insert', insert, { afterBlockIndex: 0, html: '<p><img src="doc:1.1"></p>' }, true],
      ['frozen-subrange', blocks, { ...range, html: '<p>B<img src="doc:1.1"></p>' }, true, 8, 9],
      ['preview', span, { html: '<b>New</b>' }],
    )
  const rows = []
  for (const [id, name, input, images = false, anchor = 13, head = 8] of samples) {
    const contentDoc = fixture(images)
    if (id === 'ignored-deleted')
      contentDoc.content[1].content[1].marks = [{ type: 'del', attrs: { author: 'tester' } }]
    if (id === 'table-style') {
      const table = window.app.parseHtmlFragment('<table><tr><td>old</td></tr></table>', {})[0]
      const cell = table.content[0].content[0]
      Object.assign(cell.attrs, { fill: null, vAlign: null })
      contentDoc.content[1] = table
    }
    const ed = new Editor({ extensions: editorExtensions, content: contentDoc })
    try {
      ed.commands.setTextSelection({ from: anchor, to: head })
      const capture = () =>
        ed.getJSON().content.map((n) => ({
          type: n.type,
          cells:
            n.type === 'docTable'
              ? n.content.map((row) =>
                  row.content.map((cell) => [
                    cell.attrs.fill,
                    cell.attrs.vAlign,
                    cell.content[0].content[0].text,
                  ]),
                )
              : undefined,
          runs: n.content?.map((x) => [
            x.type,
            x.text ?? x.attrs?.xml,
            x.marks?.map((m) => m.type) ?? [],
          ]),
        }))
      const before = ed.state.doc
      const start = performance.now()
      let result
      if (id === 'preview') {
        const plan = window.app.planRange(ed, window.app.parts(before, 8, 13), input.html)
        result = { preview: JSON.parse(plan.diff), warnings: plan.warnings }
      } else {
        const frozen =
          id === 'frozen-subrange'
            ? { doc: before, scope: { startIndex: 1, endIndex: 1, isRange: true, from: 8, to: 9 } }
            : undefined
        result = await executeTool(
          ed,
          { name, input },
          { ordered: null, bullet: null },
          undefined,
          undefined,
          frozen,
        )
      }
      const ms = performance.now() - start
      const { from, to } = ed.state.selection
      const content = capture()
      const after = ed.state.doc
      const undid = undo(ed.state, ed.view.dispatch)
      const restored = ed.state.doc.eq(before)
      const redid = undid && redo(ed.state, ed.view.dispatch) && ed.state.doc.eq(after)
      rows.push({
        id,
        name,
        input,
        images,
        anchor,
        head,
        ms,
        result,
        content,
        from,
        to,
        changed: !after.eq(before),
        undid,
        restored,
        redid,
      })
    } finally {
      ed.destroy()
    }
  }
  return rows
}

async function main() {
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const sides = [],
    evidence = { browser: browser.version(), script: sha(fs.readFileSync(__filename)), sides: [] }
  try {
    for (const local of [false, true]) {
      const code = await bundle(
        local,
        (r) =>
          "export {undo,redo} from '@tiptap/pm/history'; export {parseHtmlFragment} from './" +
          r +
          "/ai/protocol';" +
          (local ? "export {planRange,parts} from './" + r + "/ai/writing-range';" : ''),
      )
      const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
      const errors = [],
        requests = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.route('**/*', (r) => {
        requests.push(r.request().url())
        return r.abort()
      })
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
      const data = { local, bundle: sha(code), requests, errors, repeats: [] }
      sides.push({ local, page, data })
      evidence.sides.push(data)
    }
    for (let i = 0; i < 7; i++) {
      for (const { local, page, data } of i % 2 ? [...sides].reverse() : sides) {
        const result = await page.evaluate(run, local)
        const rows = result.map(({ ms, ...rest }) => rest)
        if (i === 0) data.rows = rows
        else assert.deepEqual(rows, data.rows)
        data.repeats.push(result.map((r) => r.ms))
      }
    }
  } finally {
    await browser.close()
    fs.mkdirSync('.tmp/selection', { recursive: true })
    fs.writeFileSync(
      '.tmp/selection/' + (process.env.BEFORE ? 'before' : 'after') + '.json',
      JSON.stringify(evidence, null, 2),
    )
  }
  const [up, ours] = evidence.sides
  const median = (side, i) => {
    const samples = side.repeats
      .slice(1)
      .map((sample) => sample[i])
      .sort((a, b) => a - b)
    return ((samples[2] + samples[3]) / 2).toFixed(4)
  }
  const bad = []
  for (const side of [up, ours]) {
    assert.deepEqual(side.requests, [])
    assert.deepEqual(side.errors, [])
  }
  ours.rows.forEach((row, i) => {
    const reject = [
      'empty',
      'cross',
      'block-markup',
      'echo',
      'invalid-json',
      'invalid-range',
      'other-block',
      'outside-selection',
      'outside-insert',
      'frozen-subrange',
    ].includes(row.id)
    const pass = row.id !== 'preview' && !reject
    assert.equal(!!row.result.isError, reject, row.id)
    assert.equal(row.changed, pass, row.id)
    assert.equal(row.undid, pass, row.id)
    assert.equal(row.redid, pass, row.id)
    assert(row.restored, row.id)
    if (i < up.rows.length) {
      const fields = Object.keys(row).filter(
        (k) => !require('node:util').isDeepStrictEqual(row[k], up.rows[i][k]),
      )
      console.log(row.id, fields.join(',') || 'equal', median(up, i), median(ours, i))
      if (fields.length) bad.push([row.id, fields])
    }
  })
  const get = (id) => ours.rows.find((r) => r.id === id)
  assert.deepEqual(
    get('second').content.map((n) => n.runs[0][1]),
    ['Alpha', 'New', 'Omega'],
  )
  assert.equal(get('preview').result.preview[0].after, 'New')
  assert.deepEqual(get('preview').result.warnings, [])
  assert.deepEqual(get('table-style').content[1].cells, [
    [
      [null, null, 'A'],
      [null, null, 'B'],
    ],
  ])
  assert.deepEqual(bad, [])
  assert.equal(get('ignored-deleted').content[1].runs[1][1], '<w:drawing id="2"/>')
  assert.equal(get('picture-kept').content[1].runs[1][1], '<w:drawing id="2"/>')
  assert.match(get('picture-kept').result.output, /1 picture\(s\)/)
  assert.doesNotMatch(get('both-kept').result.output, /deleted/)
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
