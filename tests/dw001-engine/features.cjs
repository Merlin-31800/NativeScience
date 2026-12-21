// Exercise the same compiled module graph as paths.cjs, including the real handler.
const fs = require('node:fs'),
  p = require('node:path'),
  assert = require('node:assert/strict')
const [d, label] = process.argv.slice(2)
assert(/^\.tmp[\\/]dw001-engine-[\w-]+$/.test(d) && /^[\w-]+$/.test(label))
const out = p.resolve(d, label),
  api = require(p.join(out, 'entry.cjs'))
const read = (name) => fs.readFileSync(p.join(out, name))
const write = (name, buf) => fs.writeFileSync(p.join(out, name), buf, { flag: 'wx' })
const same = (buf, other) => assert(buf.equals(other))
const unsafe = { code: 'UNSAFE_ROUNDTRIP' },
  bad = { code: 'CORRUPT_PACKAGE' }
async function main() {
  const report = {}
  const cv = await api.convert()
  for (const name of ['active-rate', 'active-title']) {
    const has = name === 'active-rate'
    const raw = read(name + '.docx'),
      doc = await api.openDocument(raw)
    try {
      const ed = doc.editor,
        orig = ed.getJSON()
      assert.equal(cv.canSelectChartData(ed), has)
      assert.equal(cv.selectChartForData(ed), has)
      if (has) {
        const at = ed.state.selection.from
        assert(ed.state.selection.node.attrs.chartDisplay)
        assert(cv.selectChartForData(ed))
        assert.equal(ed.state.selection.from, at)
      }
      assert.deepEqual(ed.getJSON(), orig)
      same(raw, await api.saveDocument(doc))
      report[name] = { selected: has, identical: true }
    } finally {
      api.closeDocument(doc)
    }
  }
  const multi = read('multi.docx'),
    small = read('small.png')
  const plan = await api.planMediaReduction(multi, 96)
  report.plan = plan.targets.map((t) => ({
    name: t.partPath,
    px: api.reducedPixelSize(api.rasterInfo(t.data), t),
  }))
  assert.deepEqual(report.plan, [
    { name: 'word/media/marker.png', px: { width: 64, height: 32 } },
    { name: 'word/media/other.png', px: null },
  ])
  same(multi, await api.replaceDocxParts(multi, {}))
  const parts = { 'word/media/marker.png': small }
  const shrunk = await api.replaceDocxParts(multi, parts)
  await api.parseDocx(shrunk)
  write('shrunk.docx', shrunk)
  same(multi, read('multi.docx'))
  await assert.rejects(api.replaceDocxParts(multi, { 'word/document.xml': small }), unsafe)
  await assert.rejects(api.replaceDocxParts(multi, parts, Object.keys(parts)), unsafe)
  await assert.rejects(
    api.replaceDocxParts(multi, { 'word/media/marker.png': Buffer.from('bad') }),
    unsafe,
  )
  await assert.rejects(
    api.replaceDocxParts(multi, { 'word/media/marker.png': small.slice(0, -1) }),
    unsafe,
  )
  const props = read('props.docx'),
    title = 'A & B <$&>',
    changes = { core: { title } }
  assert.deepEqual(await api.readDocxProperties(props), {
    core: { title: 'Old', creator: 'Author & Co' },
  })
  same(props, await api.setDocxProperties(props, { core: { title: 'Old' } }))
  await assert.rejects(api.setDocxProperties(props, { core: { creator: 'other' } }), unsafe)
  await assert.rejects(api.setDocxProperties(props, { core: { title: '\0' } }), unsafe)
  for (const name of ['edit', 'mixed', 'del', 'add']) {
    const doc = await api.parseDocx(name === 'add' ? multi : props)
    const pm = cv.blocksToPmDoc(doc.blocks, doc.sections, cv.pmDocOptions(doc))
    if (name === 'mixed') pm.content[0].content[0].text = 'Another title'
    const plan = cv.pmDocToSavePlan(pm, doc.blocks)
    const next = name === 'del' ? null : name === 'add' ? 'New' : title
    const z = await api.zipSavePayload({
      parsed: doc,
      finalBlocks: plan.saveBlocks,
      options: { properties: { core: { title: next } } },
    })
    assert(z.ok, z.error)
    const bytes = new Uint8Array(z.data)
    const parsed = await api.parseDocx(bytes)
    assert.equal(parsed.properties.core.title, next ?? undefined)
    assert.equal(parsed.properties.core.creator, name === 'add' ? undefined : 'Author & Co')
    if (name === 'mixed')
      assert.equal(
        cv.blocksToPmDoc(parsed.blocks, parsed.sections, cv.pmDocOptions(parsed)).content[0]
          .content[0].text,
        'Another title',
      )
    write('props-' + name + '.docx', bytes)
    report[name] = parsed.properties
  }
  for (const file of ['truncated', 'missing-rel', 'bad-crc']) {
    const raw = read(file + '.docx')
    for (const call of [
      api.readDocxProperties(raw),
      api.setDocxProperties(raw, changes),
      api.planMediaReduction(raw, 96),
      api.replaceDocxParts(raw, {}),
    ])
      await assert.rejects(call, bad)
  }
  for (const name of ['active-title', 'active-rate', 'active-branches']) {
    const raw = read('exchange-' + name + '.docx'),
      doc = await api.parseDocx(raw)
    const pm = cv.blocksToPmDoc(doc.blocks, doc.sections, cv.pmDocOptions(doc))
    assert(JSON.stringify(pm).includes('Review'))
    assert(JSON.stringify(pm).includes('25 ms'))
    if (name !== 'active-title')
      assert.equal(
        pm.content.find((n) => n.attrs?.chartDisplay).attrs.chartDisplay.series[0].values[0],
        1.9,
      )
    const plan = cv.pmDocToSavePlan(pm, doc.blocks)
    same(raw, await api.saveDocx(doc, plan.saveBlocks))
    report['exchange-' + name] = { identical: true }
  }
  write('features.json', JSON.stringify(report, null, 2))
  console.log('CMD-336/343/344 and library exchange passed')
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
