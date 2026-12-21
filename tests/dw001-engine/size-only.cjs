// Synthetic DX experiment. Exercise the actual editor and TL textPatch, then reopen in a fresh process.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const esbuild = require('esbuild'),
  sha = (b) => require('node:crypto').createHash('sha256').update(b).digest('hex')
const [d, label, mode] = process.argv.slice(2)
assert(/^\.tmp[\\/]dw001-engine-[\w-]+$/.test(d) && /^[\w-]+$/.test(label))
const out = path.resolve(d, label),
  entry = out + '/entry.cjs'
const write = (n, data) => fs.writeFileSync(out + '/' + n + '.json', JSON.stringify(data, null, 2))
if (!mode) {
  fs.mkdirSync(out)
  const code = [
    "export * from './src/main/docx/headless/headlessDocument'",
    "export const ops=()=>import('./src/renderer/src/components/word/ai/format-ops')",
    "export const range=()=>import('./src/renderer/src/components/word/ai/writing-range')",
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
  write(
    'inputs',
    Object.fromEntries(
      Object.keys(meta.inputs)
        .filter((k) => fs.existsSync(k))
        .map((k) => [k, sha(fs.readFileSync(k))]),
    ),
  )
}
const api = require(entry),
  report = {
    node: process.version,
    esbuild: esbuild.version,
    bundle: sha(fs.readFileSync(entry)),
    cases: {},
  }
async function verify(name, item) {
  const input = fs.readFileSync(path.join(mode ? out : d + '/sizes', name + '.docx'))
  item.sha = sha(input)
  const doc = await api.openDocument(input)
  try {
    const { editor, parsed, mods } = doc
    const orig = parsed.blocks[1]
    const target = editor.state.doc.child(1)
    assert.equal(target.attrs.docxIndex, orig.docxIndex)
    const before = editor.state.doc
    item.prior = orig.runs
    assert.equal(sha(await api.saveDocument(doc)), item.sha)
    if (mode) {
      assert(orig.runs.every((r) => r.sizeHalfPoints === 32))
      return
    }
    const from = before.child(0).nodeSize + 1,
      to = from + target.content.size
    const op = {
      op: 'setFont',
      target: { scope: 'selection' },
      fontSize: 16,
      ...(name === 'combined' ? { color: '#224466' } : {}),
    }
    const req = {
      requestId: 'size1',
      ref: { docId: 'synthetic', generation: 1, workspaceId: 'dx', revision: 0 },
      target: { kind: 'anchor', anchor: { kind: 'range', storyId: 'body', from, to } },
      args: { ops: [op] },
    }
    const { parts } = await api.range(),
      { textPatch } = await api.ops()
    const apply = () => textPatch(editor, req, parts(editor.state.doc, from, to), false)
    item.result = apply()
    assert.equal(item.result.status, 'verified')
    const after = editor.state.doc
    assert.notEqual(before, after)
    item.generated = mods.convert.pmNodeToGeneratedBlock(after.child(1).toJSON()).runs
    assert.equal(apply().status, 'already')
    assert.equal(editor.state.doc, after)
    const bytes = await api.saveDocument(doc)
    item.saved = sha(bytes)
    fs.writeFileSync(out + '/' + name + '.docx', bytes, { flag: 'wx' })
    assert(editor.commands.undo())
    assert(before.eq(editor.state.doc))
    assert(editor.commands.redo())
    assert(after.eq(editor.state.doc))
  } finally {
    api.closeDocument(doc)
  }
}
;(async () => {
  for (const name of ['format', 'both', 'spaces', 'two', 'complex', 'rtl', 'combined']) {
    const item = (report.cases[name] = {}),
      t = performance.now()
    try {
      await verify(name, item)
    } catch (e) {
      item.failure = e.stack
      process.exitCode = 1
    }
    item.ms = performance.now() - t
    console.log(name, item.failure?.slice(0, 170) ?? 'ok', item.ms)
    write(mode ? 'cold' : 'run', report)
  }
})()
