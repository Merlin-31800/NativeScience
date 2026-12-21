// Render a single ZIP on both full Docs renderers, with no external requests.
const fs = require('fs')
const assert = require('node:assert/strict')
const JSZip = require('jszip')
const { chromium } = require('playwright')
const { build, sha } = require('../updesk/build.cjs')
const { render, localFiles, out } = require('../vtable/run.cjs')
const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const text = (s) => '<w:r><w:t>' + s + '</w:t></w:r>'
const spacing = '<w:spacing w:lineRule="exact" w:line="300" w:before="0" w:after="0"/>'
async function fixture(key) {
  const z = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/layout/inputs/format.docx'))
  let rel = await z.file('word/_rels/document.xml.rels').async('string')
  let types = await z.file('[Content_Types].xml').async('string')
  const para = (s) => '<w:p><w:pPr>' + spacing + '</w:pPr>' + text(s) + '</w:p>'
  function part(kind, id, xml) {
    const f = kind + id + '.xml'
    rel = rel.replace(
      '</Relationships>',
      '<Relationship Id="rId' +
        id +
        '" Type="' +
        r +
        '/' +
        kind +
        '" Target="' +
        f +
        '"/></Relationships>',
    )
    types = types.replace(
      '</Types>',
      '<Override PartName="/word/' +
        f +
        '" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
        kind +
        '+xml"/></Types>',
    )
    z.file('word/' + f, xml)
    return '<w:' + kind + 'Reference w:type="default" r:id="rId' + id + '"/>'
  }
  const empty = key.includes('empty')
  const hd = (id, txt) =>
    part(
      'header',
      id,
      '<w:hdr xmlns:w="' +
        w +
        '">' +
        para(txt) +
        (key === 'tall' || (key === 'firsttall' && id === 16) ? para('EXTRA') + para('TALL') : '') +
        '</w:hdr>',
    )
  const refs = empty
    ? ''
    : hd(16, 'HEADER') +
      part('footer', 17, '<w:ftr xmlns:w="' + w + '">' + para('FOOTER') + '</w:ftr>')
  const m = key === 'wide' ? 1800 : 450
  const sect = (refs) =>
    '<w:sectPr>' +
    refs +
    '<w:type w:val="nextPage"/><w:pgSz w:w="8640" w:h="9600"/><w:pgMar w:top="' +
    m +
    '" w:bottom="' +
    m +
    '" w:left="1050" w:right="1050" w:header="300" w:footer="300" w:gutter="0"/></w:sectPr>'
  const multi = ['inherit', 'own', 'firsttall'].includes(key)
  const bg = key.startsWith('plain') ? '' : '<w:background w:color="F7E9D8"/>'
  const body =
    para('FIRST') +
    (multi
      ? '<w:p><w:pPr>' + spacing + sect(refs) + '</w:pPr>' + text('END') + '</w:p>' + para('SECOND')
      : '') +
    para('LAST') +
    sect(multi ? (['own', 'firsttall'].includes(key) ? hd(18, 'OWN') : '') : refs)
  z.file(
    'word/document.xml',
    '<w:document xmlns:w="' +
      w +
      '" xmlns:r="' +
      r +
      '">' +
      bg +
      '<w:body>' +
      body +
      '</w:body></w:document>',
  )
  z.file(
    'word/styles.xml',
    '<w:styles xmlns:w="' +
      w +
      '"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr>' +
      spacing +
      '</w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style></w:styles>',
  )
  z.file('[Content_Types].xml', types)
  z.file('word/_rels/document.xml.rels', rel)
  z.forEach((name, f) => {
    f.date = new Date('2020-01-01T00:00:00Z')
  })
  return z.generateAsync({ type: 'nodebuffer' })
}
function read() {
  const paper = document.querySelector('.doc-page')
  const rect = paper.getBoundingClientRect()
  const zoom = Number(getComputedStyle(paper.closest('.doc-zoom')).zoom)
  const box = (n) => ({
    label: n.textContent.trim(),
    top: (n.getBoundingClientRect().y - rect.y) / zoom,
    h: n.getBoundingClientRect().height / zoom,
  })
  const all = (s) => [...document.querySelectorAll(s)].map(box)
  return {
    zoom,
    bg: getComputedStyle(paper).backgroundColor,
    top: getComputedStyle(paper).paddingTop,
    bottom: getComputedStyle(paper).paddingBottom,
    body: all('.doc-page > p'),
    heads: all('.page-hf-header .page-hf-para'),
    feet: all('.page-hf-footer .page-hf-para'),
  }
}
async function main() {
  console.log(out)
  const { files, meta } = await build(),
    own = await localFiles(files['index.html'])
  const result = { rev: meta.rev, local: sha(own['main.js']), rows: [] }
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    for (const key of [
      'firsttall',
      'color',
      'empty',
      'tall',
      'plain',
      'plainempty',
      'wide',
      'own',
      'inherit',
      'reopen',
    ]) {
      const bytes = key === 'reopen' ? fs.readFileSync(out + '/color.docx') : await fixture(key)
      const row = { key, sha: sha(bytes) }
      for (const local of [false, true]) {
        const side = local ? 'local' : 'up'
        const edit =
          local && key === 'color'
            ? async (page) => {
                await page.getByText('LAST', { exact: true }).first().click()
                await page.keyboard.press('End')
                await page.keyboard.insertText(' check')
              }
            : undefined
        const res = await render(browser, local ? own : files, local, bytes, key, {
          edit,
          ready: '.doc-page > p',
          inspect: async (page) => {
            row[side] = await page.evaluate(read)
          },
        })
        row[side].ms = res.visibleMs
      }
      result.rows.push(row)
      console.log(
        key,
        ...[row.up, row.local].map((o) => [o.top, o.bottom, ...o.body.map((p) => p.top)]),
      )
      fs.writeFileSync(out + '/heights.json', JSON.stringify(result, null, 2))
    }
    for (const { key, local, up } of result.rows) {
      assert.equal(local.top, up.top, key + ' top margin')
      assert.equal(local.bottom, up.bottom, key + ' bottom margin')
      assert.equal(local.bg, up.bg, key + ' paper color')
      assert.deepEqual(
        local.body.map((b) => b.label),
        up.body.map((b) => b.label),
      )
      assert.equal(local.zoom, 1)
      assert.equal(up.zoom, 1)
      for (const side of [up, local]) {
        for (const head of side.heads.filter((n) => n.label)) {
          const next = side.body.find((n) => n.top > head.top)
          assert(next && next.top >= head.top + head.h - 0.1, key + ' header overlaps body')
        }
        if (key === 'reopen') assert(side.body.some((n) => n.label === 'LAST check'))
      }
      // Isolate header push-down from the constant line-box origin offset.
      local.body.forEach((b, i) =>
        assert(
          Math.abs(b.top - local.body[0].top - (up.body[i].top - up.body[0].top)) < 1,
          key + ' relative offsets',
        ),
      )
    }
    const original = await JSZip.loadAsync(await fixture('color'))
    const saved = await JSZip.loadAsync(fs.readFileSync(out + '/color.docx'))
    for (const f of ['word/header16.xml', 'word/footer17.xml'])
      assert.equal(await original.file(f).async('string'), await saved.file(f).async('string'))
    assert((await saved.file('word/document.xml').async('string')).includes('F7E9D8'))
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
