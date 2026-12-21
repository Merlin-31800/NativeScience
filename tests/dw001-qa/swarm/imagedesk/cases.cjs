// Inject only the HTTP response, never the tool result. No external provider.
const assert = require('node:assert/strict')

module.exports = [
  {
    name: 'image_search',
    prompt: '搜索一张蓝鲸图片，返回图片标题和尺寸，不插入文档。',
    args: { query: '蓝鲸 & snow+ice', maxResults: 1 },
    // Local approval UI needs a *different* proposal. Verify the effective
    // search terms sent to the provider are identical to the upstream input.
    proposal: { query: 'private draft', maxResults: 1 },
    images: [
      { title: 'Blue whale', image: 'https://fixture.invalid/whale.png', width: 640, height: 480 },
    ],
    async verify({ before, after, output, side }) {
      assert(Buffer.isBuffer(before) && before.length > 0)
      assert.deepEqual(after, before, 'image_search wrote to the input document')
      assert.equal(
        output,
        '1. Blue whale [640x480]\n   https://fixture.invalid/whale.png' +
          (side === 'local' ? '\n[Note: user modified the tool input during approval]' : ''),
      )
    },
  },
]
