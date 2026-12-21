/* node tests/dw001-qa/swarm/genflow/paired.cjs
 * R8-32. Offline model fixture and in-memory preload adapter only. Both sides
 * run the real wire codec, tool, editor, history and DOCX engine. Production
 * registry availability is tested separately in ../blackbox/disk.spec.mjs.
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { bundle } = require('../../paired-tools.cjs')
const extra = (r) =>
  "export {blocksToPmDoc,pmDocToSavePlan} from './" +
  r +
  "/editor/convert';" +
  "export {generateImageWithProvider,bytesToBase64} from '@genoffice/ai-provider/media-protocols';" +
  "export {buildBlankDocx,parseDocx,saveDocx} from '@genoffice/docx-engine';" +
  "export {undo,redo} from '@tiptap/pm/history';"
const sha = (b) => createHash('sha256').update(b).digest('hex')
const dir = '.tmp/genflow'
const report = {
  mode: 'synthetic offline HTTP response; no production provider',
  baseline: '0688a85052a5e9143e2f25c38c61b73fb4a9a026',
  head: require('node:child_process')
    .execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
    .trim(),
  script: sha(fs.readFileSync(__filename)),
  requests: [],
  cases: {},
  bundle: {},
}
const sides = ['up', 'local']
const codes = {}

async function setup(browser, side) {
  const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
  await page.route('**/*', (r) => {
    report.requests.push(r.request().url())
    return r.abort()
  })
  await page.route(
    'https://fixture.invalid/',
    (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' }),
    { times: 1 },
  )
  await page.goto('https://fixture.invalid/')
  await page.addScriptTag({ content: codes[side] })
  return page
}
async function seed() {
  const a = window.app
  const canvas = document.createElement('canvas')
  canvas.width = 720
  canvas.height = 480
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#23ac94'
  ctx.fillRect(0, 0, 540, 240)
  const blank = await a.parseDocx(await a.buildBlankDocx())
  const bytes = await a.saveDocx(
    blank,
    ['Before', 'After'].map((t) => ({
      kind: 'xml',
      xml: '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>',
    })),
  )
  return { doc: a.bytesToBase64(bytes), png: canvas.toDataURL().split(',')[1] }
}
async function run({ fixture, scenario, input, save }) {
  const a = window.app
  const doc = await a.parseDocx(Uint8Array.from(atob(fixture.doc), (c) => c.charCodeAt(0)))
  const editor = new a.Editor({
    extensions: a.editorExtensions,
    content: a.blocksToPmDoc(doc.blocks, doc.sections),
  })
  editor.commands.setTextSelection(7)
  const before = editor.state.doc
  const ctrl = new AbortController()
  const requests = []
  const original = window.fetch
  let payload
  let writes = 0,
    reads = 0
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) writes++
  })
  window.fetch = async (url, init) => {
    requests.push([url, init.method, JSON.parse(init.body)])
    const b64_json = scenario === 'broken' ? 'AAAA' : fixture.png
    return Response.json({ data: [{ b64_json }] })
  }
  window.desktop = {
    async aiGenerateImage(op) {
      const media = await a.generateImageWithProvider(
        'openai',
        { baseUrl: 'https://fixture.invalid/v1', imageModel: 'fixture' },
        op,
        ctrl.signal,
      )
      payload = a.bytesToBase64(media.bytes)
      if (scenario === 'cancelModel') ctrl.abort()
      return { url: 'https://fixture.invalid/result.png' }
    },
    async fetchImage(url) {
      if (url !== 'https://fixture.invalid/result.png' || !payload) throw Error('unexpected fetch')
      reads++
      if (scenario === 'cancelRead') ctrl.abort()
      return { base64: payload }
    },
  }
  try {
    const start = performance.now()
    const result = await a.executeTool(
      editor,
      { name: 'generate_image', input },
      {},
      undefined,
      ctrl.signal,
    )
    const ms = performance.now() - start
    const after = editor.state.doc
    const state = { result, writes, reads, requests, changed: !after.eq(before) }
    if (!state.changed) {
      if (editor.can().undo()) throw Error('failure wrote history')
    } else {
      if (
        !a.undo(editor.state, editor.view.dispatch) ||
        !before.eq(editor.state.doc) ||
        editor.can().undo()
      )
        throw Error('undo')
      if (!a.redo(editor.state, editor.view.dispatch) || !after.eq(editor.state.doc))
        throw Error('redo')
    }
    if (!save || !state.changed) return { state, ms }
    const startSave = performance.now()
    const plan = a.pmDocToSavePlan(editor.getJSON(), doc.blocks)
    const bytes = await a.saveDocx(doc, plan.saveBlocks, { newPictures: plan.newPictures })
    return { state, ms, saveMs: performance.now() - startSave, doc: a.bytesToBase64(bytes) }
  } finally {
    window.fetch = original
    delete window.desktop
    editor.destroy()
  }
}
async function reopen({ doc, png }) {
  const a = window.app
  const start = performance.now()
  const parsed = await a.parseDocx(Uint8Array.from(atob(doc), (c) => c.charCodeAt(0)))
  const editor = new a.Editor({
    extensions: a.editorExtensions,
    content: a.blocksToPmDoc(parsed.blocks, parsed.sections),
  })
  const content = []
  editor.state.doc.forEach((n) =>
    content.push(
      n.attrs.imageDataUrl
        ? [
            n.attrs.imageWidthPx,
            n.attrs.imageHeightPx,
            n.attrs.imageDataUrl === 'data:image/png;base64,' + png,
          ]
        : n.textContent,
    ),
  )
  const ms = performance.now() - start
  editor.destroy()
  return { content, ms }
}
async function verify(file, doc, png, width) {
  const bytes = Buffer.from(doc, 'base64')
  fs.writeFileSync(file, bytes, { flag: 'wx' })
  const zip = await JSZip.loadAsync(fs.readFileSync(file), { checkCRC32: true })
  const xml = await zip.file('word/document.xml').async('string')
  const rels = await zip.file('word/_rels/document.xml.rels').async('string')
  const media = zip.file(/^word\/media\/[^/]+$/)
  assert.equal(media.length, 1)
  assert.equal(await media[0].async('base64'), png)
  const ids = [...xml.matchAll(/<a:blip\b[^>]*r:embed="([^"]+)"/g)]
  assert.equal(ids.length, 1)
  const rel = rels.match(/<Relationship\s[^>]+>/g).find((t) => t.includes('Id="' + ids[0][1] + '"'))
  assert(rel.includes('Target="' + media[0].name.slice(5) + '"') && !rel.includes('External'))
  assert(xml.includes('cx="' + width * 9525 + '" cy="' + width * 6350 + '"'))
  assert(
    xml.indexOf('>Before<') >= 0 &&
      xml.indexOf('>Before<') < xml.indexOf('<w:drawing') &&
      xml.indexOf('<w:drawing') < xml.indexOf('>After<'),
  )
  return sha(bytes)
}
async function main() {
  fs.mkdirSync(dir, { recursive: true })
  const out = fs.mkdtempSync(dir + '/run-')
  console.log(out)
  const launch = () => chromium.launch({ channel: 'chrome', headless: true })
  let browser = await launch()
  report.chrome = browser.version()
  try {
    const pages = {}
    for (const side of sides) {
      codes[side] = await bundle(side === 'local', extra)
      report.bundle[side] = sha(codes[side])
      pages[side] = await setup(browser, side)
    }
    const fixture = await pages.up.evaluate(seed)
    for (const [key, ext] of [
      ['doc', 'docx'],
      ['png', 'png'],
    ]) {
      const b = Buffer.from(fixture[key], 'base64')
      fs.writeFileSync(out + '/input.' + ext, b)
      report[key] = sha(b)
    }
    for (const [scenario, width] of Object.entries({
      default: 480,
      limited: 120,
      broken: 0,
      cancelModel: 0,
      cancelRead: 0,
    })) {
      const input = {
        prompt: '  synthetic marker  ',
        ...(scenario === 'limited' ? { aspectRatio: ' 3:2 ', maxWidthPx: 120 } : {}),
      }
      const row = (report.cases[scenario] = { input, width })
      for (let i = 0; i < 6; i++) {
        for (const side of i % 2 ? [...sides].reverse() : sides) {
          const { state, ms, doc, saveMs } = await pages[side].evaluate(run, {
            fixture,
            scenario,
            input,
            save: i === 0,
          })
          if (!i) row[side] = { state, firstMs: ms, warmMs: [], saveMs }
          else row[side].warmMs.push(ms)
          assert.deepEqual(state, row[side].state)
          assert.deepEqual(state.requests, [
            [
              'https://fixture.invalid/v1/images/generations',
              'POST',
              {
                model: 'fixture',
                prompt: 'synthetic marker',
                n: 1,
                ...(scenario === 'limited' ? { size: '1536x1024' } : {}),
              },
            ],
          ])
          assert.equal(state.reads, scenario === 'cancelModel' ? 0 : 1)
          assert.equal(state.writes, width ? 1 : 0)
          assert.equal(state.changed, !!width)
          assert.equal(state.result.mutated, !!width)
          assert.equal(!state.result.isError, !!width)
          if (width && !i)
            row[side].sha = await verify(
              out + '/' + scenario + '-' + side + '.docx',
              doc,
              fixture.png,
              width,
            )
        }
      }
      assert.deepEqual(row.local.state, row.up.state)
      console.log(scenario, ...sides.map((s) => [...row[s].warmMs].sort((a, b) => a - b)[2]))
    }
    await browser.close()
    browser = await launch()
    for (const side of sides) {
      const page = await setup(browser, side)
      for (const [scenario, row] of Object.entries(report.cases))
        if (row.width) {
          const doc = fs.readFileSync(out + '/' + scenario + '-' + side + '.docx', 'base64')
          const cold = (row[side].reopened = await page.evaluate(reopen, { doc, png: fixture.png }))
          assert.deepEqual(cold.content, [
            'Before',
            [row.width, (row.width * 2) / 3, true],
            'After',
          ])
        }
    }
    assert.deepEqual(report.requests, [])
    report.passed = true
  } finally {
    fs.writeFileSync(out + '/report.json', JSON.stringify(report, null, 2) + '\n')
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
