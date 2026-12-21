// From project root: node tests/dw001-qa/swarm/styles.cjs
// Real renderer executor and DOCX engines. The side store models App's pending
// style map; this is not a chat, permission, file-system or paint benchmark.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')

const out = '.tmp/styles'
const sha = (b) => createHash('sha256').update(b).digest('hex')
const xml = '<?xml version="1.0" encoding="UTF-8"?>'
const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const text = '<w:p><w:pPr><w:pStyle w:val="Report"/></w:pPr><w:r><w:t>结果 12</w:t></w:r></w:p>'
const other =
  '<w:style w:type="paragraph" w:styleId="Untouched"><w:name w:val="Adjacent"/><w:qFormat/></w:style>'
async function fixture() {
  const zip = new JSZip()
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml'
  const relationships = (type, path) =>
    xml +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' +
    rel +
    '/' +
    type +
    '" Target="' +
    path +
    '"/></Relationships>'
  const parts = {
    '[Content_Types].xml':
      xml +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="' +
      mime +
      '.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="' +
      mime +
      '.styles+xml"/></Types>',
    '_rels/.rels': relationships('officeDocument', 'word/document.xml'),
    'word/_rels/document.xml.rels': relationships('styles', 'styles.xml'),
    'word/document.xml':
      xml + '<w:document xmlns:w="' + ns + '"><w:body>' + text + '<w:sectPr/></w:body></w:document>',
    'word/styles.xml':
      xml +
      '<w:styles xmlns:w="' +
      ns +
      '">' +
      other +
      '<w:style w:type="paragraph" w:styleId="Report"><w:name w:val="Report"/><w:pPr><w:spacing w:before="140"/></w:pPr>' +
      '<w:rPr><w:rFonts w:cs="Amiri" w:cstheme="minorBidi" w:eastAsia="SimSun"/></w:rPr></w:style></w:styles>',
  }
  for (const [name, body] of Object.entries(parts))
    zip.file(name, body, { date: new Date('2020-01-01T00:00:00Z') })
  return zip.generateAsync({ type: 'nodebuffer' })
}

const exact = { lineSpacing: '30pt', tabs: [{ pos: '1in', align: 'right', leader: 'dot' }] }
const multiple = { lineSpacing: 1.5, tabs: [{ pos: '2in', align: 'decimal' }] }
const batches = [
  [{ paragraph: multiple }, { paragraph: exact }],
  [{ paragraph: exact }, { paragraph: exact }],
  [{ paragraph: exact }, { paragraph: multiple }],
  [{ paragraph: exact }, { paragraph: { lineSpacing: null, tabs: [] } }],
  [{ paragraph: exact }, { paragraph: { tabs: null } }],
  [{ run: { fontFamily: 'Arial', fontSize: 0.5 } }],
  [{ run: { fontSize: 1700 } }],
  [{ run: { fontFamily: null, fontSize: null } }],
]

async function exercise({ bytes, batches }) {
  const { Editor, editorExtensions, executeTool, parseDocx, saveDocx } = window.app
  const editor = new Editor({ extensions: editorExtensions, content: '<p>结果 12</p>' })
  const original = editor.state.doc
  const samples = { define_style: [], define_rejected: [], list_styles: [], save: [], reopen: [] }
  const records = []
  const check = (ok, what) => {
    if (!ok) throw Error(what)
  }
  async function time(name, work) {
    const start = performance.now()
    const value = await work()
    const ms = performance.now() - start
    samples[name === 'define_style' && value.isError ? 'define_rejected' : name].push(ms)
    return value
  }
  let parsed = await parseDocx(Uint8Array.from(bytes))
  let pending
  const styles = {
    list() {
      return [...parsed.styles.values()]
        .filter((s) => !s.linkedCharShell)
        .map((s) => ({
          styleId: s.styleId,
          name: s.name,
          type: s.type,
          pending: pending?.styleId === s.styleId,
        }))
    },
    upsert(up) {
      pending = pending
        ? {
            ...pending,
            ...up,
            pPr: pending.pPr || up.pPr ? { ...pending.pPr, ...up.pPr } : undefined,
            rPr: pending.rPr || up.rPr ? { ...pending.rPr, ...up.rPr } : undefined,
          }
        : up
      return null
    },
  }
  const call = (name, input = {}) =>
    time(name, () =>
      executeTool(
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
  try {
    for (const batch of batches) {
      const results = []
      const before = await call('list_styles')
      check(!before.isError && !before.output.includes('unsaved'), 'list before edit')
      for (const input of batch) {
        const result = await call('define_style', { styleId: 'Report', ...input })
        check(!result.isError && !result.mutated, JSON.stringify(result))
        results.push(result)
      }
      const list = await call('list_styles')
      check(list.output.includes('Report: paragraph, unsaved'), 'pending style missing')
      const bad = await call('define_style', {
        styleId: 'Report',
        paragraph: { tabs: [{ pos: 'bad' }] },
      })
      check(bad.isError, 'invalid stop accepted')
      const plan = parsed.blocks
        .filter((b) => !b.hidden)
        .map((b) => ({ kind: 'original', docxIndex: b.docxIndex }))
      const saved = await time('save', () => saveDocx(parsed, plan, { styleUpserts: [pending] }))
      pending = undefined
      parsed = await time('reopen', () => parseDocx(saved))
      const reopened = await call('list_styles')
      check(reopened.output === before.output, 'pending after reopen')
      check(editor.state.doc === original, 'style calls modified the body')
      const display = parsed.styles.get('Report').display || {}
      records.push({
        results,
        before,
        list,
        bad,
        reopened,
        line: display.lineRawTwips,
        rule: display.lineRule,
        stops: display.tabStops,
        bytes: Array.from(saved),
      })
    }
    return { records, samples }
  } finally {
    editor.destroy()
  }
}

async function run(browser, local, input) {
  const name = local ? 'local' : 'upstream'
  const code = await bundle(local, () => "export {parseDocx,saveDocx} from '@genoffice/docx-engine';")
  const page = await browser.newPage({ locale: 'zh-CN', offline: true })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/*', (route) => {
    errors.push(route.request().url())
    return route.abort()
  })
  await page.route(
    'https://fixture.invalid/',
    (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html><body></body></html>',
        headers: {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
        },
      }),
    { times: 1 },
  )
  try {
    await page.goto('https://fixture.invalid/')
    await page.addScriptTag({ content: code })
    const { records, samples } = await page.evaluate(exercise, { bytes: [...input], batches })
    assert.deepEqual(errors, [])
    for (const [i, row] of records.entries()) {
      const saved = Buffer.from(row.bytes)
      delete row.bytes
      fs.writeFileSync(out + '/' + name + '-' + i + '.docx', saved)
      const zip = await JSZip.loadAsync(saved, { checkCRC32: true })
      const styles = await zip.file('word/styles.xml').async('string')
      const body = await zip.file('word/document.xml').async('string')
      assert.ok(body.includes(text))
      assert.ok(styles.includes(other))
      assert.equal(styles.match(/w:styleId="Report"/g).length, 1)
      assert.ok(styles.includes('w:before="140"'))
      row.style = styles.match(/<w:style w:type="paragraph" w:styleId="Report">.*?<\/w:style>/s)[0]
    }
    return { bundle: sha(code), records, samples }
  } finally {
    await page.close()
  }
}

// Repeat the same updates in the actual local main-process side store. A new
// process must see the same style only from the saved file, without pending state.
async function headless(cold) {
  const { openDocument, closeDocument, runTool, saveDocument, isSideDirty } = require(
    require('node:path').resolve(out, 'headless.cjs'),
  )
  const expected = JSON.parse(fs.readFileSync(out + '/results.json', 'utf8')).upstream.records
  for (const [i, batch] of batches.entries()) {
    const file = out + '/headless-' + i + '.docx'
    const input = cold ? file : i ? out + '/headless-' + (i - 1) + '.docx' : out + '/input.docx'
    const doc = await openDocument(fs.readFileSync(input))
    try {
      const listed = await runTool(doc, 'list_styles', {})
      assert.equal(listed.output, expected[i].reopened.output)
      assert.equal(isSideDirty(doc), false)
      const bad = await runTool(doc, 'define_style', {
        styleId: 'Report',
        paragraph: { tabs: [{ pos: 'bad' }] },
      })
      assert.equal(bad.isError, true)
      assert.equal(isSideDirty(doc), false)
      if (cold) {
        const style = doc.parsed.styles.get('Report')
        assert.equal(style.display.lineRawTwips, expected[i].line)
        assert.equal(style.display.lineRule, expected[i].rule)
        assert.deepEqual(style.display.tabStops, expected[i].stops)
        continue
      }
      for (const patch of batch) {
        const result = await runTool(doc, 'define_style', { styleId: 'Report', ...patch })
        assert.ok(!result.isError, result.output)
        assert.equal(isSideDirty(doc), true)
      }
      assert.equal((await runTool(doc, 'list_styles', {})).output, expected[i].list.output)
      fs.writeFileSync(file, await saveDocument(doc))
      const zip = await JSZip.loadAsync(fs.readFileSync(file), { checkCRC32: true })
      const xml = await zip.file('word/styles.xml').async('string')
      assert.ok(xml.includes(other))
      assert.ok(xml.includes(expected[i].style))
      assert.ok((await zip.file('word/document.xml').async('string')).includes(text))
    } finally {
      closeDocument(doc)
    }
  }
  console.log(cold ? 'Fresh-process reopen' : 'Local headless store and save', batches.length, 'passed')
}

async function main() {
  if (process.argv[2] === '--cold') return headless(true)
  if (process.argv[2] === '--save') return headless(false)
  const input = await fixture()
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(out + '/input.docx', input)
  const browser = await chromium.launch({ channel: process.env.DW_BROWSER || 'chrome', headless: true })
  try {
    const upstream = await run(browser, false, input)
    const local = await run(browser, true, input)
    const proof = { browser: browser.version(), input: sha(input), batches, upstream, local }
    fs.writeFileSync(out + '/results.json', JSON.stringify(proof, null, 2))
    assert.deepEqual(local.records, upstream.records)
    const rows = local.records
    assert.equal(rows[0].style, rows[1].style)
    assert.equal(rows[0].rule, 'exact')
    assert.equal(rows[0].line, 600)
    assert.match(rows[0].style, /<w:tab w:val="right" w:pos="1440" w:leader="dot"\/>/)
    assert.equal(rows[2].rule, 'auto')
    assert.equal(rows[2].line, 360)
    assert.equal(rows[2].stops.length, 1)
    assert.equal(rows[2].stops[0].pos, 2880)
    assert.doesNotMatch(rows[3].style, /w:tabs|w:line=/)
    assert.doesNotMatch(rows[4].style, /w:tabs/)
    assert.equal(rows[4].line, 600)
    for (const row of rows) assert.ok(row.style.includes('w:cs="Amiri" w:cstheme="minorBidi"'))
    assert.match(rows[5].style, /<w:sz w:val="2"\/>/)
    assert.match(rows[6].style, /<w:szCs w:val="3276"\/>/)
    assert.doesNotMatch(rows[7].style, /w:ascii=|<w:sz/)
    for (const [side, result] of Object.entries({ upstream, local })) {
      for (const [op, samples] of Object.entries(result.samples)) {
        const sorted = samples.slice(1).sort((a, b) => a - b)
        const median =
          (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
        console.log(
          side,
          op,
          'first ms',
          samples[0].toFixed(3),
          'remaining n',
          sorted.length,
          'median ms',
          median.toFixed(3),
        )
      }
    }
    console.log('Passed', rows.length, 'paired style batches; evidence at', out + '/results.json')
  } finally {
    await browser.close()
  }
  require('esbuild').buildSync({
    entryPoints: ['src/main/docx/headless/headlessDocument.ts'],
    tsconfig: 'tsconfig.node.json',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['jsdom'],
    outfile: out + '/headless.cjs',
  })
  for (const phase of ['--save', '--cold']) {
    require('node:child_process').execFileSync(process.execPath, [__filename, phase], {
      stdio: 'inherit',
    })
  }
}

main().catch((e) => {
  console.error(e.errors?.map((item) => item.text) || e.stack)
  process.exitCode = 1
})
