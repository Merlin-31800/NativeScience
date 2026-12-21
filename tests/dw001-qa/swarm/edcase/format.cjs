'use strict'
const fs = require('node:fs'),
  assert = require('node:assert/strict')
const source = require.resolve('./run.cjs'),
  driver = fs.readFileSync(source, 'utf8')
assert.equal(
  require('node:crypto').createHash('sha256').update(driver).digest('hex'),
  'e52bfaadfac83b5f78cec7de62a623273c9d549a42acca6ded522eecd86d1770',
)
const paragraphs = Array.from(
  { length: 96 },
  (_, i) =>
    '<p>' +
    (i === 0 ? '<strong>PhaseAlpha112</strong>' : 'PrivateBody' + (i + 1)) +
    '</p>',
)
const steps = [
  {
    name: 'docx_create',
    args: {
      draft: true,
      content: '<h1>PrivateHeading</h1>' + paragraphs.join(''),
    },
  },
  {
    name: 'docx_read_blocks',
    args: {
      startBlockIndex: 0,
      endBlockIndex: 96,
      includeFormatting: true,
      fields: ['font', 'paragraph'],
    },
  },
  {
    name: 'docx_insert_content',
    args: { afterBlockIndex: 96, html: '<p>PhaseBeta294</p>' },
  },
]
function validate(receipts, main, sent, issued, dir) {
  const fs = require('node:fs'),
    path = require('node:path')
  assert.deepEqual(sent[0].anchor, [null, null])
  const read = main.filter(
    (e) =>
      e.event === 'mcp' &&
      e.command === 'native_draft' &&
      e.toolCallId === issued[1].toolCallId,
  )
  assert.equal(
    read.length,
    1,
    'Missing authorized native formatting call, model received ' +
      receipts[1].output.slice(0, 100),
  )
  assert.equal(read[0].sessionId, sent[0].sid)
  const result = main.find(
    (e) => e.event === 'mcp-result' && e.transport === read[0].transport,
  )
  assert(result?.ok && result.mutated === false)
  assert.deepEqual(
    fs.readFileSync(path.join(dir, 'post-read.docx')),
    fs.readFileSync(path.join(dir, 'version-1.docx')),
  )
  assert.equal(JSON.parse(receipts[0].output).blocks, 97)

  const raw = receipts[1].output
  assert(
    !/PrivateBody|PrivateHeading|PhaseAlpha112|PhaseBeta294|<p>|<h1>/.test(raw),
  )
  const data = JSON.parse(raw)
  assert.equal(data.status, 'read')
  assert.equal(data.blocks, 97)
  assert(Array.isArray(data.formatting.rows))
  assert.equal(data.formatting.offset, 0)
  assert.equal(data.formatting.nextOffset, null)
  assert.equal(data.formatting.rows.length, 97)
  const fontKeys = new Set(
    'fontSizePt eastAsia latin bold italic underline strike baseline charSpacingTwips charScalePct color highlight rtl'.split(
      ' ',
    ),
  )
  const paragraphKeys = new Set(
    'align lineRule lineSpacing lineRawTwips spaceBeforeTwips spaceAfterTwips indentLeftTwips indentRightTwips indentFirstLineTwips indentLeftChars indentRightChars indentFirstLineChars indentHangingChars keepLines keepNext widowControl pageBreakBefore bidi contextualSpacing spaceBeforeAuto spaceAfterAuto'.split(
      ' ',
    ),
  )
  for (const [i, row] of data.formatting.rows.entries()) {
    assert.deepEqual(Object.keys(row).sort(), [
      'blockIndex',
      'font',
      'paragraph',
    ])
    assert.equal(row.blockIndex, i)
    for (const [name, keys] of [
      ['font', fontKeys],
      ['paragraph', paragraphKeys],
    ]) {
      assert(
        row[name] && typeof row[name] === 'object' && !Array.isArray(row[name]),
      )
      for (const [key, value] of Object.entries(row[name])) {
        assert(keys.has(key), key)
        assert(['string', 'number', 'boolean'].includes(typeof value))
      }
    }
  }
  assert.equal(data.formatting.rows[1].font.bold, true)
  assert.notEqual(data.formatting.rows[2].font.bold, true)
  assert(data.formatting.rows.some((row) => Object.keys(row.paragraph).length))
  assert.deepEqual(JSON.parse(result.output).formatting, data.formatting)
  return data.formatting
}
const src =
  driver
    .slice(0, driver.indexOf('const steps ='))
    .replace(
      'if (index === 1 && awaiting)',
      "if (index===2 && awaiting)fs.copyFileSync(filePath,path.join(dir,'post-read.docx'),fs.constants.COPYFILE_EXCL);if (index === 1 && awaiting)",
    ) +
  driver
    .slice(driver.indexOf('async function cold('))
    .replace(
      '请写一篇模拟研究，先保存初稿，再补一段结果。',
      '请生成一篇含 97 块文字的研究稿，不选取正文，读取所有块的字体及段落格式，再写入末段。',
    )
    .replace(
      'const payloads = receipts.map',
      'const formatting=validate(receipts,main,sent,issued,dir);const payloads = receipts.map',
    )
    .replace("['created', 'applied']", "['created','read','applied']")
    .replace('payloads[1].blocks, 3', 'payloads[2].blocks, 98')
    .replace(
      "e.command === 'native_draft'",
      "e.command === 'native_draft' && e.toolCallId === issued[2].toolCallId",
    )
    .replace('live[0].toolCallId, issued[1]', 'live[0].toolCallId, issued[2]')
    .replace(
      "assert(xml.includes('PhaseAlpha112'))",
      "assert(xml.includes('PhaseAlpha112')&&xml.includes('PrivateHeading')&&xml.includes('PrivateBody96'));assert.equal((xml.match(/PrivateBody/g)||[]).length,95)",
    )
    .replace(
      'const start = Date.parse(issued[n - 1].at)',
      'const start = Date.parse(issued[n===1?0:2].at)',
    )
    .replace('const report = {', 'const report = {formatting,')
    .replace("'report.json'", "'format-report.json'")
    .replace("process.argv[2] || 'both'", "process.argv[2] || 'auto'")
require('node:vm').compileFunction(
  src,
  ['require', '__dirname', 'steps', 'validate'],
  { filename: source },
)(require, __dirname, steps, validate)
