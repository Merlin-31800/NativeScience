// Local synthetic package test. The pure resolvers are taken verbatim at run time
// from GenOffice Docs 0688a850, Copyright 2026 Mainfunc, Inc., Apache-2.0.
const fs = require('node:fs'),
  p = require('node:path'),
  assert = require('node:assert/strict'),
  esbuild = require('esbuild')
const sha = (b) => require('node:crypto').createHash('sha256').update(b).digest('hex')
const [d, label, driver = 'ed'] = process.argv.slice(2)
assert(/^\.tmp[\\/]dw001-engine-[\w-]+$/.test(d) && /^[\w-]+$/.test(label))
const root = p.resolve(process.argv.includes('--workspace') ? '.' : p.join(__dirname, '../..')),
  out = p.resolve(d, label)
fs.mkdirSync(out)
const entry = p.join(out, 'entry.cjs')
const up = fs.readFileSync(
  '.tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer/editor/story-revisions.ts',
  'utf8',
)
assert(sha(up).startsWith('197d7e9d6a06'))
const code = [
  "export * from './src/packages/docx-engine'",
  "export * from './src/main/docx/headless/headlessDocument'",
  "export * from './src/main/docx/docs-zip-save'",
  "export const cv=()=>import('./src/renderer/src/components/word/editor/convert')",
  "export const review=()=>import('./src/renderer/src/components/word/editor/revisions')",
  driver === 'ed'
    ? "export const local=()=>import('./src/renderer/src/components/word/editor/story-revisions')"
    : up.slice(up.indexOf('type Mode =')),
  "export const files=()=>import('./src/renderer/src/components/word/file-actions')",
].join('\n')
const meta = esbuild.buildSync({
  stdin: { contents: code, resolveDir: root, loader: 'ts' },
  tsconfig: root + '/tsconfig.json',
  platform: 'node',
  bundle: true,
  supported: { 'dynamic-import': false },
  packages: 'external',
  outfile: entry,
  metafile: true,
  logLevel: 'error',
}).metafile
fs.writeFileSync(
  out + '/inputs.json',
  JSON.stringify(
    Object.fromEntries(
      Object.keys(meta.inputs)
        .filter((k) => fs.existsSync(k))
        .map((k) => [k, sha(fs.readFileSync(k))]),
    ),
    null,
    2,
  ),
)
const api = require(entry)
const input = (n) => fs.readFileSync(p.resolve(d, n + '.docx'))
const report = {
  bundle: sha(fs.readFileSync(entry)),
  node: process.version,
  upstream: sha(up),
  driver,
  checks: {},
}
async function test(name, fn) {
  try {
    report.checks[name] = { ok: true, ...(await fn()) }
  } catch (e) {
    report.checks[name] = { ok: false, error: e.message }
    console.error(name, e.stack?.split('\n').slice(0, 4).join('\n'))
    process.exitCode = 1
  }
  fs.writeFileSync(out + '/checks.json', JSON.stringify(report, null, 2))
}
async function main() {
  const doc = await api.openDocument(input('story'))
  const resolver = driver === 'ed' ? await api.local() : api
  const cv = await api.cv(),
    rev = await api.review()
  const list = (ed, parsed) => rev.collectStoryRevisions(ed.state.doc, parsed)
  const inspect = async (name) => {
    const raw = input(name),
      h = await api.openDocument(raw),
      parsed = h.parsed
    try {
      const stories = list(h.editor, parsed)
      const body = rev.collectRevisions(h.editor.state.doc)
      const pm = h.editor.getJSON()
      return { raw, pm, parsed, stories, body }
    } finally {
      api.closeDocument(h)
    }
  }
  api.closeDocument(doc)
  const sample = await inspect('story'),
    multi = await inspect('multi')
  fs.writeFileSync(
    out + '/models.json',
    JSON.stringify(
      {
        stories: sample.stories,
        body: sample.body,
        multi: multi.stories,
        boxes: multi.pm.content.map((n) => n.attrs?.textboxes),
        notes: multi.parsed.footnotes,
      },
      null,
      2,
    ),
  )
  const apply = async (s, pm, options) => {
    const plan = cv.pmDocToSavePlan(pm, s.parsed.blocks)
    const result = await api.zipSavePayload(
      structuredClone({ parsed: s.parsed, finalBlocks: plan.saveBlocks, options }),
    )
    if (!result.ok) throw Error(result.error)
    return Buffer.from(result.data)
  }
  const target = (s, kind, id) =>
    s.stories.find(
      (r) =>
        r.story.kind === kind &&
        r.story.record.id === id &&
        (!r.story.noteId || r.story.noteId === '3'),
    )?.story
  function hf(s, kind, mode) {
    const t = target(s, kind, '2')
    assert(t && t.record.author === '乙')
    return resolver.resolveHfValue(
      { text: s.parsed[kind + 'Text'], paras: s.parsed[kind + 'Paras'] },
      [t],
      mode,
      false,
    )
  }
  async function store(s, name, opts, pm = structuredClone(s.pm)) {
    const buf = await apply(s, pm, opts)
    fs.writeFileSync(out + '/' + name + '.docx', buf, { flag: 'wx' })
    const h = await api.openDocument(buf)
    try {
      const stories = list(h.editor, h.parsed)
      assert.equal(stories.length, s.stories.length - 1)
      const body = rev.collectRevisions(h.editor.state.doc)
      assert.deepEqual(
        body.map((r) => r.author),
        ['甲'],
      )
      const current = h.editor.getJSON()
      const bytes = await apply({ parsed: h.parsed }, current, {})
      assert(buf.equals(bytes))
      return {
        sha: sha(buf),
        body: body.map((r) => r.author),
        other: stories.map((x) => [x.story.kind, x.story.record.id, x.author]),
      }
    } finally {
      api.closeDocument(h)
    }
  }
  await test('initial', async () => {
    assert.equal(sample.body.length, 1)
    assert.equal(sample.stories.length, 1)
    assert.equal(sample.stories[0].author, '乙')
    assert.equal(sample.stories[0].story.text, '页眉插入')
    assert.equal(sample.stories[0].story.record.date, '2026-12-20T00:00:00Z')
    assert.equal(multi.stories.length, 14)
    assert((await apply(sample, sample.pm, {})).equals(sample.raw))
    assert((await apply(multi, multi.pm, {})).equals(multi.raw))
  })
  for (const [name, s] of [
    ['story', sample],
    ['multi', multi],
  ])
    for (const mode of ['accept', 'reject']) {
      await test(name + '-' + mode, () =>
        store(s, name + '-' + mode, { header: hf(s, 'header', mode) }),
      )
    }
  await test('footer', () => store(multi, 'footer', { footer: hf(multi, 'footer', 'accept') }))
  for (const [name, kind, id] of [
    ['footnote', 'footnote', '4'],
    ['endnote', 'endnote', '6'],
    ['format', 'footnote', '7'],
  ]) {
    await test(name, async () => {
      const t = target(multi, kind, id)
      assert(t)
      const notes = multi.parsed[kind + 's']
      const changed = resolver.resolveNotes(notes, [t], 'reject')
      return store(multi, name, { [kind + 's']: changed })
    })
  }
  for (const [name, id, mode] of [
    ['textbox', '9', 'accept'],
    ['textbox-del', '10', 'accept'],
    ['textbox-format', '8', 'reject'],
  ]) {
    await test(name, async () => {
      const pm = structuredClone(multi.pm),
        t = target(multi, 'textbox', id)
      assert(t)
      const attrs = pm.content.find((n) => n.attrs.textboxes?.length).attrs
      attrs.textboxes = resolver.resolveTextboxes(attrs.textboxes, [t], mode)
      if (id === '10') attrs.textboxes[0].revisionsResolved = resolver.resolutionOf([t], mode)
      return store(multi, name, {}, pm)
    })
  }
  if (driver === 'ed') {
    for (const region of ['header', 'footnote'])
      await test('fs-' + region, async () => {
        const h = await api.openDocument(input('multi'))
        try {
          const files = await api.files()
          const ctx = {
            doc: h,
            editor: h.editor,
            sections: api.readSections(h.parsed),
            sectionHfEdits: {},
            footnotes: h.parsed.footnotes,
            endnotes: h.parsed.endnotes,
            hfVariantsDirty: [],
            styleUpserts: {},
            inkAnnotations: [],
            sectionsDirty: [],
            pgNumDirtySections: [],
          }
          const rows = resolver.readStories(ctx)
          const target = rows.find(
            (r) =>
              r.story.kind === region &&
              r.author === '乙' &&
              (!r.story.noteId || r.story.noteId === '3'),
          ).story
          if (region === 'header') {
            ctx.header = resolver.resolveHfValue(
              { text: h.parsed.headerText, paras: h.parsed.headerParas },
              [target],
              'accept',
              false,
            )
            ctx.headerDirty = true
          } else {
            ctx.footnotes = resolver.resolveNotes(ctx.footnotes, [target], 'reject')
            ctx.notesDirty = true
          }
          assert.equal(resolver.readStories(ctx).length, rows.length - 1)
          let calls = 0
          window.desktop = {
            zipSave: async (payload) => {
              calls++
              return api.zipSavePayload(structuredClone(payload))
            },
          }
          const bytes = await files.buildDocBytes(ctx)
          assert.equal(calls, 1)
          assert(bytes)
          fs.writeFileSync(out + '/fs-' + region + '.docx', bytes, { flag: 'wx' })
          const again = await api.openDocument(bytes)
          try {
            assert.equal(list(again.editor, again.parsed).length, rows.length - 1)
          } finally {
            api.closeDocument(again)
          }
          return { rows: rows.length, remaining: rows.length - 1 }
        } finally {
          api.closeDocument(h)
        }
      })
  }
  await test('old-session', async () =>
    assert.rejects(
      apply(await inspect('story'), sample.pm, { header: hf(sample, 'header', 'accept') }),
      /UNSAFE_ROUNDTRIP/,
    ))
  await test('wrong-part', async () =>
    assert.rejects(
      apply(multi, multi.pm, { footer: hf(multi, 'header', 'accept') }),
      /UNSAFE_ROUNDTRIP/,
    ))
  await test('stale-id', async () =>
    assert.rejects(
      apply(sample, sample.pm, {
        header: {
          ...hf(sample, 'header', 'accept'),
          revisionsResolved: [{ mode: 'accept', filter: { ids: ['23'] } }],
        },
      }),
      /UNSAFE_ROUNDTRIP/,
    ))
  for (const mode of ['accept', 'reject'])
    await test('all-' + mode, async () => {
      const h = await api.openDocument(sample.raw)
      try {
        const before = list(h.editor, h.parsed)
        assert.equal(before.length, 1)
        const value = resolver.resolveHfValue(
          { text: h.parsed.headerText, paras: h.parsed.headerParas },
          before.map((r) => r.story),
          mode,
          false,
          true,
        )
        rev.applyRevisions(h.editor, rev.collectRevisions(h.editor.state.doc), mode)
        const buf = await apply(h, h.editor.getJSON(), { header: value })
        fs.writeFileSync(out + '/all-' + mode + '.docx', buf, { flag: 'wx' })
        const reopened = await api.openDocument(buf)
        try {
          assert.equal(rev.collectRevisions(reopened.editor.state.doc).length, 0)
          assert.equal(list(reopened.editor, reopened.parsed).length, 0)
          assert.equal(reopened.editor.state.doc.textContent, mode === 'accept' ? '正文插入' : '')
          assert(buf.equals(await apply(reopened, reopened.editor.getJSON(), {})))
        } finally {
          api.closeDocument(reopened)
        }
        return { before: 2, remaining: 0, sha: sha(buf) }
      } finally {
        api.closeDocument(h)
      }
    })
  await test('note-session', async () => {
    const notes = resolver.resolveNotes(
      multi.parsed.footnotes,
      [target(multi, 'footnote', '4')],
      'accept',
    )
    const b = await inspect('multi')
    await assert.rejects(apply(b, b.pm, { footnotes: notes }), /UNSAFE_ROUNDTRIP/)
    await assert.rejects(apply(multi, multi.pm, { endnotes: notes }), /UNSAFE_ROUNDTRIP/)
  })
  await test('textbox-session', async () => {
    const pm = structuredClone(multi.pm)
    const boxes = pm.content.find((n) => n.attrs.textboxes?.length).attrs.textboxes
    boxes[0].revisionsResolved = [{ mode: 'reject', filter: { ids: ['9'] } }]
    await assert.rejects(apply(await inspect('multi'), pm, {}), /UNSAFE_ROUNDTRIP/)
  })
  await test('wrong-author', async () => {
    const header = hf(sample, 'header', 'accept')
    header.revisionsResolved = [{ mode: 'accept', filter: { ids: ['2'], author: '甲' } }]
    await assert.rejects(apply(sample, sample.pm, { header }), /UNSAFE_ROUNDTRIP/)
  })
  await test('note-reordered', async () => {
    const notes = resolver.resolveNotes(
      multi.parsed.footnotes,
      [target(multi, 'footnote', '4')],
      'accept',
    )
    await assert.rejects(apply(multi, multi.pm, { footnotes: notes.reverse() }), /UNSAFE_ROUNDTRIP/)
  })
  await test('nested', async () => {
    const xml =
      '<w:ins w:author="甲" w:id="9"><w:del w:author="乙" w:id="10"><w:r/></w:del></w:ins>'
    assert.throws(
      () => api.applyRevisionResolutions(xml, [{ mode: 'reject', filter: { ids: ['9'] } }]),
      /UNSAFE_ROUNDTRIP/,
    )
  })
  await test('ambiguous', async () => {
    const xml = '<w:ins w:author="甲"><w:r/></w:ins>'.repeat(2)
    for (const filter of [
      { author: '甲' },
      { ids: undefined },
      { ids: [] },
      { date: 4 },
      { bad: 1 },
    ])
      assert.throws(
        () => api.applyRevisionResolutions(xml, [{ mode: 'accept', filter }]),
        /UNSAFE_ROUNDTRIP/,
      )
  })
  await test('move', async () => {
    const start = '<w:moveFromRangeStart w:id="32" w:name="pair"/>'
    const end = '<w:moveFromRangeEnd w:id="32"/>'
    const moved =
      '<w:moveFrom w:author="乙" w:id="4"><w:r><w:delText>old</w:delText></w:r></w:moveFrom>'
    const untouched =
      '<w:moveToRangeStart w:id="4" w:name="sibling"/><w:moveTo w:author="甲" w:id="7"><w:r><w:t>keep</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="4"/>'
    const xml = start + moved + end + untouched
    const notes = api.parseNotesXml(
      '<w:footnotes><w:footnote w:id="2"><w:p>' + xml + '</w:p></w:footnote></w:footnotes>',
      'footnote',
    )
    assert.equal(notes[0].richParas[0][0].del.move, 'pair')
    assert.equal(notes[0].richParas[0][1].ins.move, 'sibling')
    assert.equal(
      api.applyRevisionResolutions(xml, [{ mode: 'reject', filter: { ids: ['4'] } }]),
      '<w:r><w:t>old</w:t></w:r>' + untouched,
    )
  })
  await test('mixed-hf', async () => {
    const header = structuredClone(hf(sample, 'header', 'accept'))
    header.paras[0].runs[0].text = 'unrelated edit'
    await assert.rejects(apply(sample, sample.pm, { header }), /UNSAFE_ROUNDTRIP/)
  })
  await test('filters', async () => {
    const x = '<w:ins w:author="甲" w:id="1"><w:r/></w:ins>',
      y = '<w:del w:author="乙" w:id="2"><w:r/></w:del>'
    assert.equal(
      api.applyRevisionResolutions(x + y, [
        { mode: 'accept', filter: { author: '乙', type: 'deletion' } },
      ]),
      x,
    )
    assert.equal(api.applyRevisionResolutions(x + y, [{ mode: 'accept' }]), '<w:r/>')
    assert.throws(
      () => api.applyRevisionResolutions(x + x, [{ mode: 'accept', filter: { ids: ['1'] } }]),
      /UNSAFE_ROUNDTRIP/,
    )
    assert.throws(
      () => api.applyRevisionResolutions(x + y, [{ mode: 'accept', filter: { ids: ['1', '8'] } }]),
      /UNSAFE_ROUNDTRIP/,
    )
  })
  console.log(
    'passed',
    Object.values(report.checks).filter((x) => x.ok).length,
    '/',
    Object.keys(report.checks).length,
  )
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
