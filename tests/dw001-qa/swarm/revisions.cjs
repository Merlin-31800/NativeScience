// Run at the worktree root: node tests/dw001-qa/swarm/revisions.cjs
// Real editors, revision collectors and note resolvers. In-memory host adapters only.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const out = '.tmp/revisions'
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex')

function run(local) {
  const api = window.app
  const ids = {}
  const date = '2026-01-01T08:00:00Z'
  const run = (text, author, kind = 'ins') => ({ text, [kind]: { author, id: '1', date } })
  const note = (text, author, kind) => ({
    id: '1',
    text,
    reviewSource: text,
    richParas: [[run(text, author, kind)]],
  })
  const calls = []
  function exercise(name, input, opts = {}) {
    const ed = new api.Editor({
      extensions: api.editorExtensions,
      content: {
        type: 'doc',
        content: [
          {
            type: 'docParagraph',
            content: [
              { type: 'text', text: 'Visible ' },
              { type: 'text', text: 'new', marks: [{ type: 'ins', attrs: { author: 'A', date } }] },
              { type: 'text', text: 'old', marks: [{ type: 'del', attrs: { author: 'B', date } }] },
            ],
          },
          { type: 'docParagraph', content: [{ type: 'text', text: 'Neighbour' }] },
        ],
      },
    })
    try {
      const hdr = [{ runs: [run('Header', 'A')], reviewSource: 'header' }]
      let foot = [note('Foot', opts.mixed ? 'B' : 'F', 'ins')]
      let end = [note('End', 'E', 'del')]
      const host = {
        list() {
          const doc = ed.state.doc
          if (local)
            return api.collectStoryRevisions(doc, {
              blocks: [],
              headerParas: hdr,
              footnotes: foot,
              endnotes: end,
            })
          return [
            ...api.collectHfRevisions({
              sections: [],
              links: {},
              edits: {},
              docStrips: { header: { paras: hdr }, variants: {} },
            }),
            ...api.collectNoteRevisions(doc, 'footnote', foot),
            ...api.collectNoteRevisions(doc, 'endnote', end),
          ]
        },
        apply(targets, mode, all) {
          if (opts.refuse) return 0
          for (const t of targets) {
            if (t.story.kind === 'footnote') foot = api.resolveNotes(foot, [t.story], mode, all)
            else if (t.story.kind === 'endnote') end = api.resolveNotes(end, [t.story], mode, all)
            else throw Error('not a note')
          }
          return targets.length
        },
      }
      if (local && opts.mixed) {
        const ref = {
          docId: 'D',
          workspaceId: 'W',
          sessionId: 'S',
          generation: 1,
          revision: 2,
          sideRevision: 3,
          diskHash: null,
        }
        host.applyBatch = (targets, mode) =>
          api.commitBatch(
            {
              editor: ed,
              doc: { parsed: { blocks: [], headerParas: hdr } },
              sections: [],
              footnotes: foot,
              endnotes: end,
              currentRef: () => ref,
              commit(_ref, patch, tr) {
                if (opts.refuse) return false
                ed.view.dispatch(tr)
                foot = patch.footnotes ?? foot
                end = patch.endnotes ?? end
                return true
              },
            },
            targets,
            mode,
            ref,
            'test',
          )
      }
      const extras = { revisionsLocked: !!opts.locked, storyRevisions: host }
      if (local && name === 'read_revisions') {
        const ref = {
          workspaceId: 'w',
          docId: 'd',
          sessionId: 's',
          revision: 1,
          generation: 1,
          sideRevision: 0,
          diskHash: null,
        }
        const stories = host.list()
        const snap = api.snapshotRevisions(ed, ref, stories)
        const select = (selector, fresh = ref) =>
          api.selectRevisionTargets(ed, fresh, stories, snap, selector)
        const side = snap.entries.find((e) => e.area === 'footnote')
        if (!side.id.startsWith('footnote:') || select({ ids: [side.id] }).stories.length !== 1)
          throw Error('live id')
        for (const [selector, version] of [
          [{ ids: ['r1'] }, ref],
          [{ ids: [side.id], area: 'body' }, ref],
          [{ ids: [side.id] }, { ...ref, sideRevision: 1 }],
          [{ ids: [side.id] }, { ...ref, sessionId: 'other' }],
        ]) {
          let rejected = false
          try {
            select(selector, version)
          } catch {
            rejected = true
          }
          if (!rejected) throw Error('unsafe live selector')
        }
      }
      const before = ed.state.doc
      const start = performance.now()
      const res = api.executeTool(
        ed,
        { name, input },
        ids,
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        extras,
      )
      const ms = performance.now() - start
      const unchanged = before === ed.state.doc
      const result = {
        name,
        input,
        opts,
        res,
        unchanged,
        text: ed.state.doc.textContent,
        foot: foot[0].text,
        end: end[0].text,
        remaining: api.collectRevisions(ed.state.doc).map((r) => r.kind),
        parts: host.list().map((r) => r.story.kind),
      }
      calls.push({ ms, result })
      return result
    } finally {
      ed.destroy()
    }
  }
  exercise('read_revisions', {})
  exercise('accept_changes', { author: 'F' })
  exercise('reject_changes', { author: 'E' })
  exercise('accept_changes', { author: 'B' })
  exercise('reject_changes', { blockIndex: 0, type: 'insertion' })
  exercise('accept_changes', { all: true }, { locked: true })
  exercise('reject_changes', { author: 'B' }, { locked: true })
  exercise('accept_changes', { author: 'Nobody' })
  if (local) {
    exercise('reject_changes', { area: 'footer', author: 'A' })
    exercise('accept_changes', { area: 'endnote', author: 'F' })
    exercise('accept_changes', { area: 'footnote', author: 'F' }, { refuse: true })
    exercise('reject_changes', { author: 'A' })
    exercise('accept_changes', { area: 'invalid', author: 'A' })
    exercise('accept_changes', { all: true, author: 'A' })
    exercise('reject_changes', { area: 'body', author: 'A' })
  }
  exercise('reject_changes', { author: 'B' }, { mixed: true })
  if (local) exercise('reject_changes', { author: 'B' }, { mixed: true, refuse: true })
  return calls
}

async function main() {
  fs.mkdirSync(out, { recursive: true })
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const pairs = []
  const evidence = { hashes: [], browser: browser.version(), runs: [] }
  try {
    for (const local of [false, true]) {
      const code = await bundle(local, (root) => {
        const story = root + '/editor/story-revisions'
        const revisions = root + '/editor/revisions'
        return (
          'export {collectRevisions' +
          (local ? ',collectStoryRevisions' : '') +
          "} from './" +
          revisions +
          "';" +
          (local
            ? "export {snapshotRevisions,selectRevisionTargets} from './" +
              root +
              "/ai/story-review';"
            : '') +
          'export {resolveNotes' +
          (local ? ',commitBatch' : ',collectHfRevisions,collectNoteRevisions') +
          "} from './" +
          story +
          "';"
        )
      })
      const page = await browser.newPage({ locale: 'zh-CN', offline: true })
      const requests = [],
        errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.route('**/*', (route) => {
        requests.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            contentType: 'text/html',
            headers: {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
            },
            body: '<!doctype html><html lang="zh-CN"><body></body></html>',
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      pairs.push({ page, local, requests, errors })
      evidence.hashes.push(hash(code))
    }
    for (let k = 0; k <= 8; k++) {
      const results = []
      for (const { page, local } of k % 2 ? [...pairs].reverse() : pairs) {
        results[Number(local)] = await page.evaluate(run, local)
      }
      evidence.runs.push(results)
    }
    for (const { errors, requests } of pairs) {
      assert.deepEqual(requests, [])
      assert.deepEqual(errors, [])
    }
  } finally {
    await browser.close()
  }
  fs.writeFileSync(out + '/results.json', JSON.stringify(evidence, null, 2))
  for (const [a, b] of evidence.runs) {
    assert.equal(a.length, 9)
    assert.equal(b.length, 17)
    for (let i = 0; i < 8; i++) {
      if (i !== 4) assert.deepEqual(b[i].result, a[i].result)
    }
    // Upstream assigns an unreferenced note to block zero. A body-only selection
    // is not authority to reject a revision in a different part of the package.
    assert.equal(a[4].result.foot, '')
    assert.equal(b[4].result.foot, 'Foot')
    assert.equal(a[4].result.text, b[4].result.text)
    assert.deepEqual(b[4].result.parts, ['header', 'footnote', 'endnote'])
    assert.deepEqual(a[8].result, b[15].result)
    assert.deepEqual(b[15].result.parts, ['header', 'endnote'])
    assert.equal(b[15].result.foot, '')
    assert.deepEqual(b[15].result.remaining, ['ins'])
    assert.equal(b[16].result.res.isError, true)
    assert.equal(b[16].result.unchanged, true)
    assert.deepEqual(b[16].result.parts, ['header', 'footnote', 'endnote'])
    const rows = b.map((x) => x.result)
    assert.match(rows[0].res.output, /5 pending/)
    for (const kind of ['header', 'footnote', 'endnote'])
      assert(rows[0].res.output.includes('in ' + kind))
    assert.equal(rows[0].unchanged, true)
    assert.deepEqual(rows[1].parts, ['header', 'endnote'])
    assert.equal(rows[1].foot, 'Foot')
    assert.equal(rows[1].unchanged, true)
    assert.deepEqual(rows[2].parts, ['header', 'footnote'])
    assert.equal(rows[2].end, 'End')
    assert.equal(rows[2].unchanged, true)
    assert.equal(rows[3].text, 'Visible newNeighbour')
    assert.equal(rows[4].text, 'Visible oldNeighbour')
    for (const row of rows.slice(5, 14)) {
      assert.equal(row.res.isError, true)
      assert.equal(row.res.mutated, false)
      assert.equal(row.unchanged, true)
      assert.deepEqual(row.parts, ['header', 'footnote', 'endnote'])
    }
    assert.equal(rows[14].text, 'Visible oldNeighbour')
    assert.deepEqual(rows[14].parts, ['header', 'footnote', 'endnote'])
  }
  for (let i = 0; i < 9; i++) {
    const medians = [0, 1].map((side) => {
      const samples = evidence.runs
        .slice(1)
        .map((r) => r[side][i === 8 && side === 1 ? 15 : i].ms)
        .sort((a, b) => a - b)
      return ((samples[3] + samples[4]) / 2).toFixed(4)
    })
    console.log(i + 1, evidence.runs[0][0][i].result.name, medians.join(' / '), 'ms')
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
