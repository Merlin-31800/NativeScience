// Run from repository root after electron-vite build. Synthetic data only.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { buildSync } = require('esbuild')
fs.mkdirSync('.tmp', { recursive: true })
const root = fs.mkdtempSync(path.resolve('.tmp/edpdf-'))
const outfile = path.resolve('out/main/' + path.basename(root) + '.cjs')
console.log(root)
buildSync({
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  tsconfig: 'tsconfig.node.json',
  entryPoints: [path.join(__dirname, 'driver.cjs')],
  outfile,
})
execFileSync(
  require('electron'),
  [outfile, root, '--user-data-dir=' + path.join(root, 'profile')],
  {
    windowsHide: true,
    stdio: 'inherit',
    timeout: 95000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
  },
)
;(async () => {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const doc = await getDocument({
    data: Uint8Array.from(fs.readFileSync(path.join(root, 'print.pdf'))),
  }).promise
  assert.equal(doc.numPages, 2)
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const text = (await page.getTextContent()).items.map((item) => item.str).join('')
    console.log(n, text)
    assert(!text.includes('USER_UNSAVED'))
    assert(text.includes('PaperMarker' + n))
    assert(!text.includes('PaperMarker' + (3 - n)))
  }
  await doc.destroy()
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
