const { createDriver } = require('../updesk/run.cjs')
const { buildBlankDocx } = require('../../../../src/packages/docx-engine/blank.ts')
const { seed, prompt, ops } = require('./fixture.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
;(async () => {
  const d = await createDriver()
  try {
    const before = await seed(await buildBlankDocx())
    console.log(d.dir)
    fs.writeFileSync(path.join(d.dir, 'seed.docx'), before)
    const info = await d.run({ name: 'apply_ops', before, prompt, args: { ops } })
    console.log(info.out, info.input, info.reopenedBody, info.receiptMs)
    assert.equal(info.reopenedBody.replace(/\n/g, ''), '见图2图1图2所在页1数据来源[1]附录')
  } finally {
    await d.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
