// Run from the repository root: node tests/dw001-qa/swarm/create.cjs
// The renderer comparison uses the real tools for rejections and real parsers for
// accepted content. Successful file creation is tested separately with local storage.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { performance } = require('node:perf_hooks')
const esbuild = require('esbuild')
const JSZip = require('jszip')
const { JSDOM, VirtualConsole } = require('jsdom')
const { bundle } = require('../paired-tools.cjs')

const out = path.resolve('.tmp/create')
fs.mkdirSync(out, { recursive: true })
const dir = fs.mkdtempSync(path.join(out, 'run-'))
const digest = (data) => crypto.createHash('sha256').update(data).digest('hex')
const invalid = [
  '<tool_response>oops</tool_response>',
  '',
  '  ',
  'plain {"index":1,"type":"paragraph"}',
  '{"key": "value"}',
  '[1,2]',
  '```json\n{"key":"value"}\n```',
]
const valid = [
  '<h1>Report</h1><p>Only <b>second</b> and <i>third</i>.</p>',
  '<p>Alpha<span data-tab></span>Beta</p>',
  '<table><tr><td>A</td><td>B</td></tr></table>',
  '{not JSON} is ordinary text.',
  'first\n\nsecond',
]
const cases = [...valid, ...invalid]
async function renderer(local) {
  const js = await bundle(
    local,
    (r) => "export {parseHtmlFragment} from './" + r + "/ai/protocol';",
  )
  const dom = new JSDOM('<!doctype html><body/>', {
    url: 'https://example.invalid/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  })
  const w = dom.window
  Object.assign(w, { TextEncoder, TextDecoder, structuredClone })
  let editor
  try {
    w.eval(js)
    const api = w.app
    editor = new api.Editor({ extensions: api.editorExtensions, content: '<p>Old</p>' })
    const before = JSON.stringify(editor.getJSON())
    const ids = { bullet: null, ordered: null }
    const results = []
    for (const content of cases) {
      const reject = invalid.includes(content)
      const call = { name: 'create_document', input: { title: 'Test', type: 'docx', content } }
      const samples = []
      let value
      for (let i = 0; i < 11; i++) {
        const start = performance.now()
        value = reject
          ? await api.executeTool(editor, call, ids)
          : api.parseHtmlFragment(content, ids)
        samples.push(performance.now() - start)
        if (reject) {
          assert.equal(value.isError, true)
          assert.equal(value.mutated, false)
        } else assert.ok(value.length > 0)
        assert.equal(JSON.stringify(editor.getJSON()), before)
      }
      results.push({
        content,
        layer: reject ? 'renderer rejection' : 'restricted HTML parser',
        value: JSON.parse(JSON.stringify(value)),
        firstMs: samples[0],
        warmMs: samples.slice(1),
      })
    }
    return { bundle: digest(js), results }
  } finally {
    editor?.destroy()
    w.close()
  }
}

async function registryTest() {
  const packages = [
    'docx-engine',
    'font-metrics',
    'i18n',
    'ui',
    'electron-utils',
    'agent-core',
    'ai-provider',
  ]
  const outfile = path.join(dir, 'registry.mjs')
  await esbuild.build({
    outfile,
    platform: 'node',
    bundle: true,
    packages: 'external',
    format: 'esm',
    alias: {
      '@shared': path.resolve('src/shared'),
      '@main': path.resolve('src/main'),
      '@agent': path.resolve('src/main/agent'),
      ...Object.fromEntries(
        packages.map((k) => ['@genoffice/' + k, path.resolve('src/packages', k)]),
      ),
    },
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export {ToolRegistry} from './src/main/agent/tools/ToolRegistry'
        export {docxCreateTool} from './src/main/agent/tools/docxTools'
        export {DocxStorage} from './src/main/docx/storage'
        export {setDesktopCapabilities} from './src/main/agent/runtime/desktopCapabilities'
        export {openDocument,closeDocument} from './src/main/docx/headless/headlessDocument'
        export {buildBlankDocx} from './src/packages/docx-engine'
      `,
    },
  })
  const api = await import(require('node:url').pathToFileURL(outfile).href)
  const registry = new api.ToolRegistry()
  registry.registerTool(api.docxCreateTool)
  const writes = [],
    focus = [],
    calls = []
  const broker = new api.DocxStorage({
    library: dir,
    recovery: dir,
    scope: () => ({ workspaceId: 'w', root: dir }),
    owns: (wc) => wc === 1,
    pick: async () => null,
    saved: (file, source) => writes.push([file, source]),
  })
  api.setDesktopCapabilities({
    notifyFocusWordDoc: (file) => focus.push(file),
    isDocsEditorReady: () => false,
    runDocsCommandForPath(name, file, args, context) {
      assert.equal(args.sessionId, context.sessionId)
      assert.equal(args.requestId, context.toolCallId)
      calls.push(name)
      return broker.tool(name, file, args)
    },
  })
  const old = path.join(dir, 'old.docx')
  fs.writeFileSync(old, await api.buildBlankDocx())
  const before = digest(fs.readFileSync(old))
  const id = () => crypto.randomUUID()
  const live = await broker.open(1, {
    mode: 'path',
    sessionId: 's',
    workspaceId: 'w',
    path: old,
    requestId: id(),
  })
  assert.equal(live.ok, true)
  const active = await broker.activate(1, {
    action: 'activate',
    requestId: id(),
    ref: live.ref,
    grantId: live.grantId,
  })
  assert.equal(active.ok, true)
  const invoke = (filePath, content, toolCallId = id()) =>
    registry.executeTool(
      'docx_create',
      { filePath, content },
      { workspaceRoot: dir, sessionId: 's', toolCallId },
    )
  const records = []
  try {
    const deniedPath = path.join(dir, 'denied.docx')
    for (const [changes, code] of [
      [{ sessionId: '' }, 'NO_SESSION'],
      [{ signal: AbortSignal.abort() }, 'Tool execution aborted before invocation'],
    ]) {
      const denied = await registry.executeTool(
        'docx_create',
        { filePath: deniedPath, content: valid[0] },
        { workspaceRoot: dir, sessionId: 's', toolCallId: id(), ...changes },
      )
      assert.equal(denied.error, code)
    }
    assert.ok(!fs.existsSync(deniedPath))
    for (const content of invalid) {
      const target = path.join(dir, 'rejected.docx')
      const response = await invoke(target, content)
      assert.equal(response.error, 'INVALID_INPUT', 'expected protocol rejection: ' + content)
      assert.ok(!fs.existsSync(target))
    }
    assert.deepEqual([calls, writes, focus], [[], [], []])
    for (const [i, content] of valid.entries()) {
      const target = path.join(dir, i + '.docx')
      const key = id()
      const start = performance.now()
      const response = await invoke(target, content, key)
      const elapsedMs = performance.now() - start
      assert.equal(response.error, undefined)
      const bytes = fs.readFileSync(target)
      const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string')
      const doc = await api.openDocument(bytes)
      try {
        const text = doc.editor.state.doc.textContent
        assert.equal(
          text,
          ['ReportOnly second and third.', 'Alpha\tBeta', 'AB', valid[3], 'firstsecond'][i],
        )
        if (i === 0) {
          assert.match(xml, /<w:b[ />]/)
          assert.match(xml, /<w:i[ />]/)
          assert.equal(doc.editor.state.doc.firstChild.type.name, 'docHeading')
        }
        if (i === 1) assert.match(xml, /<w:tab[ />]/)
        if (i === 2) assert.match(xml, /<w:tbl[ >]/)
        records.push({ content, key, elapsedMs, text, hash: digest(bytes), xml: digest(xml) })
      } finally {
        api.closeDocument(doc)
      }
      assert.deepEqual(await invoke(target, content, key), response)
      assert.equal((await invoke(target, '<p>Do not overwrite</p>')).error, 'TARGET_EXISTS')
      assert.equal(digest(fs.readFileSync(target)), digest(bytes))
      assert.equal(broker.get(1)?.ref.docId, live.ref.docId)
      assert.equal(digest(fs.readFileSync(old)), before)
      assert.deepEqual(writes[i], [target, 'tool'])
      assert.equal(focus[i], target)
      assert.equal(writes.length, i + 1)
      assert.equal(focus.length, i + 1)
    }
    return { records, calls, writes, focus, old: before, bundle: digest(fs.readFileSync(outfile)) }
  } finally {
    broker.forget(1)
    api.setDesktopCapabilities()
  }
}

async function main() {
  const upstream = await renderer(false)
  const local = await renderer(true)
  // Keep full parser output, including table-format differences, in the evidence.
  function contentTree(node) {
    return Array.isArray(node)
      ? node.map(contentTree)
      : {
          type: node.type,
          text: node.text,
          marks: node.marks,
          level: node.attrs?.level,
          content: node.content?.map(contentTree),
        }
  }
  // Two versions use distinct internal table snapshot encodings. Assert every
  // public attribute, tolerating only absent, inert upstream defaults.
  const nullDefaults = new Set(
    'adjustRightInd autoSpace borderPad collapsed indentFirstLineChars keepLines keepNext kinsoku markColor markHighlight markSize mirrorIndents overflowPunctDirect shadingPattern styleSpaceAfterAuto styleSpaceBeforeAuto suppressAutoHyphens suppressLineNumbers tblPara textAlignment topLinePunct widowControl wordWrapDirect cellMerge collapsedBw fitText noWrap styleBorders styleFill tcPrChange rawTblPrEx tblPrExChange trPrChange continuationCells tblCaption tblDescription tblGridChange tblPrChange tblRowBandSize'.split(
      ' ',
    ),
  )
  const falseDefaults = new Set(
    'bidiInherited hideMark permEditable tcPrEdited widthPct cantSplitEdited bordersFromStyle tblAltEdited tblDrawFixed tblDxaWidth tblOverWide'.split(
      ' ',
    ),
  )
  const differences = []
  function compareNode(actual, expected) {
    assert.equal(actual.type, expected.type)
    const a = { ...actual.attrs },
      b = { ...expected.attrs }
    if (actual.type === 'docTable')
      for (const k of ['originalFormatting', 'originalStructure']) {
        assert.ok(JSON.parse(a[k]))
        assert.ok(JSON.parse(b[k]))
        if (a[k] !== b[k]) differences.push(k)
        delete a[k]
        delete b[k]
      }
    for (const k of Object.keys(b)) {
      if (
        !(k in a) &&
        ((b[k] === null && nullDefaults.has(k)) || (b[k] === false && falseDefaults.has(k)))
      ) {
        differences.push(actual.type + '.' + k)
        delete b[k]
      }
    }
    assert.deepEqual(a, b)
    assert.deepEqual(
      { ...actual, attrs: null, content: null },
      { ...expected, attrs: null, content: null },
    )
    assert.equal(actual.content?.length, expected.content?.length)
    actual.content?.forEach((n, j) => compareNode(n, expected.content[j]))
  }
  for (const [i, row] of local.results.entries()) {
    const expected = upstream.results[i].value
    if (invalid.includes(row.content)) assert.deepEqual(row.value, expected)
    else {
      assert.deepEqual(contentTree(row.value), contentTree(expected))
      if (row.content.startsWith('<table>'))
        row.value.forEach((n, j) => compareNode(n, expected[j]))
      else assert.deepEqual(row.value, expected)
    }
  }
  const registry = await registryTest()
  fs.writeFileSync(
    path.join(dir, 'result.json'),
    JSON.stringify({ upstream, local, registry, differences }, null, 2),
  )
  for (const [name, side] of Object.entries({ upstream, local })) {
    for (const layer of ['restricted HTML parser', 'renderer rejection']) {
      const values = side.results
        .filter((r) => r.layer === layer)
        .flatMap((r) => r.warmMs)
        .sort((a, b) => a - b)
      console.log(
        name,
        layer,
        'n',
        values.length,
        'median ms',
        (values[values.length / 2 - 1] + values[values.length / 2]) / 2,
      )
    }
  }
  console.log(
    'Renderer content/rejection cases:',
    cases.length,
    'Local save/reopen:',
    registry.records.length,
    dir,
  )
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
