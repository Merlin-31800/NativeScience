// Each scenario starts with the same synthetic left / bold middle / right package.
// A closed-document count is deliberately reported separately from the editor response.
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
const docPath = 'word/document.xml'
const tags = (n, local) => Array.from(n.getElementsByTagName('w:' + local))
const xml = async (zip) => zip.file(docPath).async('string')
const parse = (raw) => new DOMParser().parseFromString(raw, 'application/xml')
const open = (bytes) => JSZip.loadAsync(bytes, { checkCRC32: true })

// Place the list and table before the final paragraph: no artificial table-exit block.
async function withListAndTable(bytes) {
  const zip = await open(bytes)
  const content = await xml(zip)
  const numbering = parse(await zip.file('word/numbering.xml').async('string'))
  assert(tags(numbering, 'num').some((n) => n.getAttribute('w:numId') === '2'))
  const list =
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr>' +
    '<w:r><w:t>one</w:t></w:r></w:p>'
  const cells = ['red', 'blue']
    .map(
      (s) =>
        '<w:tc><w:tcPr><w:tcW w:w="1800" w:type="dxa"/></w:tcPr>' +
        '<w:p><w:r><w:t>' +
        s +
        '</w:t></w:r></w:p></w:tc>',
    )
    .join('')
  const table =
    '<w:tbl><w:tblPr><w:tblW w:w="3600" w:type="dxa"/></w:tblPr>' +
    '<w:tblGrid><w:gridCol w:w="1800"/><w:gridCol w:w="1800"/></w:tblGrid>' +
    '<w:tr>' +
    cells +
    '</w:tr></w:tbl>'
  const third = Array.from(content.matchAll(/<w:p(?=[\s>])/g))
  assert.equal(third.length, 3)
  const i = third[2].index
  zip.file(docPath, content.slice(0, i) + list + table + content.slice(i))
  return zip.generateAsync({ type: 'nodebuffer' })
}

function readResult({ before, after, output, side }, blocks, check) {
  assert.deepEqual(after, before, 'read changed the input package')
  assert.equal(typeof output, 'string')
  if (side === 'local' && output.trimStart().startsWith('{')) {
    assert.deepEqual(JSON.parse(output), { blocks, status: 'read' })
    return { detail: false, scope: 'closed-count-only', blocks }
  }
  check(output)
  return { detail: true, scope: 'editor-content' }
}

async function verifyFont({ before, after, output, side }) {
  assert.equal(typeof output, 'string')
  if (!(side === 'local' && output === 'applied'))
    assert.match(
      output,
      /(?:已更新 1 个块的文字样式|1 block\b.*(?:font|text)|(?:font|text).*1 block\b)/i,
    )
  const [a, b] = await Promise.all([open(before), open(after)])
  const docs = await Promise.all([xml(a), xml(b)])
  const [original, saved] = docs.map((s) => tags(parse(s), 'p'))
  for (const ps of [original, saved]) {
    assert.deepEqual(
      ps.map((n) => n.textContent),
      ['left', 'middle', 'right'],
    )
    assert.equal(tags(ps[1], 'r').length, 1)
    const bold = tags(ps[1], 'b')
    assert.equal(bold.length, 1)
    assert(!['0', 'false', 'off'].includes(bold[0].getAttribute('w:val')))
  }
  const sizes = (p) => tags(p, 'sz').map((n) => n.getAttribute('w:val'))
  assert.notDeepEqual(sizes(original[1]), ['32'])
  assert.deepEqual(sizes(saved[1]), ['32'])
  for (const i of [0, 2])
    assert.equal(String(saved[i]), String(original[i]), 'adjacent paragraph changed')
  assert.equal(
    docs[1].replace(/<w:sz(?:Cs)? w:val="32"\/>/g, ''),
    docs[0],
    'unexpected change outside direct font size',
  )
  const parts = (zip) =>
    Object.keys(zip.files)
      .filter((k) => !zip.files[k].dir)
      .sort()
  assert.deepEqual(parts(b), parts(a))
  for (const key of parts(a)) {
    if (key === docPath) continue
    const source = await a.file(key).async('nodebuffer')
    const target = await b.file(key).async('nodebuffer')
    assert.deepEqual(target, source, key + ' was rewritten')
  }
}

module.exports = [
  {
    name: 'get_document_context',
    prompt: '列出文档的块索引、列表、表格和统计，只读，不修改。',
    args: {},
    seed: withListAndTable,
    verify: (data) =>
      readResult(data, 5, (text) => {
        assert.match(text, /The document has 5 blocks,/)
        assert.match(
          text,
          /^0\|p\|left\n1\|p\|middle\n2\|li\|one\n3\|table\|redblue\n4\|p\|right$/m,
        )
        assert.match(
          text,
          /^Full-text stats: words 7, characters \(no spaces\) 25, characters \(with spaces\) 30$/m,
        )
      }),
  },
  {
    name: 'read_blocks',
    prompt: '只读取第 2 段（块索引 1）的正文和原有加粗标签，不要读取邻段或修改。',
    args: { startBlockIndex: 1, endBlockIndex: 1 },
    verify: (data) =>
      readResult(data, 3, (text) => assert.equal(text, '<p><strong>middle</strong></p>')),
  },
  {
    name: 'apply_ops',
    prompt: '只将第 2 段（块索引 1）字号设为 16 磅，保留加粗，其他段落和正文不变。',
    args: {
      ops: [{ op: 'setFont', target: { blockIndexes: [1] }, fontSize: 16 }],
    },
    verify: verifyFont,
  },
]
