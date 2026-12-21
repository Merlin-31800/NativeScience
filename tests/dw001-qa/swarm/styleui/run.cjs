// node tests/dw001-qa/swarm/styleui/run.cjs
// Chrome editor, production tool executor, computed CSS, history and OOXML.
// The pending catalog and effect scheduler are in-process fixtures, not chat or an Electron window.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')
const out = '.tmp/styleui'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function fixture() {
  const zip = new JSZip()
  const put = (key, body) => zip.file(key, body, { date: new Date('2001-01-01T00:00:00Z') })
  const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml'
  const rel = (type, part) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
    type +
    '" Target="' +
    part +
    '"/></Relationships>'
  put(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="' +
      mime +
      '.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="' +
      mime +
      '.styles+xml"/></Types>',
  )
  put('_rels/.rels', rel('officeDocument', 'word/document.xml'))
  put('word/_rels/document.xml.rels', rel('styles', 'styles.xml'))
  const para = (id, text) =>
    '<w:p><w:pPr><w:pStyle w:val="' + id + '"/></w:pPr><w:r><w:t>' + text + '</w:t></w:r></w:p>'
  put(
    'word/document.xml',
    '<w:document xmlns:w="' +
      ns +
      '"><w:body>' +
      para('Report', 'Base') +
      para('Inherited', 'Child') +
      para('Other', 'Apply') +
      para('Other', 'Keep') +
      '<w:sectPr/></w:body></w:document>',
  )
  const style = (id, body) =>
    '<w:style w:type="paragraph" w:styleId="' +
    id +
    '">' +
    '<w:name w:val="' +
    id +
    '"/>' +
    body +
    '</w:style>'
  put(
    'word/styles.xml',
    '<w:styles xmlns:w="' +
      ns +
      '">' +
      style('Report', '<w:rPr><w:color w:val="112233"/><w:sz w:val="24"/></w:rPr>') +
      style('Inherited', '<w:basedOn w:val="Report"/>') +
      style('Other', '<w:rPr><w:color w:val="AB0033"/><w:sz w:val="18"/></w:rPr>') +
      '</w:styles>',
  )
  return zip.generateAsync({ type: 'nodebuffer' })
}

function entry(local, r) {
  const common =
    "export { parseDocx, saveDocx } from '@genoffice/docx-engine';" +
    "export { blocksToPmDoc, pmDocToSavePlan, pmDocOptions } from './" +
    r +
    "/editor/convert';" +
    "export { docStyleCss } from './" +
    r +
    "/doc-style-css';" +
    "export { undo, redo, undoDepth } from '@tiptap/pm/history';"
  if (!local) return common + "export {previewFontSettings} from '@genoffice/docx-engine';"
  // Run the actual effect callback with deterministic cleanup and delayed completion.
  const app = fs.readFileSync(r + '/App.tsx', 'utf8').replace(/\r\n/g, '\n')
  const owner = app.indexOf('  const previewOwner =')
  assert.ok(owner > 0)
  const start = app.indexOf('  useEffect(() => {', owner)
  const end = app.indexOf('  }, [doc?.parsed, editor, styleUpserts])', start)
  assert.ok(start > 0 && end > start)
  return (
    common +
    "export { previewStyleDefinitions } from '@genoffice/docx-engine/style-preview';" +
    "import { docStyleCss } from './" +
    r +
    "/doc-style-css';" +
    'export function schedule({fileCtxRef, editor, previewOwner, setDocCss, previewStyleDefinitions}) {' +
    'const {doc,styleUpserts}=fileCtxRef.current;const useEffect=fn=>fn();return ' +
    app.slice(start, end) +
    '  })}'
  )
}

async function exercise({ local, bytes }) {
  const a = window.app
  const check = (ok, msg) => {
    if (!ok) throw new Error(msg)
  }
  const timings = {}
  const time = async (name, fn) => {
    const start = performance.now()
    const result = await fn()
    ;(timings[name] ??= []).push(performance.now() - start)
    return result
  }
  const css = document.head.appendChild(document.createElement('style'))
  const setDocCss = (value) => {
    css.textContent = value
  }
  const mount = document.body.appendChild(document.createElement('div'))
  mount.className = 'doc-page'
  async function open(data) {
    const parsed = await a.parseDocx(new Uint8Array(data))
    setDocCss(a.docStyleCss(parsed))
    const content = a.blocksToPmDoc(parsed.blocks, parsed.sections, a.pmDocOptions(parsed))
    const editor = new a.Editor({ element: mount, extensions: a.editorExtensions, content })
    editor.storage.listNumbering.styles = parsed.styles
    return { parsed, editor }
  }
  let { parsed, editor } = await open(bytes)
  const original = editor.state.doc
  let pending = {}
  const styles = {
    list: () =>
      [...parsed.styles.values()].map(({ styleId, type, name, basedOn }) => ({
        styleId,
        type,
        name,
        basedOn,
        pending: Boolean(pending[styleId]),
      })),
    upsert(up) {
      pending = { [up.styleId]: up }
      return null
    },
  }
  const call = (name, input = {}) =>
    time(name, () =>
      a.executeTool(
        editor,
        { name, input },
        {},
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        { styles },
      ),
    )
  const inspect = () =>
    Array.from(editor.view.dom.children, (p) => {
      const s = getComputedStyle(p)
      const range = document.createRange()
      range.selectNodeContents(p)
      const { x, width, height } = range.getBoundingClientRect()
      return [p.textContent, p.dataset.style, s.color, s.fontSize, s.textAlign, x, width, height]
    })
  const before = inspect()
  check(
    before.length === 4 && before[0][2] === 'rgb(17, 34, 51)' && before[1][3] === '16px',
    JSON.stringify(before),
  )
  const fileCtxRef = { current: { doc: { parsed }, styleUpserts: pending } }
  const previewOwner = { current: null }
  const opts = { fileCtxRef, previewOwner, setDocCss, editor }
  async function preview() {
    if (!local) {
      const { styles } = await a.previewFontSettings(parsed, Object.values(pending))
      editor.storage.listNumbering.styles = styles
      setDocCss(a.docStyleCss({ ...parsed, styles }))
    } else {
      fileCtxRef.current.styleUpserts = pending
      let task
      const cleanup = a.schedule({
        ...opts,
        previewStyleDefinitions(...args) {
          return (task = a.previewStyleDefinitions(...args))
        },
      })
      await task
      cleanup()
    }
    return inspect()
  }
  const clean = await call('list_styles')
  check(!clean.isError && !clean.output.includes('unsaved'), 'initial catalog')
  const result = await call('define_style', {
    styleId: 'Report',
    run: { color: '#005599', fontSize: 18 },
    paragraph: { align: 'center' },
  })
  check(!result.isError && !result.mutated && !a.undoDepth(editor.state), 'define changed body')
  const list = await call('list_styles')
  check(!list.isError && list.output.includes('Report: paragraph, unsaved'), list.output)
  let live
  for (let i = 0; i < 7; i++) live = await time('previewAndLayout', preview)
  check(editor.state.doc === original && a.undoDepth(editor.state) === 0, 'preview entered history')
  for (const row of live.slice(0, 2))
    check(row[2] === 'rgb(0, 85, 153)' && row[3] === '24px' && row[4] === 'center', JSON.stringify(live))
  for (const i of [0, 1])
    check(live[i][5] > before[i][5] && live[i][7] > before[i][7], 'text not resized/centered')
  check(JSON.stringify(live.slice(2)) === JSON.stringify(before.slice(2)), 'neighbor changed')
  if (local) {
    const reset = () => {
      fileCtxRef.current.styleUpserts = {}
      a.schedule(opts)
      check(editor.storage.listNumbering.styles === parsed.styles, 'stale numbering')
      check(JSON.stringify(inspect()) === JSON.stringify(before), 'stale preview')
    }
    reset()
    fileCtxRef.current.doc = null
    a.schedule(opts)
    check(css.textContent === '', 'CSS retained on close')
    setDocCss(a.docStyleCss(parsed))
    for (const reason of ['cleanup', 'switch', 'superseded']) {
      fileCtxRef.current = { doc: { parsed }, styleUpserts: pending }
      let resolve
      const wait = new Promise((done) => {
        resolve = done
      })
      const cleanup = a.schedule({ ...opts, previewStyleDefinitions: () => wait })
      if (reason === 'cleanup') cleanup()
      if (reason === 'switch') fileCtxRef.current.doc = { parsed: { ...parsed } }
      if (reason === 'superseded') fileCtxRef.current.styleUpserts = {}
      resolve(await a.previewStyleDefinitions(parsed, Object.values(pending)))
      await wait
      check(JSON.stringify(inspect()) === JSON.stringify(before), 'late CSS ' + reason)
      cleanup()
    }
    await preview()
    const failed = Promise.reject(new Error('preview error'))
    a.schedule({ ...opts, previewStyleDefinitions: () => failed })
    await failed.catch(() => {})
    check(JSON.stringify(inspect()) === JSON.stringify(before), 'old CSS after failure')
    await preview()
  }
  const applied = await call('apply_ops', {
    ops: [{ op: 'applyStyle', target: { blockIndexes: [2] }, styleId: 'Report' }],
  })
  check(applied.mutated && !applied.isError && a.undoDepth(editor.state) === 1, applied.output)
  const after = inspect()
  check(after[2][2] === live[0][2] && after[2][3] === '24px' && after[3][2] === before[3][2], 'applyStyle')
  check(
    a.undo(editor.state, editor.view.dispatch) && JSON.stringify(inspect()) === JSON.stringify(live),
    'undo',
  )
  check(
    a.redo(editor.state, editor.view.dispatch) && JSON.stringify(inspect()) === JSON.stringify(after),
    'redo',
  )
  const plan = a.pmDocToSavePlan(editor.getJSON(), parsed.blocks)
  const saved = await time('save', () =>
    a.saveDocx(parsed, plan.saveBlocks, { styleUpserts: Object.values(pending) }),
  )
  check(
    new Uint8Array(bytes).every((v, i) => parsed.internal.originalBytes[i] === v),
    'source mutated',
  )
  editor.destroy()
  pending = {}
  ;({ parsed, editor } = await time('reopen', () => open(saved)))
  const reopened = inspect()
  check(JSON.stringify(after) === JSON.stringify(reopened), JSON.stringify({ after, reopened }))
  const final = await call('list_styles')
  check(final.output === clean.output, 'catalog after reopen')
  editor.destroy()
  return { before, live, after, reopened, catalog: list.output, timings, saved: Array.from(saved) }
}

async function main() {
  fs.mkdirSync(out, { recursive: true })
  const input = await fixture()
  fs.writeFileSync(out + '/input.docx', input)
  const browser = await chromium.launch({ channel: process.env.DW_BROWSER || 'chrome', headless: true })
  const report = { input: sha(input), browser: browser.version() }
  try {
    for (const local of [false, true]) {
      const name = local ? 'local' : 'upstream'
      const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
      const code = await bundle(local, (r) => entry(local, r))
      await page.route('https://fixture.invalid/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><body></body>',
          headers: {
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp',
          },
        }),
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      const { saved, timings, ...result } = await page.evaluate(exercise, { local, bytes: Array.from(input) })
      await page.close()
      const file = Buffer.from(saved)
      fs.writeFileSync(out + '/' + name + '.docx', file)
      const zip = await JSZip.loadAsync(file, { checkCRC32: true })
      const body = await zip.file('word/document.xml').async('string')
      const xml = await zip.file('word/styles.xml').async('string')
      assert.deepEqual(
        [...body.matchAll(/<w:pStyle w:val="(\w+)"/g)].map((m) => m[1]),
        ['Report', 'Inherited', 'Report', 'Other'],
      )
      assert.match(xml, /w:color w:val="005599"/)
      assert.match(xml, /w:sz w:val="36"/)
      assert.equal(xml.match(/w:styleId="Report"/g).length, 1)
      report[name] = { code: sha(code), file: sha(file), result, timings }
      console.log(name, timings)
    }
    assert.deepEqual(report.local.result, report.upstream.result)
    fs.writeFileSync(out + '/report.json', JSON.stringify(report, null, 2))
    console.log(
      'Style preview, inheritance, list, apply, undo/redo, XML, reopen and local stale guards passed.',
    )
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error.errors || error.stack)
  process.exitCode = 1
})
