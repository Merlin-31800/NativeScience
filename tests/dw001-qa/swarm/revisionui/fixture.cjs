const fs = require('node:fs')
const JSZip = require('jszip')
const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const ins = (text, author, id) =>
  '<w:ins w:author="' +
  author +
  '" w:id="' +
  id +
  '" w:date="2026-12-20T00:00:00Z">' +
  '<w:r><w:t>' +
  text +
  '</w:t></w:r></w:ins>'

module.exports = async function fixture(duplicate = false) {
  const z = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/shared/cross.docx'))
  z.file(
    'word/document.xml',
    '<w:document xmlns:w="' +
      w +
      '"><w:body>' +
      '<w:p><w:r><w:t>Keep</w:t></w:r>' +
      ins('bodyA', 'A', 1) +
      '<w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
      '<w:p><w:r><w:t>Neighbour</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>' +
      '<w:sectPr/></w:body></w:document>',
  )
  let types = await z.file('[Content_Types].xml').async('string')
  let rels = await z.file('word/_rels/document.xml.rels').async('string')
  for (const kind of ['footnote', 'endnote']) {
    const foot = kind === 'footnote'
    const part = kind + 's.xml'
    const note = foot
      ? ins('footA', 'A', 2) + '</w:p><w:p>' + ins('footB', 'B', duplicate ? 2 : 3)
      : ins('endB', 'B', 2)
    z.file(
      'word/' + part,
      '<w:' +
        kind +
        's xmlns:w="' +
        w +
        '">' +
        '<w:' +
        kind +
        ' w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:' +
        kind +
        '>' +
        '<w:' +
        kind +
        ' w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:' +
        kind +
        '>' +
        '<w:' +
        kind +
        ' w:id="1"><w:p><w:r><w:' +
        kind +
        'Ref/></w:r>' +
        note +
        '</w:p></w:' +
        kind +
        '></w:' +
        kind +
        's>',
    )
    types = types.replace(
      '</Types>',
      '<Override PartName="/word/' +
        part +
        '" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
        kind +
        's+xml"/></Types>',
    )
    rels = rels.replace(
      '</Relationships>',
      '<Relationship Id="rId-' +
        kind +
        '" Type="' +
        rel +
        '/' +
        kind +
        's" Target="' +
        part +
        '"/></Relationships>',
    )
  }
  z.file('[Content_Types].xml', types)
  z.file('word/_rels/document.xml.rels', rels)
  z.forEach((_, part) => {
    part.date = new Date('2026-12-20T00:00:00Z')
  })
  return z.generateAsync({ type: 'nodebuffer' })
}
