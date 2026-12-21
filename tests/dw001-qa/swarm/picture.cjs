// From an isolated DW-001 checkout: node tests/dw001-qa/swarm/picture.cjs
// Compare the renderer and OOXML engine. No model, real network, preload or shell.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')

const extra = (r) =>
  "export { blocksToPmDoc, pmDocToSavePlan } from './" +
  r +
  "/editor/convert';" +
  "export { buildBlankDocx, parseDocx, saveDocx, generateTableXml } from '@genoffice/docx-engine';" +
  "export {undo,redo} from '@tiptap/pm/history';export {default as JSZip} from 'jszip';"

async function seed() {
  const app = window.app
  const canvas = document.createElement('canvas')
  canvas.width = 320
  canvas.height = 160
  canvas.getContext('2d').fillRect(0, 0, 160, 80)
  const url = canvas.toDataURL()
  const blank = await app.parseDocx(await app.buildBlankDocx())
  const bytes = await app.saveDocx(blank, [
    { kind: 'xml', xml: '<w:p><w:r><w:t>Left</w:t></w:r></w:p>' },
    {
      kind: 'xml',
      xml: app
        .generateTableXml(1, 2)
        .replace(/<w:p\/>/, '<w:p><w:r><w:t>Cell</w:t></w:r></w:p>')
        .replace(/<w:p\/>/, '<w:p><w:r><w:t>Keep</w:t></w:r></w:p>'),
    },
    { kind: 'xml', xml: '<w:p><w:r><w:t>Right</w:t></w:r></w:p>' },
  ])
  return { url, bytes: Array.from(bytes) }
}

async function exercise({ fixture, which, save, local }) {
  const app = window.app
  const { url, bytes } = fixture
  const remote = 'https://fixture.invalid/offline.png'
  const source = await app.parseDocx(Uint8Array.from(bytes))
  const content = app.blocksToPmDoc(source.blocks, source.sections)
  const element = document.body.appendChild(document.createElement('div'))
  const editor = new app.Editor({ extensions: app.editorExtensions, element, content })
  const controller = new AbortController()
  const calls = []
  const cases = {
    inline: ['insert_picture', { url, width: '1in', afterBlockIndex: 0, altText: 'Plot' }],
    floating: [
      'insert_picture',
      { url, width: '2.54cm', float: { anchor: 'page', x: '1cm', y: '2cm', wrap: 'square' } },
    ],
    position: ['insert_picture', { url, afterBlockIndex: 90 }],
    broken: ['insert_picture', { url: 'data:image/png;base64,AAAA' }],
    pictureMissing: ['insert_picture', { url: remote }],
    body: ['insert_image', { url: remote, maxWidthPx: 120 }],
    cell: ['insert_image', { url: remote }],
    pair: ['insert_image', { url: remote }],
    imageMissing: ['insert_image', { url: remote }],
    cancel: ['insert_image', { url: remote }],
    mark: ['set_watermark', { image: url, scale: 45, washout: false }],
    invalidMark: ['set_watermark', { image: url, text: 'Also text' }],
    watermarkMissing: ['set_watermark', { image: remote }],
    markCancelDecode: ['set_watermark', { image: url }],
  }
  // A single offline PNG source in place of the host's HTTP loader only.
  window.desktop = {
    fetchImage: async (input) => {
      if (input !== remote) throw Error(input)
      calls.push(input)
      if (which === 'cancel') controller.abort()
      return which.endsWith('Missing') ? null : { base64: url.split(',')[1] }
    },
  }
  try {
    if (which === 'cell' || which === 'pair') {
      let pos
      editor.state.doc.descendants((node, offset) => {
        if (node.type.name === 'docTableCell' && pos === undefined) pos = offset + 2
      })
      if (pos === undefined) throw Error('no cell')
      editor.commands.setTextSelection(pos)
    } else editor.commands.setTextSelection(1)
    const [name, input] = cases[which]
    const before = editor.state.doc
    let watermark
    const extras = {
      watermark: {
        set: (spec) => {
          watermark = spec
          return null
        },
      },
    }
    const start = performance.now()
    const future = app.executeTool(
      editor,
      { name, input },
      {},
      undefined,
      controller.signal,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      extras,
    )
    if (local && which === 'markCancelDecode') controller.abort()
    const result = await future
    if (which === 'pair') await app.executeTool(editor, { name, input }, {})
    const elapsed = performance.now() - start
    const images = []
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'docInlineImage' || node.attrs.genImage) {
        const a = node.attrs
        images.push([
          node.type.name,
          editor.state.doc.resolve(pos).parent.type.name,
          a.widthPx || a.imageWidthPx,
          a.heightPx || a.imageHeightPx,
          a.imageWrap || null,
        ])
      }
    })
    const state = {
      result,
      changed: !before.eq(editor.state.doc),
      calls: calls.length,
      images,
      mark: watermark
        ? [watermark.image.widthPx, watermark.image.heightPx, watermark.scale, watermark.washout]
        : null,
    }
    let persisted
    if (save && !result.isError) {
      if (which === 'cell') {
        if (!app.undo(editor.state, editor.view.dispatch) || !editor.state.doc.eq(before))
          throw Error('undo failed')
        if (!app.redo(editor.state, editor.view.dispatch)) throw Error('redo failed')
      }
      const plan = app.pmDocToSavePlan(editor.getJSON(), source.blocks)
      const saveStart = performance.now()
      const data = await app.saveDocx(source, plan.saveBlocks, {
        watermark,
        newPictures: plan.newPictures,
      })
      const saveMs = performance.now() - saveStart
      const zip = await app.JSZip.loadAsync(data)
      const xml = await zip.file('word/document.xml').async('string')
      const rels = await zip.file('word/_rels/document.xml.rels').async('string')
      const table = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/)?.[0] || ''
      const files = Object.keys(zip.files).filter((p) => /^word\/media\/[^/]+$/.test(p))
      const sameBytes =
        files.length === 1 && (await zip.file(files[0]).async('base64')) === url.split(',')[1]
      const reopened = await app.parseDocx(data)
      const tableImage = reopened.blocks
        .find((b) => b.type === 'table')
        ?.table?.rows[0][0]?.richParas?.[0]?.runs?.find((r) => r.image)?.image
      const embed = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(xml)?.[1]
      const ids = Array.from(xml.matchAll(/<wp:docPr\b[^>]*\bid="(\d+)"/g), (m) => m[1])
      const cells = table.match(/<w:tc>[\s\S]*?<\/w:tc>/g) ?? []
      const originalCells = source.internal.documentXml.match(/<w:tc>[\s\S]*?<\/w:tc>/g) ?? []
      persisted = {
        saveMs,
        xml,
        rels,
        files,
        sameBytes,
        ids,
        neighbor: cells[1],
        originalNeighbor: originalCells[1],
        inCell: table.includes('<w:drawing>'),
        tableImage: tableImage ? [tableImage.widthPx, tableImage.heightPx] : null,
        mediaLinked: !!embed && rels.includes('Id="' + embed + '"'),
        headers: Object.keys(zip.files).filter((f) => /^word\/header\d+\.xml$/.test(f)),
      }
    }
    return { state, persisted, elapsed }
  } finally {
    editor.destroy()
    element.remove()
  }
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const dir = '.tmp/picture'
  fs.mkdirSync(dir, { recursive: true })
  const evidence = { browser: browser.version(), cases: {}, bundles: {}, requests: [] }
  const hashes = (b) => createHash('sha256').update(b).digest('hex')
  const pages = []
  try {
    for (const local of [false, true]) {
      const code = await bundle(local, extra)
      evidence.bundles[local ? 'local' : 'up'] = hashes(code)
      const page = await browser.newPage({ locale: 'zh-CN', offline: true })
      await page.route('**/*', (route) => {
        evidence.requests.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><style>td,th{width:96px; max-width:96px; padding:0}</style>',
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      pages.push(page)
    }
    const fixture = await pages[0].evaluate(seed)
    evidence.docHash = hashes(Buffer.from(fixture.bytes))
    evidence.pngHash = hashes(fixture.url)
    for (const which of [
      'inline',
      'floating',
      'position',
      'broken',
      'pictureMissing',
      'body',
      'cell',
      'pair',
      'imageMissing',
      'cancel',
      'mark',
      'invalidMark',
      'watermarkMissing',
      'markCancelDecode',
    ]) {
      const row = (evidence.cases[which] = {})
      for (let i = 0; i < 6; i++) {
        for (const local of i % 2 ? [true, false] : [false, true]) {
          if (which === 'markCancelDecode' && !local) continue
          const { state, persisted, elapsed } = await pages[+local].evaluate(exercise, {
            fixture,
            which,
            save: !i,
            local,
          })
          const data = (row[local ? 'local' : 'up'] ??= {
            state,
            persisted,
            firstMs: elapsed,
            warmMs: [],
          })
          if (i) data.warmMs.push(elapsed)
          assert.deepEqual(state, data.state)
        }
      }
      const { local, up } = row
      const ok = ['inline', 'floating', 'body', 'cell', 'pair', 'mark'].includes(which)
      assert.equal(!local.state.result.isError, ok, which)
      if (up) assert.deepEqual(local.state, up.state, which)
      assert.equal(local.state.changed, ok && which !== 'mark', which)
      if (!ok) assert.equal(local.state.mark, null)
      if (ok) {
        for (const { persisted: p } of [local, up]) {
          assert(p.sameBytes, which)
          if (which === 'mark') assert(p.headers.length > 0)
          else assert(p.mediaLinked, which)
          assert.equal(p.inCell, which === 'cell' || which === 'pair')
          assert.equal(p.neighbor, local.persisted.neighbor)
          assert.equal(p.neighbor.replace(' xml:space="preserve"', ''), p.originalNeighbor)
          for (const label of ['Left', 'Right', 'Cell', 'Keep'])
            assert(p.xml.includes('>' + label + '<'), label)
          assert.equal(new Set(p.ids).size, p.ids.length)
          if (which === 'pair') assert.equal(p.ids.length, 2)
          if (which === 'cell') assert.deepEqual(p.tableImage, local.state.images[0].slice(2, 4))
        }
      }
      const median = (d) => (d ? [...d.warmMs].sort((a, b) => a - b)[2].toFixed(2) : '-')
      console.log(which, ok ? 'insert' : 'reject', 'ms up/local', median(up), median(local))
    }
    assert.deepEqual(evidence.requests, [])
  } finally {
    fs.writeFileSync(dir + '/paired.json', JSON.stringify(evidence, null, 2) + '\n')
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
