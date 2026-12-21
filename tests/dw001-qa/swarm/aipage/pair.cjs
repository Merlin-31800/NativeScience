// Run the same sequence through the pinned renderer. Each input is the preceding saved DOCX.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const JSZip = require('jszip')
const { seed, cases } = require('./cases.cjs')
const { createDriver } = require('../updesk/run.cjs')
async function main() {
  const dir = path.resolve(process.argv[2])
  const driver = await createDriver()
  try {
    let before = await seed()
    const rows = []
    for (const [i, c] of cases.entries()) {
      assert.deepEqual(before, fs.readFileSync(path.join(dir, 'in-' + i + '.docx')))
      const { after, output, out, visibleMs, input } = await driver.run({ ...c, before })
      const local = await JSZip.loadAsync(fs.readFileSync(path.join(dir, 'out-' + i + '.docx')))
      const up = await JSZip.loadAsync(after)
      const diff = []
      for (const f of new Set([...Object.keys(local.files), ...Object.keys(up.files)])) {
        if (f.endsWith('/')) continue
        if (
          !local.file(f) ||
          !up.file(f) ||
          !(await local.file(f).async('nodebuffer')).equals(await up.file(f).async('nodebuffer'))
        )
          diff.push(f)
      }
      let status = diff.length ? 'different' : 'equal'
      if (i === 3 && diff.length === 1 && diff[0] === 'word/footer1.xml') {
        const a = await local.file(diff[0]).async('string')
        const b = await up.file(diff[0]).async('string')
        const prefix =
          ' NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>'
        if (a.replace(prefix + '1</w:t>', prefix + '2</w:t>') === b)
          status = 'different-numPages-cache'
      }
      rows.push({ name: c.name, out, output, visibleMs, input, diff, status })
      console.log(c.name, out, diff)
      fs.writeFileSync(path.join(dir, 'up.json'), JSON.stringify(rows, null, 2))
      before = fs.readFileSync(path.join(dir, 'out-' + i + '.docx'))
    }
    console.log(rows.map((r) => r.status))
    assert(
      rows.every((r) => r.status !== 'different'),
      'unexpected DOCX part differences',
    )
    if (process.env.DW_STRICT === '1') assert(rows.every((r) => r.status === 'equal'))
  } finally {
    await driver.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
