// Run from the repository root with node tests/dw001-qa/swarm/onefloat/run.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { createCanvas, loadImage } = require('@napi-rs/canvas')
const { localFiles, render, out } = require('../vtable/run.cjs')

// A4 with one-inch margins leaves ~602px of text. One drawing lies wholly
// beyond the column and the other straddles its right edge. Both fit the page.
const cases = [
  { wrap: 'behind', x: 610, behind: 1 },
  { wrap: 'front', x: 575, behind: 0 },
]
async function fixture() {
  const zip = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/layout/inputs/wrap.docx'))
  const name = 'word/document.xml'
  const xml = await zip.file(name).async('string')
  let index = 0
  const anchored = xml.replace(/<wp:inline>([\s\S]*?)<\/wp:inline>/g, (_, body) => {
    const { x, behind } = cases[index++]
    return (
      `<wp:anchor simplePos="0" relativeHeight="${index}" behindDoc="${behind}" locked="0" layoutInCell="1" allowOverlap="1">` +
      '<wp:simplePos x="0" y="0"/>' +
      `<wp:positionH relativeFrom="column"><wp:posOffset>${x * 9525}</wp:posOffset></wp:positionH>` +
      '<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
      body.replace('<wp:docPr', '<wp:wrapNone/><wp:docPr') +
      '</wp:anchor>'
    )
  })
  assert.equal(index, cases.length)
  zip.file(name, anchored)
  const marker = createCanvas(64, 32)
  const ctx = marker.getContext('2d')
  ctx.fillStyle = '#e12244'
  ctx.fillRect(0, 0, 64, 32)
  zip.file('word/media/marker.png', marker.toBuffer('image/png'))
  return zip.generateAsync({ type: 'nodebuffer' })
}

async function check(page, root, stage) {
  for (const { wrap, x } of cases) {
    const image = page.locator(`${root} .img-wrap-${wrap} > .doc-img-wrap > img`)
    await image.waitFor({ state: 'attached' })
    const box = await image.evaluate(async (img) => {
      await img.decode()
      const wrap = img.closest('.doc-img-wrap')
      if (wrap.offsetParent !== img.closest('.doc-img-float')) throw Error('Unexpected anchor')
      return [wrap.offsetLeft, img.offsetWidth, img.offsetHeight]
    })
    assert.deepEqual(box, [x, 64, 32], `${stage} ${wrap} extent`)
    // Verify actual paint, including the negative z-index behind-text layer.
    const png = await image.screenshot({ path: path.join(out, `${stage}-${wrap}.png`) })
    const painted = await loadImage(png)
    const ctx = createCanvas(painted.width, painted.height).getContext('2d')
    ctx.drawImage(painted, 0, 0)
    for (const px of [3, painted.width - 4]) {
      const [r, g, b] = ctx.getImageData(px, Math.floor(painted.height / 2), 1, 1).data
      assert(r > 190 && g < 80 && b < 100, `${stage} ${wrap} missing ink at ${px}`)
    }
    console.log(stage, wrap, box)
  }
}

async function run() {
  console.log(out)
  const html = fs.readFileSync('src/renderer/src/components/word/index.html', 'utf8')
  const files = await localFiles(
    Buffer.from(html.replace('</head>', '<link rel="stylesheet" href="./main.css"></head>')),
  )
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    await render(browser, files, true, await fixture(), 'margin', {
      ready: '.doc-page[contenteditable=true]',
      async inspect(page) {
        await check(page, '.doc-page[contenteditable=true]', 'editor')
        await page.evaluate(() => window.__openPagePreview())
        await page.locator('.pv-page').first().waitFor()
        await check(page, '.pv-page', 'preview')
      },
    })
  } finally {
    await browser.close()
  }
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
