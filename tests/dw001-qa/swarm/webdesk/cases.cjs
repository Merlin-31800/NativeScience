const assert = require('node:assert/strict')
const { args } = require('./fixture.cjs')
module.exports = [
  {
    name: 'web_search',
    prompt: '只搜索“蓝鲸 A+B & C”，只列两条结果的标题和链接，不改文档。',
    args,
    verify: async ({ before, after, output, side }) => {
      assert(Buffer.isBuffer(before) && before.length > 0 && Buffer.isBuffer(after))
      assert.deepEqual(after, before)
      assert(['local', 'up'].includes(side))
      // No snippet is supplied by the pinned DuckDuckGo keyless backend.
      const note = side === 'local' ? /\n\[Note: user modified the tool input during approval\]$/ : /$/
      assert.equal(
        output.replace(note, '').trim(),
        "1. Whale & Sea\n   https://fixture.invalid/1\n   \n2. Ocean 'Lab'\n   https://fixture.invalid/2",
      )
    },
  },
]
