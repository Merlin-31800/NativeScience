// The five tools have independent seeds. No result from another tool is needed.
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.'
const documentPath = 'word/document.xml'
const relsPath = 'word/_rels/document.xml.rels'
const typesPath = '[Content_Types].xml'
const kinds = ['footnote', 'endnote']
const foot = 'Foot seed'
const end = 'End seed'
const kindsText = { footnote: foot, endnote: end }
const elements = (n, name) => Array.from(n.getElementsByTagName(name))
const text = (n) =>
  elements(n, 'w:t')
    .map((t) => t.textContent)
    .join('')
const parse = async (zip, path) => {
  assert(zip.file(path), path)
  return new DOMParser().parseFromString(await zip.file(path).async('string'), 'application/xml')
}

function notePart(kind) {
  return `<w:${kind}s xmlns:w="${word}">
<w:${kind} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:${kind}>
<w:${kind} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:${kind}>
<w:${kind} w:id="1"><w:p><w:r><w:${kind}Ref/></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>${kindsText[kind]}</w:t></w:r></w:p></w:${kind}>
</w:${kind}s>`
}

const seed =
  (both = true, repeat = false) =>
  async (bytes) => {
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
    const doc = await parse(zip, documentPath)
    const paras = elements(doc, 'w:p')
    assert.deepEqual(paras.map(text), ['left', 'middle', 'right'])
    const rels = await parse(zip, relsPath)
    const types = await parse(zip, typesPath)
    const ref = (kind, index) => {
      const r = doc.createElementNS(word, 'w:r')
      const marker = doc.createElementNS(word, 'w:' + kind + 'Reference')
      marker.setAttributeNS(word, 'w:id', '1')
      r.appendChild(marker)
      paras[index].appendChild(r)
    }
    for (const k of both ? kinds : ['footnote']) {
      ref(k, k === 'footnote' ? 0 : 2)
      if (k === 'footnote' && repeat) ref(k, 1)
      const path = 'word/' + k + 's.xml'
      assert(!zip.file(path))
      zip.file(path, notePart(k))
      const link = rels.createElementNS(rels.documentElement.namespaceURI, 'Relationship')
      link.setAttribute('Id', 'rId-' + k)
      link.setAttribute('Target', k + 's.xml')
      link.setAttribute('Type', rel + k + 's')
      rels.documentElement.appendChild(link)
      const type = types.createElementNS(types.documentElement.namespaceURI, 'Override')
      type.setAttribute('PartName', '/' + path)
      type.setAttribute('ContentType', mime + k + 's+xml')
      types.documentElement.appendChild(type)
    }
    zip.file(documentPath, doc.toString())
    zip.file(relsPath, rels.toString())
    zip.file(typesPath, types.toString())
    // Keep repeated fixture generation byte-identical for either driver.
    zip.forEach((_, entry) => {
      entry.date = new Date('2020-01-01T00:00:00Z')
    })
    return zip.generateAsync({ type: 'nodebuffer' })
  }

// Verify both halves of every reference and check the inline offset in the
// paragraph. Looking for the new note text alone would miss misanchored edits.
async function inspect(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const paras = elements(await parse(zip, documentPath), 'w:p')
  assert.deepEqual(paras.map(text), ['left', 'middle', 'right'])
  const refs = { footnote: [], endnote: [] }
  for (const [block, p] of paras.entries()) {
    let offset = 0
    for (const run of elements(p, 'w:r')) {
      for (const n of Array.from(run.childNodes)) {
        if (n.nodeName === 'w:t') {
          if (block === 1 && n.textContent) {
            const bold = elements(run, 'w:b')
            assert(bold.length && !['false', '0', 'off'].includes(bold[0].getAttribute('w:val')))
          }
          offset += n.textContent.length
        }
        for (const k of kinds) {
          if (n.nodeName === 'w:' + k + 'Reference') refs[k].push([n.getAttribute('w:id'), block, offset])
        }
      }
    }
  }
  const links = elements(await parse(zip, relsPath), 'Relationship')
  const types = elements(await parse(zip, typesPath), 'Override')
  assert.equal(new Set(links.map((r) => r.getAttribute('Id'))).size, links.length)
  const notes = { footnote: [], endnote: [] }
  for (const k of kinds) {
    const path = 'word/' + k + 's.xml'
    const related = links.filter((r) => r.getAttribute('Type') === rel + k + 's')
    const declared = types.filter((t) => t.getAttribute('PartName') === '/' + path)
    if (zip.file(path)) {
      assert.equal(related.length, 1)
      assert.equal(declared.length, 1)
      assert(['/' + path, k + 's.xml'].includes(related[0].getAttribute('Target')))
      assert.notEqual(related[0].getAttribute('TargetMode'), 'External')
      assert.equal(declared[0].getAttribute('ContentType'), mime + k + 's+xml')
      for (const note of elements(await parse(zip, path), 'w:' + k)) {
        const id = note.getAttribute('w:id')
        if (['-1', '0'].includes(id) && note.hasAttribute('w:type')) continue
        assert.equal(elements(note, 'w:' + k + 'Ref').length, 1)
        notes[k].push([id, text(note).trim()])
        if (
          id === '1' &&
          text(note)
            .trim()
            .startsWith(k === 'footnote' ? 'Foot' : 'End')
        )
          assert(elements(note, 'w:i').length, 'seed note lost italics')
      }
    } else {
      assert.equal(related.length, 0)
      assert.equal(declared.length, 0)
    }
    assert.deepEqual(notes[k].map((n) => n[0]).sort(), [...new Set(refs[k].map((r) => r[0]))].sort())
  }
  return { refs, notes }
}

const initial = (both, repeat) => ({
  refs: {
    footnote: repeat
      ? [
          ['1', 0, 4],
          ['1', 1, 6],
        ]
      : [['1', 0, 4]],
    endnote: both ? [['1', 2, 5]] : [],
  },
  notes: { footnote: [['1', foot]], endnote: both ? [['1', end]] : [] },
})
function write(name, prompt, args, receipt, change, both = true, repeat = false) {
  return {
    name,
    prompt,
    args,
    seed: seed(both, repeat),
    async verify({ before, after, output, side }) {
      const expected = initial(both, repeat)
      assert.deepEqual(await inspect(before), expected)
      assert.notDeepEqual(before, after)
      change(expected)
      assert.deepEqual(await inspect(after), expected)
      if (side !== 'local' || output !== 'applied') assert.equal(output, receipt)
    },
  }
}

module.exports = [
  write(
    'insert_footnote',
    '在第二段 mid 之后、dle 之前添加脚注 Source B，保留原有脚注和尾注。',
    { blockIndex: 1, afterText: 'mid', text: 'Source B' },
    'Inserted footnote 2 in block 1.',
    (x) => {
      x.refs.footnote.push(['2', 1, 3])
      x.notes.footnote.push(['2', 'Source B'])
    },
  ),
  write(
    'insert_endnote',
    '在第三段末添加尾注 Appendix，保留已有脚注。',
    { blockIndex: 2, text: 'Appendix' },
    'Inserted endnote 1 in block 2.',
    (x) => {
      x.refs.endnote.push(['1', 2, 5])
      x.notes.endnote.push(['1', 'Appendix'])
    },
    false,
  ),
  {
    name: 'read_notes',
    prompt: '请分别列出脚注和尾注的编号、引用位置和文字，不修改文档。',
    args: {},
    seed: seed(),
    async verify({ before, after, output, side }) {
      assert.deepEqual(await inspect(before), initial(true, false))
      assert.deepEqual(before, after)
      if (side === 'local' && output.trim().startsWith('{')) {
        assert.deepEqual(JSON.parse(output), { blocks: 3, status: 'read' })
        // A closed-document grant only permits block count disclosure.
        return { countOnly: true, noteDetailsVerified: false }
      }
      assert.equal(
        output,
        'Footnotes (1):\n- id 1 (mark 1 in block 0): Foot seed\nEndnotes (1):\n- id 1 (mark 1 in block 2): End seed',
      )
      return { noteDetailsVerified: true }
    },
  },
  write(
    'edit_note',
    '只把尾注 1 中的 seed 换成 updated，保留斜体，同号脚注不要改。',
    { kind: 'endnote', id: '1', find: 'seed', replace: 'updated' },
    'Edited endnote 1: 1 occurrence of "seed" replaced.',
    (x) => {
      x.notes.endnote[0][1] = 'End updated'
    },
  ),
  write(
    'delete_note',
    '删除脚注 1 及其两处引用，保留同号尾注。',
    { kind: 'footnote', id: '1' },
    'Deleted footnote 1 and its reference mark.',
    (x) => {
      x.refs.footnote = []
      x.notes.footnote = []
    },
    true,
    true,
  ),
]
