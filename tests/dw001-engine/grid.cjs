const fs = require('node:fs'),
  p = require('node:path'),
  assert = require('node:assert/strict'),
  esbuild = require('esbuild')
const sha = (b) => require('node:crypto').createHash('sha256').update(b).digest('hex')
const [d, label] = process.argv.slice(2)
assert(/^\.tmp[\\/]dw001-engine-[\w-]+$/.test(d) && /^[\w-]+$/.test(label))
const out = p.resolve(d, label),
  entry = out + '/bundle.cjs'
fs.mkdirSync(out)
const code = [
  "export const manual=()=>import('./src/renderer/src/components/word/editor/table-ops')",
  "export const ed=()=>import('./src/renderer/src/components/word/editor/table-properties')",
  "export const format=()=>import('./src/renderer/src/components/word/ai/format-tables')",
  "export * from './src/packages/docx-engine'",
  "export * from './src/main/docx/headless/headlessDocument'",
  "export const tl=()=>import('./src/renderer/src/components/word/ai/inherit-formatting')",
].join('\n')
const meta = esbuild.buildSync({
  stdin: { contents: code, resolveDir: process.cwd() },
  tsconfig: 'tsconfig.json',
  platform: 'node',
  bundle: true,
  sourcemap: 'inline',
  supported: { 'dynamic-import': false },
  packages: 'external',
  outfile: entry,
  metafile: true,
  logLevel: 'error',
}).metafile
const write = (n, o) => fs.writeFileSync(out + '/' + n + '.json', JSON.stringify(o, null, 2))
write(
  'inputs',
  Object.fromEntries(
    Object.keys(meta.inputs)
      .filter((k) => fs.existsSync(k))
      .map((k) => [k, sha(fs.readFileSync(k))]),
  ),
)
const api = require(entry),
  report = {
    node: process.version,
    esbuild: esbuild.version,
    bundle: sha(fs.readFileSync(entry)),
    cases: [],
  }
async function run() {
  for (const name of [
    'pair',
    'first',
    'last',
    'full',
    'orphan',
    'ragged',
    'fmt',
    'fmtFull',
    'adjacent',
    'gap',
    'ed-fmt',
    'ed-fmtFull',
    'ed-gap',
    'ed-adjacent',
    'ed-skip',
    'anchor',
    'attr',
    'wrap',
    'insert',
    'delete',
    'complex',
    'missing',
    'transition',
    'format',
    'inherited',
    'gap-row0',
    'gap-row1',
    'gap-row3',
    'adjacent-row0',
    'adjacent-row1',
    'adjacent-row3',
  ]) {
    const bytes = fs.readFileSync(p.join(d, name + '.docx')),
      start = performance.now()
    let doc
    const item = { name, sha: sha(bytes), probes: [] }
    report.cases.push(item)
    try {
      doc = await api.openDocument(bytes)
      item.open = performance.now() - start
      const tl = await api.tl(),
        cv = doc.mods.convert,
        tables = []
      doc.editor.state.doc.forEach((n, pos) => {
        if (n.type.name === 'docTable') tables.push({ n, pos })
      })
      for (const { n, pos } of tables) {
        const shape = n.toJSON().content.map((r) => r.content?.length || 0)
        for (const width of [3, 4]) {
          const next = {
            type: 'docTable',
            content: shape.map(() => ({
              type: 'docTableRow',
              content: Array.from({ length: width }, () => ({
                type: 'docTableCell',
                content: [{ type: 'docParagraph', content: [{ type: 'text', text: 'X' }] }],
              })),
            })),
          }
          let error
          try {
            tl.inheritTableFormatting(n, next, { anchor: true })
          } catch (e) {
            error = e.stack
          }
          assert(!error || !error.includes('Index -1'))
          item.probes.push({ pos, shape, width, error })
        }
      }
      const args = { doc, cv, tables, item, bytes, name }
      if (['transition', 'format', 'inherited'].includes(name) || name.includes('-row'))
        await additional(args)
      else if (['insert', 'delete', 'complex'].includes(name)) await structural(args)
      else if (name.startsWith('ed-')) await verifyEd(args)
      else if (name === 'wrap' || name === 'anchor' || name === 'attr') await verifyImage(args)
      else await verify(args)
    } catch (e) {
      item.failure = e.stack
      process.exitCode = 1
    } finally {
      if (doc) api.closeDocument(doc)
      item.ms = performance.now() - start
      write('report', report)
      console.log(
        name,
        item.probes.map((t) => t.error?.split('\n')[0] ?? 'ok'),
        item.failure?.slice(0, 146) || '',
        item.ms,
      )
    }
  }
}
run()
async function verify({ doc, cv, tables, item, bytes, name }) {
  const format = await api.format()
  assert(tables.length > 0)
  const at = name === 'fmt' ? 8 : name === 'fmtFull' ? 9 : 0
  const { n, pos } = tables[at]
  const source = (i) => doc.parsed.blocks.find((b) => b.docxIndex === i && !b.hidden)?.table
  const orig = source(n.attrs.docxIndex)
  const get = () => cv.inspectPmTable(doc.editor.state.doc.nodeAt(pos).toJSON(), orig)
  const read = performance.now()
  const grid = get()
  item.read = performance.now() - read
  write(name + '-grid', grid)
  item.geometry = [
    grid.rows,
    grid.cols,
    grid.headerRows,
    grid.cells.length,
    grid.covered.length,
    grid.missing.length,
    grid.issues,
  ]
  const req = {
    target: {
      kind: 'anchor',
      anchor: { storyId: 'body', kind: 'cell', from: pos, to: pos + n.nodeSize },
    },
    args: { ops: [{ op: 'setThreeLineTable', headerRows: 2 }] },
    requestId: 'dx',
    ref: { workspaceId: 'local', docId: 'synthetic', generation: 1, revision: 1, sessionId: 'dx' },
  }
  const before = doc.editor.state.doc
  const stale = { ...req, target: { ...req.target, anchor: { ...req.target.anchor, from: -1 } } }
  assert.throws(() => format.tablePatch(doc.editor, stale, false, source), /STALE_RANGE/)
  assert.equal(before, doc.editor.state.doc)
  assert.deepEqual(grid, api.inspectTableGrid(orig))
  if (['orphan', 'ragged', 'skip', 'missing'].includes(name)) {
    assert(grid.issues.length)
    if (name === 'missing' || name === 'ragged') {
      const saved = await api.saveDocument(doc)
      assert.equal(sha(saved), sha(bytes))
      item.exactOriginal = true
      if (name === 'missing') {
        assert.deepEqual(grid.missing, [{ row: 1, col: 4 }])
        const hole = n.child(1).lastChild
        assert.equal(hole.attrs.gridGap, true)
        const bad = structuredClone(doc.editor.getJSON())
        bad.content[0].content[1].content.at(-1).content = [
          { type: 'docParagraph', content: [{ type: 'text', text: '禁止补格' }] },
        ]
        assert.throws(() => cv.pmDocToSavePlan(bad, doc.parsed.blocks), /UNSAFE_ROUNDTRIP/)
        fs.writeFileSync(out + '/missing.docx', saved)
      }
    }
    assert.equal(format.tablePatch(doc.editor, req, false, source).status, 'unsupported')
    assert.equal(before, doc.editor.state.doc)
    return
  }
  assert.deepEqual(grid.issues, [])
  assert.equal(grid.headerRows, 2)
  assert.equal(grid.cols * grid.rows, grid.cells.length + grid.covered.length)
  if (name === 'first') {
    assert.match(grid.cells[0].borders.top.source, /DxParent/)
    assert.equal(grid.cells[0].borders.left.value.style, 'nil')
    assert.match(grid.cells[1].borders.right.source, /DxChild.firstRow/)
    assert.equal(grid.cells[1].borders.top.value.szEighths, 0)
    assert.equal(api.inspectTableGrid(orig.rows.at(-1).at(-1).nestedTables[0], 1).depth, 1)
  }
  const savedBefore = await api.saveDocument(doc)
  item.unchanged = sha(savedBefore) === sha(bytes)
  assert.equal(item.unchanged, true)
  const dry = format.tablePatch(doc.editor, { ...req, mode: 'dryRun' }, false, source)
  assert.equal(dry.status, 'preview')
  assert.equal(before, doc.editor.state.doc)
  const start = performance.now()
  const result = format.tablePatch(doc.editor, req, false, source)
  item.apply = performance.now() - start
  item.result = result
  assert.equal(result.status, 'verified')
  const after = doc.editor.state.doc
  assert.equal(format.tablePatch(doc.editor, req, true, source).status, 'already')
  assert.equal(after, doc.editor.state.doc)
  const hot = get()
  write(name + '-hot', hot)
  assert(doc.editor.commands.undo())
  assert(before.eq(doc.editor.state.doc))
  assert(doc.editor.commands.redo())
  assert(after.eq(doc.editor.state.doc))
  const t = performance.now()
  const saved = await api.saveDocument(doc)
  item.save = performance.now() - t
  fs.writeFileSync(out + '/' + name + '.docx', saved)
  item.saved = sha(saved)
  const cold = performance.now()
  const reopened = await api.openDocument(saved)
  item.reopen = performance.now() - cold
  try {
    const lookup = (i) => reopened.parsed.blocks.find((b) => b.docxIndex === i && !b.hidden)?.table
    const other = reopened.editor.state.doc.nodeAt(pos)
    const actual = cv.inspectPmTable(other.toJSON(), lookup(other.attrs.docxIndex))
    write(name + '-cold', actual)
    assert.deepEqual(actual, hot)
    assert.equal(format.tablePatch(reopened.editor, req, false, lookup).status, 'already')
    assert.equal(sha(await api.saveDocument(reopened)), sha(saved))
  } finally {
    api.closeDocument(reopened)
  }
}
async function verifyEd({ doc, cv, tables, item, bytes, name }) {
  const ed = await api.ed()
  const key = name.slice(3)
  const { n, pos } = tables[key === 'fmt' ? 8 : key === 'fmtFull' ? 9 : 0]
  const src = doc.parsed.blocks.find((b) => b.docxIndex === n.attrs.docxIndex).table
  const read = () => cv.inspectPmTable(doc.editor.state.doc.nodeAt(pos).toJSON(), src)
  const grid = read()
  item.geometry = [
    grid.rows,
    grid.cols,
    grid.headerRows,
    grid.cells.length,
    grid.covered.length,
    grid.missing.length,
    grid.issues,
  ]
  const editor = doc.editor
  editor.commands.setTextSelection(pos + 4)
  const apply = () =>
    ed.applyTablePreset({ kind: 'threeLine' })(editor.state, (tr) => editor.view.dispatch(tr))
  const before = editor.state.doc
  if (key === 'skip') {
    assert.equal(grid.missing.length, 1)
    assert.equal(grid.missing[0].col, 0)
    assert.equal(grid.missing[0].row, grid.rows - 1)
    assert.equal(await apply(), false)
    assert.equal(editor.state.doc, before)
    assert.equal(sha(await api.saveDocument(doc)), sha(bytes))
    return
  }
  assert.deepEqual(grid.issues, [])
  const start = performance.now()
  assert.equal(await apply(), true)
  item.apply = performance.now() - start
  const actual = editor.state.doc
  assert.notEqual(before, actual)
  const hot = read()
  assert.equal(await apply(), true)
  assert.equal(editor.state.doc, actual)
  const t = performance.now()
  const saved = await api.saveDocument(doc)
  item.save = performance.now() - t
  fs.writeFileSync(out + '/' + name + '.docx', saved)
  const time = performance.now()
  const cold = await api.openDocument(saved)
  item.reopen = performance.now() - time
  try {
    const other = cold.editor.state.doc.nodeAt(pos)
    assert.deepEqual(
      cv.inspectPmTable(
        other.toJSON(),
        cold.parsed.blocks.find((b) => b.docxIndex === other.attrs.docxIndex).table,
      ),
      hot,
    )
    assert.equal(sha(await api.saveDocument(cold)), sha(saved))
  } finally {
    api.closeDocument(cold)
  }
}
async function verifyImage({ doc, cv, item, bytes, name }) {
  const imgs = []
  doc.editor.state.doc.forEach((n, pos) => {
    if (n.attrs.blockType === 'image') imgs.push({ n, pos })
  })
  assert.equal(imgs.length, 2)
  const { n, pos } = imgs[0]
  const index = n.attrs.docxIndex
  const original = doc.parsed.blocks.find((b) => b.docxIndex === index)
  item.input = [index, n.attrs.imageWidthPx, n.attrs.imageHeightPx, n.attrs.imageWrap]
  assert.equal(sha(await api.saveDocument(doc)), sha(bytes))
  const t = performance.now()
  const state = doc.editor.state
  const change = state.tr.setNodeMarkup(pos, undefined, {
    ...n.attrs,
    imageWidthPx: 2520000 / 9525,
    imageHeightPx: 1260000 / 9525,
  })
  doc.editor.view.dispatch(change)
  const saved = await api.saveDocument(doc)
  item.save = performance.now() - t
  fs.writeFileSync(out + '/' + name + '.docx', saved)
  const time = performance.now()
  const cold = await api.openDocument(saved)
  item.reopen = performance.now() - time
  try {
    const attrs = cold.editor.state.doc.nodeAt(pos).attrs
    item.dimensions = [attrs.docxIndex, attrs.imageWidthPx, attrs.imageHeightPx, attrs.imageWrap]
    assert.equal(attrs.docxIndex, index)
    assert.equal(attrs.imageWrap, n.attrs.imageWrap)
    assert.equal(attrs.imageWidthPx, 2520000 / 9525)
    assert.equal(attrs.imageHeightPx, 1260000 / 9525)
    assert.equal(sha(await api.saveDocument(cold)), sha(saved))
  } finally {
    api.closeDocument(cold)
  }
  const size = { widthPx: 91.44, heightPx: 100 }
  assert.throws(
    () => api.patchImageParagraphXml(original.originalXml + original.originalXml, size),
    /UNSAFE_ROUNDTRIP/,
  )
  assert.throws(
    () => api.patchImageParagraphXml(original.originalXml, { ...size, widthPx: -1 }),
    /UNSAFE_ROUNDTRIP/,
  )
}

async function structural({ doc, cv, tables, item, bytes, name }) {
  const { editor } = doc,
    ed = await api.manual()
  const { n, pos } = tables[0]
  const json = n.toJSON()
  const good = cv.inspectPmTable(json)
  const cross = structuredClone(json)
  cross.content[0].content[0].attrs.rowspan = 1
  cross.content[0].content[1].attrs.rowspan = 2
  cross.content[1].content[0].attrs.colspan = 2
  assert.match(cv.inspectPmTable(cross).issues[0].reason, /intersecting/)
  assert.throws(() => cv.pmTableToModel(cross), /UNSAFE_ROUNDTRIP/)
  const stale = structuredClone(editor.getJSON())
  stale.content.find((b) => b.type === 'docTable').attrs.docxIndex = -1
  assert.throws(() => cv.pmDocToSavePlan(stale, doc.parsed.blocks), /UNSAFE_ROUNDTRIP/)
  const invalid = structuredClone(json)
  invalid.content[0].content[0].attrs.rowspan = 99
  assert.throws(() => cv.pmTableToModel(invalid), /UNSAFE_ROUNDTRIP/)
  const original = editor.state.doc
  const bottom = pos + 1 + n.child(0).nodeSize + n.child(1).nodeSize
  editor.commands.setTextSelection(bottom + 3)
  // Isolate the initial headless setContent transaction from this user action.
  editor.view.dispatch(require('@tiptap/pm/history').closeHistory(editor.state.tr))
  const action =
    name === 'delete'
      ? require('@tiptap/pm/tables').deleteRow
      : ed.insertRowsOrColumns(1, 'below', 720)
  assert(action(editor.state, (tr) => editor.view.dispatch(tr)))
  const changed = editor.state.doc
  assert(editor.commands.undo())
  assert(editor.state.doc.eq(original))
  assert(editor.commands.redo())
  assert(editor.state.doc.eq(changed))
  if (name === 'complex') {
    await assert.rejects(() => api.saveDocument(doc), /UNSAFE_ROUNDTRIP/)
    assert(editor.commands.undo())
    assert.equal(sha(await api.saveDocument(doc)), sha(bytes))
    return
  }
  const saved = await api.saveDocument(doc)
  fs.writeFileSync(out + '/' + name + '.docx', saved)
  const cold = await api.openDocument(saved)
  try {
    const grid = cv.inspectPmTable(cold.editor.state.doc.nodeAt(pos).toJSON())
    item.rows = grid.rows
    assert.equal(grid.rows, good.rows + (name === 'delete' ? -1 : 1))
    assert.equal(grid.cols, good.cols)
    assert.equal(grid.headerRows, 2)
    assert.deepEqual(grid.issues, [])
    assert.equal(cold.editor.state.doc.nodeAt(pos).textContent, changed.nodeAt(pos).textContent)
  } finally {
    api.closeDocument(cold)
  }
}

async function additional({ doc, cv, tables, item, bytes, name }) {
  const { editor } = doc
  const source = (i) => doc.parsed.blocks.find((b) => b.docxIndex === i && !b.hidden)
  const start = performance.now()
  if (name === 'format') {
    const paragraphs = doc.parsed.blocks.slice(0, 3)
    item.indents = paragraphs.map((b) => [b.charIndentInfo, b.format?.indentFirstLine])
    assert.deepEqual(
      paragraphs.map((b) => b.charIndentInfo.effective.firstLine),
      [200, 200, 0],
    )
    assert.deepEqual(
      paragraphs.map((b) => b.charIndentInfo.direct?.firstLine),
      [undefined, undefined, 0],
    )
    assert.deepEqual(
      paragraphs.map((b) => b.charIndentInfo.styleIds.firstLine),
      ['QBase', 'QBase', undefined],
    )
    assert.deepEqual(
      paragraphs.map((b) => b.format?.indentFirstLine),
      [640, 600, undefined],
    )
    assert.equal(sha(await api.saveDocument(doc)), sha(bytes))
    return
  }
  if (name === 'transition') {
    let image
    editor.state.doc.forEach((n, pos) => {
      if (!image && n.attrs.blockType === 'image') image = { n, pos }
    })
    const { n, pos } = image
    assert.equal(n.attrs.anchorLine.styleId, 'Normal')
    const updated = {
      ...n.attrs,
      imageWrap: 'square-left',
      imageWidthPx: 2520000 / 9525,
      imageHeightPx: 1260000 / 9525,
    }
    editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, updated))
    const hot = editor.state.doc.nodeAt(pos).attrs
    const saved = await api.saveDocument(doc)
    fs.writeFileSync(out + '/' + name + '.docx', saved)
    const cold = await api.openDocument(saved)
    try {
      const attrs = cold.editor.state.doc.nodeAt(pos).attrs
      item.anchor = [
        hot.anchorLine.styleId,
        attrs.anchorLine?.styleId,
        attrs.imageWrap,
        attrs.docxIndex,
      ]
      assert.deepEqual(attrs.anchorLine, hot.anchorLine)
      assert.equal(attrs.imageWrap, 'square-left')
      assert.equal(attrs.docxIndex, n.attrs.docxIndex)
    } finally {
      api.closeDocument(cold)
    }
    return
  }
  const { n, pos } = tables[0]
  const before = editor.state.doc
  if (name === 'inherited') {
    const fmt = await api.format()
    const req = {
      target: {
        kind: 'anchor',
        anchor: { storyId: 'body', kind: 'cell', from: pos, to: pos + n.nodeSize },
      },
      args: { ops: [{ op: 'setThreeLineTable', headerRows: 2 }] },
      requestId: 'dx',
      ref: {
        workspaceId: 'local',
        docId: 'synthetic',
        generation: 1,
        revision: 1,
        sessionId: 'dx',
      },
    }
    const history = require('@tiptap/pm/history')
    item.undo = [history.undoDepth(editor.state)]
    item.response = fmt.tablePatch(editor, req, false, (i) => source(i)?.table)
    item.undo.push(history.undoDepth(editor.state))
    assert.equal(item.response.status, 'already')
    fs.writeFileSync(out + '/inherited.docx', await api.saveDocument(doc))
    assert.equal(item.undo[0], item.undo[1])
    assert.equal(before, editor.state.doc)
    assert.equal(sha(await api.saveDocument(doc)), sha(bytes))
    return
  }
  const row = Number(name.at(-1))
  const invoke = (r) =>
    doc.mods.ops.executeOps(editor, [
      { op: 'insertTableRow', row: r, target: { blockIndexes: [0] } },
    ])
  assert.equal(invoke(-1).ok, false)
  assert.equal(before, editor.state.doc)
  const result = invoke(row)
  assert(result.ok, result.error)
  const table = editor.state.doc.nodeAt(pos)
  item.hot = table.toJSON().content.map((r) => r.attrs.repeatHeader)
  item.apply = performance.now() - start
  const saved = await api.saveDocument(doc)
  fs.writeFileSync(out + '/' + name + '.docx', saved)
  const cold = await api.openDocument(saved)
  try {
    const opened = cold.editor.state.doc.nodeAt(pos)
    item.cold = opened.toJSON().content.map((r) => r.attrs.repeatHeader)
    item.grid = cold.parsed.blocks.find(
      (b) => b.docxIndex === opened.attrs.docxIndex,
    ).table.colWidthsTwips
    assert.deepEqual(item.hot, [true, true, row === 0, false, false])
    assert.deepEqual(item.cold, item.hot)
    assert.deepEqual(item.grid, [1600, 1600, 1600, 1600, 1600])
    assert.equal(cv.inspectPmTable(opened.toJSON()).issues.length, 0)
  } finally {
    api.closeDocument(cold)
  }
  assert(editor.commands.undo())
  assert(before.eq(editor.state.doc))
  assert.equal(sha(await api.saveDocument(doc)), sha(bytes))
}
