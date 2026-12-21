// Run after electron-vite build, from the repo root. Synthetic files only.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { buildSync } = require('esbuild')
const { chromium } = require('playwright')
const { compileFunction } = require('node:vm')

const bundle = (file, globalName) =>
  buildSync({
    entryPoints: [file],
    write: false,
    bundle: true,
    globalName,
    format: globalName ? 'iife' : 'cjs',
  }).outputFiles[0].text

async function run() {
  const target = {}
  compileFunction(bundle('src/shared/wordPdfLayout.ts'), ['module'])(target)
  const { projectLayout, emptyLayout } = target.exports
  const safe = { ...emptyLayout(), checkedPages: 3, possibleBlankBody: [2] }
  assert.deepEqual(projectLayout({ ...safe, content: 'secret' }, 4), safe)
  for (const candidate of [[2, 1], [4], [0], [2, 2], ['secret'], [{}], [null], undefined, [1.5]]) {
    assert.deepEqual(projectLayout({ ...safe, possibleMissingImage: candidate }, 4), emptyLayout())
  }
  assert.deepEqual(projectLayout({ ...safe, checkedPages: 201 }, 201), emptyLayout())
  assert.deepEqual(projectLayout(safe, 2), emptyLayout())
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ offline: true })
    await page.addScriptTag({ content: bundle('src/renderer/src/wordPdfLayout.ts', 'probe') })
    const report = await page.evaluate(() => {
      const sheet = (body, notes = '') =>
        '<div class="pv-page"><div class="pv-sheet"><div class="page-hf">PrivateHeader</div><div class="pv-clip">' +
        body +
        '</div>' +
        notes +
        '</div><div class="pv-pageno">1</div></div>'
      document.body.innerHTML =
        '<style>.pv-page{width:260px;height:200px;overflow:hidden;content-visibility:auto}.pv-sheet{padding:24px}.pv-clip{overflow:hidden;height:72px;position:relative}.page-hf{width:999px}</style>' +
        sheet('Private sentence') +
        sheet(
          '<div style="visibility:hidden">Hidden</div><p style="position:absolute;top:150px;width:800px">Next page</p>',
        ) +
        sheet('<svg width="230" height="25"></svg>') +
        sheet('<svg width="300" height="25"></svg>') +
        sheet('<img width="20" height="30" alt="Secret">') +
        sheet('', '<div class="pv-footnotes">Private note</div>') +
        sheet('<div style="white-space:nowrap">' + 'A'.repeat(50) + '</div>') +
        sheet('<i></i>'.repeat(26000))
      return probe.inspectWordPreview([...document.querySelectorAll('.pv-page')])
    })
    assert.deepEqual(report, {
      checkedPages: 7,
      possibleBlankBody: [2],
      possiblePaperOverflow: [4, 7],
      possibleMissingImage: [5],
    })
    console.log('Synthetic preview:', report)
  } finally {
    await browser.close()
  }
  const log = execFileSync(process.execPath, [require.resolve('../onepdf/run.cjs')], {
    encoding: 'utf8',
  })
  const line = log.split(/\r?\n/).find((s) => /^\d+ \{/.test(s))
  assert(line)
  const receipt = JSON.parse(line.slice(line.indexOf('{')))
  assert.deepEqual(receipt, {
    outputPath: 'print.pdf',
    bytes: receipt.bytes,
    pages: 2,
    layout: { ...emptyLayout(), checkedPages: 2 },
  })
  console.log(log)
}
run().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
