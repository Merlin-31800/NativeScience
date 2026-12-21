'use strict'
// Run from the integration root before rebuilding, on an isolated synthetic output only.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { reopen, sha } = require('../wpflow/drivers.cjs')
async function main() {
  const root = fs.realpathSync(process.argv[2])
  assert.match(path.basename(root), /^dw001-loopback-[a-zA-Z0-9_-]+$/)
  const input = path.join(root, 'workspace', '终稿.docx')
  const bytes = fs.readFileSync(input)
  const cold = await reopen(
    { dir: root, after: sha(bytes) },
    bytes,
    async function () {
      const w = window.__aidocs
      await document.fonts.ready
      await new Promise((r) => setTimeout(r, 1400))
      const doc = w.editor.state.doc
      const counts = {}
      const levels = []
      doc.forEach((n, p, i) => {
        const name = n.attrs.blockType || n.type.name
        counts[name] = (counts[name] || 0) + 1
        if (name === 'docHeading') levels.push([i, n.attrs.level])
      })
      return {
        counts,
        levels,
        dirty: w.hasUnsavedChanges(),
        images: Array.from(
          document.querySelectorAll('.ProseMirror img'),
          (img) => ({
            decoded: img.naturalWidth > 0,
            width: img.clientWidth,
            height: img.clientHeight,
          }),
        ),
      }
    },
  )
  fs.writeFileSync(
    path.join(cold.dir, 'manuscript.json'),
    JSON.stringify(cold, null, 2),
    { flag: 'wx' },
  )
  assert.equal(sha(fs.readFileSync(input)), sha(bytes))
  assert.equal(cold.probe.dirty, false)
  console.log(cold.dir, sha(bytes), cold.probe.counts, cold.probe.images)
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
