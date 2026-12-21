// Isolated synthetic DOCX only. Invoke the product's pagination and PDF commands,
// adapting the Electron print/file dialogs to a local Chromium PDF buffer.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { chromium } = require('playwright')
const { PDFDocument } = require('pdf-lib')
const { localFiles, render, out } = require('../vtable/run.cjs')
const { build, sha } = require('../updesk/build.cjs')
const input = process.argv[2]
const { loadImage, createCanvas } = require('@napi-rs/canvas')
const output = (name, data) => fs.writeFileSync(path.join(out, name), data, { flag: 'wx' })
const save = (name, data) => output(name + '.json', JSON.stringify(data, null, 2))
const normal = (s) => s.normalize('NFKC').replace(/[\s\u00ad\u200b-\u200f\ufeff]/g, '')
async function exportDoc(page, side) {
  page.setDefaultTimeout(60000)
  const jobs = []
  let bytes
  const print = async (w, h, scale = 1) => {
    assert(w > 0 && h > 0 && Number.isFinite(scale))
    const data = await page.pdf({
      width: w / 1440 + 'in',
      height: h / 1440 + 'in',
      printBackground: true,
      scale,
      margin: { top: 0, left: 0, bottom: 0, right: 0 },
    })
    jobs.push({ w, h, scale, pages: (await PDFDocument.load(data)).getPageCount() })
    return data
  }
  await page.exposeFunction('singlePdf', async (_, w, h, _path, scale) => {
    bytes = await print(w, h, scale)
    return { ok: true, path: 'output.pdf' }
  })
  await page.exposeFunction('bufferPdf', async (w, h, scale) => ({
    ok: true,
    base64: (await print(w, h, scale)).toString('base64'),
  }))
  await page.exposeFunction('mergePdf', async (_, parts) => {
    const pdf = await PDFDocument.create()
    for (const b64 of parts) {
      const part = await PDFDocument.load(Buffer.from(b64, 'base64'))
      for (const p of await pdf.copyPages(part, part.getPageIndices())) pdf.addPage(p)
    }
    bytes = Buffer.from(await pdf.save())
    return { ok: true, path: 'output.pdf' }
  })
  const blocks = await page.evaluate(() => {
    const root = document.querySelector('.doc-page[contenteditable="true"]')
    const blocks = []
    root.editor.state.doc.forEach((node, pos, index) => {
      if (node.isTextblock && node.attrs.blockRevision?.kind !== 'del')
        blocks.push({ index, text: node.textContent })
    })
    Object.assign(window.desktop, {
      captureWindow: async () => null,
      collectPrintGarbage: async () => {},
      exportPdf: window.singlePdf,
      printPdfBuffer: window.bufferPdf,
      saveMergedPdf: window.mergePdf,
    })
    window.__openPagePreview()
    return blocks
  })
  await page.locator('.pv-page').first().waitFor()
  const preview = await page.evaluate(async () => {
    await document.fonts.ready
    const read = () =>
      Array.from(document.querySelectorAll('.pv-page'), (el) => [
        parseFloat(el.style.width),
        parseFloat(el.style.height),
      ])
    let last = '',
      stable = 0
    for (let i = 0; i < 150; i++) {
      await new Promise((r) => setTimeout(r, 100))
      const snap = JSON.stringify(read())
      stable = snap === last ? stable + 1 : 0
      last = snap
      if (stable >= 6 && snap !== '[]') break
    }
    if (stable < 6) throw Error('Unstable pagination')
    const images = Array.from(document.querySelectorAll('.pv-page img'))
    const states = await Promise.allSettled(images.map((img) => img.decode()))
    return { sizes: read(), imageErrors: states.filter((x) => x.status === 'rejected').length }
  })
  const t = performance.now()
  const ok = await page.evaluate(() => window.__exportPdf('output.pdf'))
  assert(ok && bytes?.length, 'exportPdf did not return a PDF')
  const exportMs = performance.now() - t
  output(side + '.pdf', bytes)
  return { bytes, preview, blocks, jobs, exportMs }
}

async function pixels(name) {
  const im = await loadImage(path.join(out, name))
  const ctx = createCanvas(im.width, im.height).getContext('2d')
  ctx.drawImage(im, 0, 0)
  return ctx.getImageData(0, 0, im.width, im.height)
}

async function compare(local, up) {
  const pages = []
  for (let i = 0; i < Math.max(local.length, up.length); i++) {
    const a = local[i],
      b = up[i]
    if (!a || !b) {
      pages.push({ page: i + 1, absent: !a ? 'local' : 'upstream' })
      continue
    }
    const one = await pixels(a.png),
      two = await pixels(b.png)
    const record = {
      page: i + 1,
      samePaper: a.width === b.width && a.height === b.height,
      sameTextSequence: normal(a.text) === normal(b.text),
      links: [a.links, b.links],
    }
    if (one.width === two.width && one.height === two.height) {
      let delta = 0
      for (let j = 0; j < one.data.length; j += 4) {
        if (
          one.data[j] !== two.data[j] ||
          one.data[j + 1] !== two.data[j + 1] ||
          one.data[j + 2] !== two.data[j + 2]
        )
          delta++
      }
      record.differentPixels = delta
      record.totalPixels = one.width * one.height
    }
    pages.push(record)
  }
  return pages
}
async function verify(side, { bytes, preview, blocks, jobs, exportMs }) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const pdf = await getDocument({
    data: Uint8Array.from(bytes),
    isEvalSupported: false,
    useSystemFonts: true,
  }).promise
  const pages = [],
    alerts = []
  if (pdf.numPages !== preview.sizes.length) alerts.push('Printed page count differs from preview')
  if (preview.imageErrors) alerts.push('Preview image decode failed')
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      const p = await pdf.getPage(n)
      const { width, height } = p.getViewport({ scale: 1 })
      const expected = preview.sizes[n - 1]
      if (
        !expected ||
        Math.abs(width - expected[0] * 0.75) > 2 ||
        Math.abs(height - expected[1] * 0.75) > 2
      )
        alerts.push('Page size mismatch ' + n)
      const links = (await p.getAnnotations()).filter((x) => x.subtype === 'Link').length
      const items = (await p.getTextContent()).items.filter((x) => x.str?.trim())
      const edge = items.filter(
        ({ transform: [a, b, c, d, x, y], width: w }) =>
          x < -2 ||
          y < -2 ||
          x > width + 2 ||
          y > height + 2 ||
          (a > 0 && !b && !c && d > 0 && x + w > width + 2),
      )
      if (edge.length) alerts.push('Text bounds cross sheet edge ' + n)
      const text = items.map((x) => x.str).join('')
      pages.push({ n, width, height, links, edge: edge.map((x) => x.str), text })
    }
  } finally {
    await pdf.destroy()
  }
  const text = normal(pages.map((p) => p.text).join(''))
  const missing = blocks.filter((b) => normal(b.text).length >= 4 && !text.includes(normal(b.text)))
  if (missing.length)
    alerts.push(
      'Paragraphs with no exact extracted match, inspect field/line breaks and truncation',
    )
  const prefix = side + '-page'
  execFileSync('pdftoppm', ['-png', '-r', '96', side + '.pdf', prefix], {
    cwd: out,
    windowsHide: true,
  })
  const pngs = fs
    .readdirSync(out)
    .filter((x) => x.startsWith(prefix + '-') && x.endsWith('.png'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  assert.equal(pngs.length, pages.length)
  for (const [i, name] of pngs.entries()) {
    const { data } = await pixels(name)
    let ink = 0
    for (let j = 0; j < data.length; j += 4)
      if (Math.min(data[j], data[j + 1], data[j + 2]) < 235) ink++
    if (!ink) alerts.push('Blank sheet ' + (i + 1))
    Object.assign(pages[i], { png: name, ink })
  }
  return { side, pdfSha: sha(bytes), exportMs, preview, jobs, pages, missing, alerts }
}

async function main() {
  assert(input && /\.docx$/i.test(input), 'Supply a synthetic DOCX')
  const bytes = fs.readFileSync(input)
  const html = fs
    .readFileSync('src/renderer/src/components/word/index.html', 'utf8')
    .replace('</head>', '<link rel="stylesheet" href="./main.css"></head>')
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = {
    inputSha: sha(bytes),
    browser: browser.version(),
    mode: 'renderer + Chromium print adapter; no native IPC, no link postprocessing',
  }
  console.log('Evidence', out)
  let nativePages
  try {
    for (const local of process.argv.includes('--upstream') ? [true, false] : [true]) {
      const side = local ? 'local' : 'upstream'
      const files = local ? await localFiles(Buffer.from(html)) : (await build()).files
      let receipt
      await render(browser, files, local, bytes, 'pdf', {
        ready: '.doc-page[contenteditable=true]',
        inspect: async (page) => {
          receipt = await exportDoc(page, side)
        },
      })
      const result = await verify(side, receipt)
      save(side, result)
      if (local) nativePages = result.pages
      else report.compare = await compare(nativePages, result.pages)
      report[side] = {
        jsSha: sha(files['main.js']),
        pdfSha: result.pdfSha,
        pages: result.pages.length,
        alerts: result.alerts,
        missingBlocks: result.missing.map((b) => b.index),
      }
      console.log(side, report[side])
    }
    assert.equal(sha(fs.readFileSync(input)), report.inputSha)
    save('pdf-report', report)
    if (report.local.alerts.length || report.upstream?.alerts.length) process.exitCode = 2
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
