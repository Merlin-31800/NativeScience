// Synthetic tracked changes. Seed each scenario from a fresh left / middle / right document.
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')

const main = 'word/document.xml'
const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const date = '2026-12-01T12:34:56Z'

function revision(kind, id, author, text) {
  const tag = kind === 'ins' ? 't' : 'delText'
  return (
    '<w:' +
    kind +
    ' w:id="' +
    id +
    '" w:author="' +
    author +
    '" w:date="' +
    date +
    '"><w:r><w:' +
    tag +
    '>' +
    text +
    '</w:' +
    tag +
    '></w:r></w:' +
    kind +
    '>'
  )
}

const insertA = revision('ins', 21, 'Alice', 'Alpha')
const insertB = revision('ins', 22, 'Bob', 'Beta')
const elsewhereA = revision('ins', 23, 'Alice', 'Gamma')
const deleteB = revision('del', 24, 'Bob', 'Delta')
const noteB = revision('del', 25, 'Bob', 'FootnoteDelta')
const headerB = revision('ins', 26, 'Bob', 'HeaderBeta')
const read = (zip, part) => zip.file(part).async('string')
const nodes = (doc, tag) => Array.from(doc.getElementsByTagNameNS(ns, tag))
const parse = (xml) => new DOMParser().parseFromString(xml, 'application/xml')
const text = (p) =>
  nodes(p, 't')
    .map((t) => t.textContent)
    .join('')

async function attach(zip, type, name, content) {
  const override =
    '<Override PartName="/word/' +
    name +
    '" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
    type +
    '+xml"/>'
  const link =
    '<Relationship Id="rRevisionFixture" Type="' + rel + '/' + type + '" Target="' + name + '"/>'
  for (const [path, end, entry] of [
    ['[Content_Types].xml', '</Types>', override],
    ['word/_rels/document.xml.rels', '</Relationships>', link],
  ]) {
    const xml = await read(zip, path)
    assert(xml.includes(end))
    zip.file(path, xml.replace(end, entry + end))
  }
  zip.file('word/' + name, content)
}

function seed(action) {
  return async (bytes) => {
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
    let xml = await read(zip, main)
    const suffix = [
      '',
      insertA + (action === 'accept' ? insertB : action === 'reject' ? deleteB : ''),
      action === 'accept'
        ? elsewhereA
        : action === 'reject'
          ? '<w:r><w:footnoteReference w:id="1"/></w:r>'
          : '',
    ]
    assert.deepEqual(nodes(parse(xml), 'p').map(text), ['left', 'middle', 'right'])
    let i = 0
    xml = xml.replace(/<\/w:p>/g, (end) => suffix[i++] + end)
    assert.equal(i, 3)
    if (action === 'read') {
      const ref =
        '<w:headerReference xmlns:r="' + rel + '" w:type="default" r:id="rRevisionFixture"/>'
      xml = xml.replace(/<w:sectPr\b[^>]*>/, (tag) =>
        tag.endsWith('/>') ? tag.slice(0, -2) + '>' + ref + '</w:sectPr>' : tag + ref,
      )
      assert(xml.includes(ref))
      await attach(
        zip,
        'header',
        'header1.xml',
        '<w:hdr xmlns:w="' + ns + '"><w:p>' + headerB + '</w:p></w:hdr>',
      )
    } else if (action === 'reject') {
      const notes =
        '<w:footnotes xmlns:w="' +
        ns +
        '">' +
        '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
        '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
        '<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r>' +
        noteB +
        '</w:p></w:footnote></w:footnotes>'
      await attach(zip, 'footnotes', 'footnotes.xml', notes)
    }
    zip.file(main, xml)
    zip.forEach((_, file) => {
      file.date = new Date(date)
    })
    return zip.generateAsync({ type: 'nodebuffer' })
  }
}

function revisions(doc, kind) {
  return nodes(doc, kind).map((t) => [
    t.getAttributeNS(ns, 'author'),
    t.textContent,
    t.getAttributeNS(ns, 'date'),
  ])
}

async function unchanged({ before, after, output, side }) {
  assert.deepEqual(after, before)
  if (side === 'local' && output.startsWith('{')) {
    // The storage-only route is authorized for counts, never revision details.
    assert.deepEqual(JSON.parse(output), { body: 1, stories: 1 })
    return
  }
  assert.match(output, /^Tracked revisions \(2 pending;/)
  assert.match(output, /- r1 \| block 1 \| inserted by Alice on 2026-12-01: "Alpha"/)
  assert.match(output, /- r2 \| in header \| inserted by Bob on 2026-12-01: "HeaderBeta"/)
}

function decision(action) {
  const accept = action === 'accept'
  return async ({ before, after, output, side }) => {
    if (side !== 'local' || output !== 'applied') {
      assert.match(
        output,
        accept
          ? /^Accepted 1 tracked change\(s\) \(r1\)\. Still 2 pending:/
          : /^Rejected 1 tracked change\(s\) \(r2\)\. Still 2 pending:/,
      )
    }
    const [old, zip] = await Promise.all(
      [before, after].map((b) => JSZip.loadAsync(b, { checkCRC32: true })),
    )
    const doc = parse(await read(zip, main))
    assert.deepEqual(
      nodes(doc, 'p').map(text),
      accept ? ['left', 'middleAlphaBeta', 'rightGamma'] : ['left', 'middleAlphaDelta', 'right'],
    )
    assert.deepEqual(
      nodes(doc, 'ins').map((x) => x.getAttributeNS(ns, 'id')),
      accept ? ['22', '23'] : ['21'],
    )
    assert.deepEqual(
      revisions(doc, 'ins'),
      accept
        ? [
            ['Bob', 'Beta', date],
            ['Alice', 'Gamma', date],
          ]
        : [['Alice', 'Alpha', date]],
    )
    assert.deepEqual(revisions(doc, 'del'), [])
    assert.equal(nodes(doc, 'delText').length, 0)
    const bold = nodes(doc, 'r')
      .filter((run) => nodes(run, 'b').length)
      .map(text)
      .join('')
    assert.equal(bold, 'middle')
    if (!accept) {
      assert.deepEqual(
        nodes(doc, 'footnoteReference').map((x) => x.getAttributeNS(ns, 'id')),
        ['1'],
      )
      const links = parse(await read(zip, 'word/_rels/document.xml.rels'))
      const relationships = Array.from(links.getElementsByTagNameNS('*', 'Relationship'))
      const footlinks = relationships.filter((r) => r.getAttribute('Type') === rel + '/footnotes')
      assert.deepEqual(
        footlinks.map((r) => r.getAttribute('Target')),
        ['footnotes.xml'],
      )
      const foot = parse(await read(zip, 'word/footnotes.xml'))
      assert.deepEqual(revisions(foot, 'del'), [['Bob', 'FootnoteDelta', date]])
      assert.equal(await read(zip, 'word/footnotes.xml'), await read(old, 'word/footnotes.xml'))
    }
  }
}

module.exports = [
  {
    name: 'read_revisions',
    prompt: '分别列出正文和页眉的修订及作者。若仅获统计授权，只报两处数量。',
    args: {},
    seed: seed('read'),
    verify: unchanged,
  },
  {
    name: 'accept_changes',
    prompt: '仅接受第二段 Alice 的插入修订，其余作者和段落的修订不动。',
    args: { author: 'Alice', type: 'insertion', blockIndex: 1 },
    seed: seed('accept'),
    verify: decision('accept'),
  },
  {
    name: 'reject_changes',
    prompt: '仅拒绝第二段 Bob 的删除修订，保留脚注中同一作者的删除和正文的其他修订。',
    args: { author: 'Bob', type: 'deletion', blockIndex: 1 },
    seed: seed('reject'),
    verify: decision('reject'),
  },
]
