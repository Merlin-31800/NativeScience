// Offline Chrome editor pair. Host uses synchronous state setters, no IPC/model.
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const fixture = require('./fixture.cjs')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

function modules(root) {
  const local = root.startsWith('src/')
  return (
    'export {parseDocx,saveDocx,readSections} from "@genoffice/docx-engine";' +
    'export {blocksToPmDoc,pmDocOptions,pmDocToSavePlan} from "./' +
    root +
    '/editor/convert";' +
    'export {listRevisionEntries} from "./' +
    root +
    '/ai/revision-ops";' +
    'export {resolveNotes,' +
    (local ? 'commitBatch,readStories' : 'collectNoteRevisions') +
    '} from "./' +
    root +
    '/editor/story-revisions";'
  )
}

async function exercise({ data, mode, local }) {
  const api = window.app
  const ref = {
    workspaceId: 'w',
    docId: 'd',
    sessionId: 's',
    revision: 1,
    generation: 1,
    sideRevision: 0,
    diskHash: null,
  }
  async function open(bytes) {
    const parsed = await api.parseDocx(bytes)
    const sections = api.readSections(parsed)
    const editor = new api.Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: api.editorExtensions,
      content: api.blocksToPmDoc(parsed.blocks, sections, api.pmDocOptions(parsed)),
    })
    const host = {
      editor,
      doc: { parsed },
      sections,
      footnotes: parsed.footnotes,
      endnotes: parsed.endnotes,
      currentRef: () => ref,
      commit(_, patch, tr) {
        editor.view.dispatch(tr)
        Object.assign(host, patch)
        return true
      },
    }
    const list = () =>
      local
        ? api.readStories(host)
        : [
            ...api.collectNoteRevisions(editor.state.doc, 'footnote', host.footnotes),
            ...api.collectNoteRevisions(editor.state.doc, 'endnote', host.endnotes),
          ]
    const entries = () =>
      api.listRevisionEntries(editor.state.doc, list()).map((e) => [e.author, e.text])
    const close = () => {
      const node = editor.view.dom.parentNode
      editor.destroy()
      node?.remove()
    }
    return { parsed, host, list, entries, editor, close }
  }
  const x = await open(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)))
  try {
    const storyRevisions = {
      list: x.list,
      apply(targets, action, all) {
        if (targets.some((t) => t.story.kind !== 'footnote')) throw Error('unrelated story')
        x.host.footnotes = api.resolveNotes(
          x.host.footnotes,
          targets.map((t) => t.story),
          action,
          all,
        )
        return targets.length
      },
      applyBatch: (targets, action) => api.commitBatch(x.host, targets, action, ref, 'turn'),
    }
    const before = x.entries()
    const start = performance.now()
    const res = api.executeTool(
      x.editor,
      { name: mode + '_changes', input: { author: 'A' } },
      {},
      undefined,
      undefined,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      { storyRevisions },
    )
    const toolMs = performance.now() - start
    if (!res.mutated || res.isError) throw Error(res.output)
    const remaining = x.entries()
    const saveStart = performance.now()
    const plan = api.pmDocToSavePlan(x.editor.getJSON(), x.parsed.blocks)
    const bytes = await api.saveDocx(x.parsed, plan.saveBlocks, {
      footnotes: x.host.footnotes,
      endnotes: x.host.endnotes,
    })
    const saveMs = performance.now() - saveStart
    const y = await open(bytes)
    try {
      return {
        result: {
          before,
          remaining,
          output: res.output,
          after: y.entries(),
          text: y.editor.state.doc.textContent,
          foot: y.host.footnotes.find((n) => n.id === '1').text,
          end: y.host.endnotes.find((n) => n.id === '1').text,
        },
        toolMs,
        saveMs,
        bytes: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')),
      }
    } finally {
      y.close()
    }
  } finally {
    x.close()
  }
}

async function main() {
  fs.mkdirSync('.tmp/revisionui', { recursive: true })
  const out = fs.mkdtempSync('.tmp/revisionui/pair-')
  const doc = await fixture()
  fs.writeFileSync(out + '/input.docx', doc)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = {
    browser: browser.version(),
    input: hash(doc),
    bundles: [],
    samples: [],
    medians: {},
  }
  const pages = []
  try {
    for (const local of [false, true]) {
      const code = await bundle(local, modules)
      report.bundles.push(hash(code))
      const page = await browser.newPage({ offline: true })
      await page.route('https://fixture.invalid/', (r) =>
        r.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      pages.push(page)
    }
    for (const mode of ['accept', 'reject']) {
      for (let i = 0; i <= 5; i++) {
        const results = []
        for (const j of i % 2 ? [1, 0] : [0, 1]) {
          const { result, bytes, ...timing } = await pages[j].evaluate(exercise, {
            local: Boolean(j),
            data: doc.toString('base64'),
            mode,
          })
          if (!i)
            fs.writeFileSync(out + '/' + mode + '-' + j + '.docx', Buffer.from(bytes, 'base64'))
          results[j] = result
          report.samples.push({ mode, round: i, local: Boolean(j), result, ...timing })
          assert.deepEqual(result.before, [
            ['A', 'bodyA'],
            ['A', 'footA'],
            ['B', 'footB'],
            ['B', 'endB'],
          ])
          assert.deepEqual(result.remaining, [
            ['B', 'footB'],
            ['B', 'endB'],
          ])
          assert.deepEqual(result.after, result.remaining)
          assert.equal(result.foot.includes('footA'), mode === 'accept')
          assert.equal(result.text.includes('bodyA'), mode === 'accept')
          assert.equal(result.end, 'endB')
        }
        assert.deepEqual(results[0], results[1])
      }
      for (const key of ['toolMs', 'saveMs'])
        report.medians[mode + key] = [false, true].map(
          (local) =>
            report.samples
              .filter((x) => x.local === local && x.mode === mode && x.round)
              .map((x) => x[key])
              .sort((a, b) => a - b)[2],
        )
    }
    console.log(out, report.medians)
  } finally {
    await browser.close()
    fs.writeFileSync(out + '/report.json', JSON.stringify(report, null, 2))
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
