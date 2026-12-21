// DW-001 R8-10..14. Run from the repository root with the pinned DW-001 cache.
// Both sides use the real tool executor, review actions and editor. A synchronous
// state adapter substitutes for the App's React host. No model, IPC or real files.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const out = '.tmp/comments'
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex')
const entry = (r) =>
  "export {addCommentAt,replyToComment,resolveComment,deleteComment} from './" +
  r +
  "/review-actions';" +
  "export {pmDocToSavePlan,blocksToPmDoc} from './" +
  r +
  "/editor/convert';" +
  "export {parseDocx,saveDocx,buildBlankDocx} from '@genoffice/docx-engine';"

const text = (value) => ({ type: 'text', text: value })
const para = (content, attrs = {}) => ({ type: 'docParagraph', content, attrs })
const fixture = {
  doc: {
    type: 'doc',
    content: [
      para([text('Target')]),
      para([text('Target '), { ...text('Tar'), marks: [{ type: 'bold' }] }, text('get')]),
      para([text('First')], { commentStarts: ['1'] }),
      para([text('Last')], { commentEnds: ['1'] }),
      para([], { commentStarts: ['2'], commentEnds: ['2'] }),
    ],
  },
  comments: [
    { id: '1', author: 'Alpha', text: 'Across' },
    { id: '2', author: 'Beta', text: 'Empty' },
  ],
  calls: [
    ['read_comments', {}],
    ['add_comment', { blockIndex: 1, text: 'Target', comment: 'ambiguous' }, true],
    [
      'add_comment',
      {
        blockIndex: 1,
        text: 'Target',
        occurrence: 2,
        author: ' Carol ',
        initials: ' C ',
        comment: ' Thread ',
      },
    ],
    ['reply_comment', { parentId: '3', text: 'One' }],
    ['reply_comment', { parentId: '4', text: 'Two' }],
    ['resolve_comment', { id: '4' }],
    ['read_comments', {}],
    ['reply_comment', { parentId: '3', text: 'Late' }],
    ['resolve_comment', { id: '6' }],
    ['delete_comment', { id: '3' }, true],
    ['delete_comment', { id: '888' }, true],
    ['reply_comment', { parentId: '1', text: 'Multi' }],
    ['reply_comment', { parentId: '2', text: 'Blank' }],
    ['read_comments', {}],
    ['delete_comment', { id: '4' }],
    ['delete_comment', { id: '3', withReplies: true }],
    ['read_comments', {}],
    ['delete_comment', { id: '1', withReplies: true }],
    ['read_comments', {}],
    ['reply_comment', { parentId: '1', text: 'Gone' }, true],
    ['resolve_comment', { id: '1' }, true],
    ['add_comment', { blockIndex: 4, comment: 'Empty paragraph' }, true],
  ],
}

async function exercise({ fixture, blank }) {
  const api = window.app
  const editor = new api.Editor({ extensions: api.editorExtensions, content: fixture.doc })
  const ctx = {
    editor,
    comments: fixture.comments,
    dirtyRef: { current: false },
    setStatus() {},
    setCommentsDirty(value) {
      ctx.commentsDirty = value
    },
    setComments(update) {
      ctx.comments = typeof update === 'function' ? update(ctx.comments) : update
    },
  }
  const access = {
    list: () => ctx.comments,
    add: (range, body, meta) =>
      api.addCommentAt(ctx, range, body, meta.author ?? 'Test', meta.initials),
    reply: (id, body) => api.replyToComment(ctx, id, body, 'Test'),
    resolve: (id) => {
      if (!ctx.comments.some((c) => c.id === id)) return false
      api.resolveComment(ctx, id, true)
      return true
    },
    remove: (id) => {
      if (!ctx.comments.some((c) => c.id === id)) return false
      api.deleteComment(ctx, id)
      return true
    },
  }
  const snapshot = (doc, comments) => {
    const anchors = []
    doc.descendants((node, pos) => {
      for (const key of ['commentStarts', 'commentEnds']) {
        if (node.attrs[key]?.length) anchors.push([pos, key, node.attrs[key]])
      }
      for (const mark of node.marks) {
        if (mark.type.name === 'comment') anchors.push([pos, node.text, mark.attrs.ids])
      }
    })
    return {
      anchors,
      text: doc.textContent,
      comments: comments.map(({ id, parentId, text, author, initials, done }) => [
        id,
        parentId ?? '',
        text,
        author,
        initials ?? '',
        !!done,
      ]),
    }
  }
  const rows = []
  const ms = []
  let reopened, saved
  try {
    for (const [name, input] of fixture.calls) {
      const before = performance.now()
      const result = await api.executeTool(
        editor,
        { name, input },
        {},
        undefined,
        undefined,
        null,
        access,
      )
      ms.push(performance.now() - before)
      rows.push({ result, state: snapshot(editor.state.doc, ctx.comments) })
      if (blank && rows.length === 14) {
        const original = await api.parseDocx(new Uint8Array(blank))
        const plan = api.pmDocToSavePlan(editor.getJSON(), original.blocks)
        const bytes = await api.saveDocx(original, plan.saveBlocks, { comments: ctx.comments })
        saved = Array.from(bytes)
        const parsed = await api.parseDocx(bytes)
        const fresh = new api.Editor({
          extensions: api.editorExtensions,
          content: api.blocksToPmDoc(parsed.blocks),
        })
        try {
          reopened = snapshot(fresh.state.doc, parsed.comments)
        } finally {
          fresh.destroy()
        }
      }
    }
    return { rows, ms, reopened, saved }
  } finally {
    editor.destroy()
  }
}

function check({ rows, reopened }) {
  for (const [i, [name, , reject]] of fixture.calls.entries()) {
    assert.equal(!!rows[i].result.isError, !!reject, name + '#' + i + ' ' + rows[i].result.output)
    if (i && (reject || name === 'read_comments'))
      assert.deepEqual(rows[i].state, rows[i - 1].state)
    assert.equal(rows[i].state.text, 'TargetTarget TargetFirstLast')
  }
  assert.deepEqual(rows[2].state.comments[2], ['3', '', 'Thread', 'Carol', 'C', false])
  assert.deepEqual(rows[2].state.anchors.slice(0, 2), [
    [16, 'Tar', '3'],
    [19, 'get', '3'],
  ])
  assert.equal(rows[4].state.comments[4][1], '3')
  assert.match(rows[6].result.output, /block 1, anchored text "Target".*resolved/)
  assert.deepEqual(
    rows[8].state.comments.map((c) => c[5]),
    [false, false, true, true, true, true],
  )
  assert.deepEqual(
    rows[13].state.anchors.slice(-4).map((a) => a.slice(1)),
    [
      ['commentStarts', ['1', '7']],
      ['commentEnds', ['1', '7']],
      ['commentStarts', ['2', '8']],
      ['commentEnds', ['2', '8']],
    ],
  )
  assert.deepEqual(
    rows[14].state.comments.map((c) => c[0]),
    ['1', '2', '3', '5', '6', '7', '8'],
  )
  assert.deepEqual(
    rows[16].state.comments.map((c) => c[0]),
    ['1', '2', '7', '8'],
  )
  assert.deepEqual(
    rows[18].state.comments.map((c) => c[0]),
    ['2', '8'],
  )
  assert.deepEqual(reopened.anchors, rows[13].state.anchors)
  assert.equal(reopened.text, rows[13].state.text)
  assert.deepEqual(reopened.comments, rows[13].state.comments)
}

async function main() {
  fs.mkdirSync(out, { recursive: true })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = { browser: browser.version(), fixture: hash(JSON.stringify(fixture)), sides: [] }
  const pages = []
  const errors = []
  try {
    for (const local of [false, true]) {
      const code = await bundle(local, entry)
      const page = await browser.newPage({ locale: 'zh-CN', offline: true })
      page.on('pageerror', (error) => errors.push(error.message))
      await page.route('**/*', (route) => {
        errors.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            body: '<!doctype html><html lang="zh-CN"><body></body></html>',
            contentType: 'text/html',
            headers: {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
            },
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      report.sides.push({ local, bundle: hash(code), warm: [] })
      pages.push(page)
    }
    const blank = await pages[0].evaluate(async () => Array.from(await window.app.buildBlankDocx()))
    report.blank = hash(Buffer.from(blank))
    for (let i = 0; i <= 10; i++) {
      for (const id of i % 2 ? [1, 0] : [0, 1]) {
        const result = await pages[id].evaluate(exercise, {
          fixture,
          blank: i === 0 ? blank : null,
        })
        const side = report.sides[id]
        if (!i) {
          const { saved, ...first } = result
          const bytes = Buffer.from(saved)
          const zip = await JSZip.loadAsync(bytes)
          const xml = await zip.file('word/document.xml').async('string')
          fs.writeFileSync(out + (id ? '/local.docx' : '/up.docx'), bytes)
          const markers = {}
          for (const tag of ['commentRangeStart', 'commentRangeEnd', 'commentReference']) {
            markers[tag] = Array.from(
              xml.matchAll(new RegExp('<w:' + tag + '\\b[^>]*?w:id="(\\d+)"', 'g')),
              (m) => m[1],
            ).sort()
          }
          Object.assign(side, first, { markers, bytes: hash(bytes) })
        } else {
          assert.deepEqual(result.rows, side.rows)
          side.warm.push(result.ms)
        }
      }
    }
    assert.deepEqual(errors, [])
    const [up, ours] = report.sides
    const median = (xs) => {
      xs.sort((a, b) => a - b)
      return Number(((xs[4] + xs[5]) / 2).toFixed(4))
    }
    report.cases = fixture.calls.map(([name, , reject], index) => ({
      id: index + 1,
      name,
      expected: reject ? 'reject' : 'success',
      same: require('node:util').isDeepStrictEqual(up.rows[index], ours.rows[index]),
      upMs: median(up.warm.map((row) => row[index])),
      localMs: median(ours.warm.map((row) => row[index])),
    }))
    fs.writeFileSync(out + '/report.json', JSON.stringify(report, null, 2))
    console.table(report.cases)
    for (const side of report.sides) check(side)
    for (const side of report.sides) {
      for (const ids of Object.values(side.markers))
        assert.deepEqual(ids, ['1', '2', '3', '4', '5', '6', '7', '8'])
    }
    assert.deepEqual(ours.rows, up.rows)
    assert.deepEqual(ours.reopened, up.reopened)
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
