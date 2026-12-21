// DW-001 R8-21/22/23: real executors + real section engine; controlled app-owned stores.
// Run node tests/dw001-qa/swarm/sections.cjs. No files are sent or saved by the editor.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')
const sha = (s) => require('node:crypto').createHash('sha256').update(s).digest('hex')
function entry(r) {
  return [
    "export * from './" + r + "/ai/page-setup'",
    "export * from './" + r + "/ai/pending-sections'",
    "export {sectionFromSectPr, applySectionStartType} from '@genoffice/docx-engine'",
  ].join('\n')
}

function exercise() {
  const app = window.app
  const xmlA =
    '<w:sectPr><w:headerReference w:type="default" r:id="rIdA"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1200" w:right="900" w:gutter="240"/></w:sectPr>'
  const xmlB =
    '<w:sectPr><w:footerReference w:type="even" r:id="rIdB"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1200" w:right="900" w:gutter="240"/><w:pgNumType w:chapStyle="2" w:start="4"></w:pgNumType><w:titlePg></w:titlePg><w:rtlGutter/></w:sectPr>'
  const ed = new app.Editor({
    extensions: app.editorExtensions,
    content: '<p>A</p><p>B</p><p>C</p><p>D</p>',
  })
  const specs = [
    ['set_header_footer', { kind: 'footer', view: 'even', text: '第 {PAGE} 页' }],
    ['set_header_footer', { kind: 'header', view: 'first', text: '摘要' }],
    ['set_header_footer', { kind: 'header', view: 'bad', text: 'bad' }],
    ['set_header_footer', { kind: 'footer', text: 'x'.repeat(2001) }],
    [
      'set_page_setup',
      {
        blockIndex: 2,
        margins: { right: '1in', gutter: '12pt' },
        pageNumberStart: 2,
        titlePg: false,
      },
    ],
    [
      'set_page_setup',
      { section: 1, orientation: 'landscape', columns: { count: 2, spacing: '1cm' } },
    ],
    ['set_page_setup', { section: 1, width: '36in' }],
    ['set_page_setup', { blockIndex: 5, paper: 'A3' }],
    ['set_page_setup', { section: 1, margins: { left: '10in' } }],
    ['insert_section_break', { afterBlockIndex: 0, type: 'continuous' }],
    ['insert_section_break', { afterBlockIndex: 5 }],
    ['insert_section_break', { afterBlockIndex: 1, type: 'unsupported' }],
  ]
  function run([name, input]) {
    const sections = [app.sectionFromSectPr(xmlA, 0, 1), app.sectionFromSectPr(xmlB, 2, 3)]
    const calls = []
    const hf = {
      set(...args) {
        calls.push(args)
        return null
      },
    }
    const setup = {
      list: () =>
        sections.map((s, i) => app.describeSection(s, i, s.firstBlockIndex, s.lastBlockIndex)),
      current: (i) => sections[i],
      set(i, resolution) {
        const s = sections[i]
        const xml = app.applyResolvedPageSetup(s.sectPrXml, resolution)
        sections[i] = app.sectionFromSectPr(xml, s.firstBlockIndex, s.lastBlockIndex)
        calls.push([i, xml, sections[i].settings.marginRight])
        return null
      },
      insertBreak(type, after) {
        const i = app.sectionIndexOfBlock(this.list(), after)
        const orig = sections[i]
        const next = app.applySectionStartType(orig.sectPrXml, type)
        calls.push([type, after, app.sectionBreakParagraphXml(orig.sectPrXml), next])
        sections.splice(
          i,
          1,
          { ...orig, lastBlockIndex: after },
          app.sectionFromSectPr(next, after + 2, orig.lastBlockIndex + 1),
        )
        for (const later of sections.slice(i + 2)) {
          later.firstBlockIndex++
          later.lastBlockIndex++
        }
        return null
      },
    }
    const result = app.executeTool(
      ed,
      { name, input },
      {},
      undefined,
      undefined,
      null,
      undefined,
      hf,
      undefined,
      setup,
    )
    return { result, calls, first: sections[0].sectPrXml, second: sections[1].sectPrXml }
  }
  const rows = specs.map(run)
  const sample = (i) => {
    const n = 32
    const start = performance.now()
    for (let repeat = 0; repeat < n; repeat++) run(specs[i])
    return (performance.now() - start) / n
  }
  const timings = specs.map((_, i) => {
    sample(i)
    return Array.from({ length: 9 }, () => sample(i))
  })
  const sectionModel = [
    { ...app.sectionFromSectPr(xmlA, 0, 0), pendingBreak: true },
    app.sectionFromSectPr(xmlB, 1, 1),
  ]
  const splitDoc = ed.schema.node('doc', null, [
    ed.schema.node('docParagraph', { docxIndex: 0 }),
    ed.schema.node('docProtected', { genXml: app.sectionBreakParagraphXml(xmlA) }),
    ed.schema.node('docParagraph', { docxIndex: 0 }),
    ed.schema.node('docParagraph', { docxIndex: 1 }),
  ])
  const owners = [0, 1, 2, 3].map((i) => app.sectionIndexAtBlock(splitDoc, sectionModel, i))
  sectionModel[0].sectPrXml = xmlB
  const invalidated = app.sectionIndexAtBlock(splitDoc, sectionModel, 2)
  const mixed = app.sectionFromSectPr(
    "<w:sectPr><w:headerReference w:type='first' r:id='rId1'></w:headerReference><w:footerReference w:type='default' r:id='rId2'/><w:type w:val='oddPage'></w:type><w:pgMar w:left='958.8' w:gutter='100'/><w:titlePg w:val='0'/><w:rtlGutter/></w:sectPr>",
    0,
    0,
    true,
  )
  const implicit = app.applySectionStartType('<w:sectPr/>', 'oddPage')
  const empty = app.applyResolvedPageSetup(
    '<w:sectPr/>',
    app.resolvePageSetup({ paper: 'A4' }, mixed),
  )
  const lengths = [50400, 50401, '35in', '36in', '-36in', -50401, '1cm'].map(app.parseTwips)
  try {
    return {
      timings,
      specs,
      rows,
      owners,
      invalidated,
      mixed,
      implicit,
      empty,
      lengths,
      xmlA,
      xmlB,
    }
  } finally {
    ed.destroy()
  }
}

async function main() {
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const results = []
  try {
    for (const local of [false, true]) {
      const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
      const requests = []
      await page.route('**/*', (route) => {
        if (route.request().url() === 'https://fixture.invalid/') {
          return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' })
        }
        requests.push(route.request().url())
        return route.abort()
      })
      await page.goto('https://fixture.invalid/')
      const code = await bundle(local, entry)
      await page.addScriptTag({ content: code })
      const { timings, ...state } = await page.evaluate(exercise)
      await page.close()
      assert.deepEqual(requests, [])
      const medianMs = timings.map((t) => [...t].sort((a, b) => a - b)[4])
      results.push({
        browser: browser.version(),
        local,
        bundle: sha(code),
        state,
        timings,
        medianMs,
      })
    }
  } finally {
    await browser.close()
  }
  fs.mkdirSync('.tmp/sections', { recursive: true })
  fs.writeFileSync('.tmp/sections/result.json', JSON.stringify(results, null, 2))
  const [up, local] = results
  const { rows, owners, mixed, xmlA, xmlB, lengths } = local.state
  console.table(
    rows.map((r, i) => ({
      id: i + 1,
      name: local.state.specs[i][0],
      ok: !r.result.isError,
      equal: JSON.stringify(r) === JSON.stringify(up.state.rows[i]),
      upMs: up.medianMs[i],
      localMs: local.medianMs[i],
    })),
  )
  assert.deepEqual(local.state, up.state)
  assert.equal(local.state.invalidated, 0)
  assert.deepEqual(owners, [0, 0, 1, 1])
  assert.equal(mixed.headerRefs.first, 'rId1')
  assert.equal(mixed.footerRefs.default, 'rId2')
  assert.equal(mixed.settings.marginLeft, 959)
  assert.equal(mixed.settings.marginTop, 1540)
  assert.equal(mixed.titlePg, false)
  assert.equal(mixed.startType, 'oddPage')
  assert.deepEqual(lengths, [50400, undefined, 50400, undefined, undefined, undefined, 567])
  assert.match(local.state.empty, /^<w:sectPr><w:pgSz [^>]*\/><w:pgMar [^>]*\/><\/w:sectPr>$/)
  assert.equal(local.state.implicit, '<w:sectPr><w:type w:val="oddPage"/></w:sectPr>')
  assert.deepEqual(rows[0].calls, [['footer', 'even', '第 {PAGE} 页']])
  assert.deepEqual(rows[1].calls, [['header', 'first', '摘要']])
  for (const i of [0, 1, 4, 5, 9]) assert.equal(Boolean(rows[i].result.isError), false)
  for (const i of [2, 3, 6, 7, 8, 10, 11]) {
    assert.equal(rows[i].result.isError, true)
    assert.equal(rows[i].calls.length, 0)
    assert.equal(rows[i].first, xmlA)
    assert.equal(rows[i].second, xmlB)
  }
  for (const i of [4, 5]) {
    assert.equal(rows[i].first, xmlA)
    assert.equal(rows[i].calls.length, 1)
    assert.equal(rows[i].calls[0][0], 1)
  }
  assert.equal(rows[4].calls[0][2], 1680)
  assert.match(rows[4].second, /w:right="1440"/)
  assert.equal(rows[4].second.match(/<w:pgNumType/g).length, 1)
  assert.match(rows[4].second, /w:chapStyle="2"/)
  assert.doesNotMatch(rows[4].second, /<w:titlePg/)
  assert.match(rows[9].second, /w:type w:val="continuous"/)
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
