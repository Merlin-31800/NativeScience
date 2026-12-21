'use strict'
// Windows-only isolated desktop test. Exercises the real application UI, permissions, tools and file writes.
// The provider is an offline, scripted loopback server; see ../docapproval.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const { compileFunction } = require('node:vm')
const sha = (data) =>
  require('node:crypto').createHash('sha256').update(data).digest('hex')
const JSZip = require('jszip')
const root = path.resolve(__dirname, '../../../..')
const source = require.resolve('../docapproval/run.cjs')
const driver = fs.readFileSync(source, 'utf8')
assert.equal(
  sha(driver),
  'e521a694ef67680264b9af827fb776b1de2d6af75f187c7cfba00f08f74ac4ad',
)
const boundary = driver.indexOf('const seedFile')
assert(boundary > 0)
// Withhold the next model reply until the rendered first revision has been observed.
// This tests the visible state while the turn remains in progress, not just its final result.
const gate = `
if (index === 1 && awaiting) {
  const deadline = Date.now() + 14500
  while (!fs.existsSync(path.join(dir,'version-1.json'))) {
    if (Date.now() > deadline || res.destroyed) return fail(408)
    await new Promise(r=>setTimeout(r,60))
  }
}
`
const before = driver
  .slice(0, boundary)
  .replace(
    ".replace('../integration/out','out')",
    fs.existsSync(path.join(root, 'out'))
      ? ".replace('../integration/out','out')"
      : '',
  )
  .replace(
    "    return s.slice(0,s.indexOf('module.exports='))",
    `    s=s.replace("const message={role:'assistant',...reply(body)}",${JSON.stringify(gate)}+"const message={role:'assistant',...reply(body)}")
    return s.slice(0,s.indexOf('module.exports='))`,
  )
assert(before.includes('version-1.json'))
const { start, copyBundle, launch, lines } = compileFunction(
  before + 'return {start, copyBundle, launch, lines}',
  ['require', '__dirname'],
  { filename: source },
)(require, path.dirname(source))
const steps = [
  {
    name: 'docx_create',
    args: { draft: true, content: '<h1>模拟研究</h1><p>PhaseAlpha112</p>' },
  },
  {
    name: 'docx_insert_content',
    args: { afterBlockIndex: 1, html: '<p>PhaseBeta294</p>' },
  },
]
async function cold(bytes, build) {
  const dir = fs.mkdtempSync(path.join(root, '.tmp', 'dw001-loopback-'))
  console.log('Fresh profile', dir)
  for (const n of ['home', 'profile', 'workspace'])
    fs.mkdirSync(path.join(dir, n))
  const file = path.join(dir, 'workspace/size.docx')
  fs.writeFileSync(file, bytes, { flag: 'wx' })
  assert.deepEqual(copyBundle(dir, true), build)
  const reopened = await launch(dir, true)
  assert.equal(reopened.cold.hash, sha(bytes))
  assert.equal(reopened.cold.dirty, false)
  assert(reopened.cold.editable)
  assert.match(reopened.cold.text, /PhaseAlpha112[\s\S]*PhaseBeta294/)
  assert.deepEqual(fs.readFileSync(file), bytes)
  return { dir, hash: sha(bytes), openUpperMs: reopened.upperMs }
}
async function run(blank) {
  fs.mkdirSync(path.join(root, '.tmp'), { recursive: true })
  const input = fs.readFileSync(path.join(__dirname, '../onedata/draft.docx'))
  const test = await start(
    input,
    steps,
    'DW001-R8 请写一篇模拟研究，先保存初稿，再补一段结果。',
  )
  const { dir } = test
  console.log('Isolated artifacts', dir)
  let pass, build
  try {
    build = copyBundle(dir, false)
    if (blank) fs.writeFileSync(path.join(dir, 'blank-first'), 'yes')
    const boot = path.join(dir, 'build/boot.cjs')
    const needle = 'wc.send=(k,...args)=>{'
    const before = fs.readFileSync(boot, 'utf8').replace(
      "log('invoke',row)",
      `if (channel === 'docs:writing:save') Object.assign(row,{mode:a.mode,auto:a.mode==='auto',expected:a.expectedDiskHash,session:a.ref?.sessionId})
      log('invoke',row)`,
    )
    assert(before.includes(needle))
    fs.writeFileSync(
      boot,
      before.replace(
        needle,
        needle +
          `
   if(k==='docs:draft-saved'){
    const d=args[0]
    log('draft-saved',{sid:d.sessionId,id:d.requestId,sha:hash(d.data),file:d.filePath,actual:hash(fs.readFileSync(d.filePath))})
   }
  `,
      ),
    )
    const file = path.join(dir, 'build/p7ui.cjs')
    const template = fs.readFileSync(file, 'utf8')
    const end = template.indexOf("  await click(id('desktop-right'))")
    assert(end > 0)
    fs.writeFileSync(
      file,
      template.slice(0, end) +
        fs.readFileSync(path.join(__dirname, 'ui.txt'), 'utf8'),
    )
    pass = await launch(dir, false)
  } finally {
    test.close()
  }
  const main = lines(dir, 'main.jsonl')
  const model = lines(dir, 'events.jsonl')
  const sent = main.filter((e) => e.event === 'sent')
  assert.equal(sent.length, 1)
  const sid = sent[0].sid
  assert(sid)
  assert.equal(model.find((e) => e.kind === 'stop')?.reason, 'sequence-ended')
  const issued = model.filter((e) => e.kind === 'issued')
  const receipts = model.filter((e) => e.kind === 'receipt')
  assert.deepEqual(
    issued.map((e) => e.name),
    steps.map((e) => e.name),
  )
  assert.deepEqual(
    receipts.map((e) => e.toolCallId),
    issued.map((e) => e.toolCallId),
  )
  const payloads = receipts.map((e) => JSON.parse(e.output))
  assert.deepEqual(
    payloads.map((p) => p.status),
    ['created', 'applied'],
  )
  assert.equal(payloads[1].blocks, 3)
  const draft = main.find((e) => e.event === 'draft-saved')
  assert.equal(draft.sid, sid)
  assert.equal(draft.id, issued[0].toolCallId)
  assert.equal(draft.file, test.filePath)
  assert.equal(draft.sha, draft.actual)
  const live = main.filter(
    (e) => e.event === 'mcp' && e.command === 'native_draft',
  )
  assert.equal(live.length, 1)
  assert.equal(live[0].sessionId, sid)
  assert.equal(live[0].toolCallId, issued[1].toolCallId)
  assert(
    main.some(
      (e) =>
        e.event === 'mcp-result' &&
        e.transport === live[0].transport &&
        e.ok &&
        e.mutated,
    ),
  )
  const saves = main.filter(
    (e) => e.event === 'invoke' && e.channel === 'docs:writing:save',
  )
  assert.equal(saves.length, 1)
  assert.equal(saves[0].mode, 'auto')
  assert.equal(saves[0].expected, draft.sha)
  assert.equal(saves[0].session, sid)
  assert(main.indexOf(saves[0]) > main.indexOf(live[0]))
  const writes = main.filter(
    (e) => e.event === 'writeAudit' && e.op === 'tx-prepare',
  )
  assert.equal(writes.length, 2)
  assert.equal(
    main.filter(
      (e) => e.event === 'writeAudit' && e.op === 'tx-close' && e.code === 0,
    ).length,
    2,
  )
  assert.deepEqual(
    fs.readFileSync(path.join(test.workspace, 'old.docx')),
    input,
  )
  const versions = []
  const read = (name) =>
    JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'))
  const initial = blank ? read('initial-word') : null
  for (const n of [1, 2]) {
    const state = read('version-' + n)
    const data = fs.readFileSync(path.join(dir, 'version-' + n + '.docx'))
    assert.equal(writes[n - 1].sha, sha(data))
    if (n === 2)
      assert.equal(
        writes[1].old,
        sha(fs.readFileSync(path.join(dir, 'version-1.docx'))),
      )
    assert.equal(state.file, test.filePath)
    assert.equal(state.session, sid)
    assert.equal(state.panes, 1)
    assert.equal(state.paneIds.length, 2)
    assert.equal(state.bars.length, 1)
    assert(
      !state.preview &&
        state.editable &&
        state.sameInstance &&
        !state.dirty &&
        state.alpha,
    )
    assert.equal(state.beta, n === 2)
    assert(
      state.buttons > 2 &&
        state.ribbon.width > 170 &&
        state.surface.height > 40,
    )
    assert(
      state.chat.width > 80 &&
        state.chat.x + state.chat.width <= state.pane.x + 1,
    )
    if (initial) {
      assert.deepEqual(state.paneIds, initial.paneIds)
      assert.deepEqual(state.bars, initial.bars)
      assert.deepEqual(state.tabs, initial.tabs)
    }
    if (n === 2) {
      assert(state.undo)
      assert.deepEqual(fs.readFileSync(test.filePath), data)
    } else {
      assert.equal(sha(data), draft.sha)
      assert(state.at <= Date.parse(issued[1].at))
    }
    const zip = await JSZip.loadAsync(data, { checkCRC32: true })
    const xml = await zip.file('word/document.xml').async('string')
    assert(xml.includes('PhaseAlpha112'))
    assert.equal(xml.includes('PhaseBeta294'), n === 2)
    const start = Date.parse(issued[n - 1].at)
    versions.push({
      ...state,
      sha256: sha(data),
      png: 'version-' + n + '.png',
      sentToCaptureMs: state.at - start,
      writeStartMs: Number(writes[n - 1].time) - start,
    })
  }
  assert.notEqual(versions[0].sha256, versions[1].sha256)
  const history = read('history')
  assert(
    history.undone.alpha &&
      !history.undone.beta &&
      history.undone.dirty &&
      history.undone.editable,
  )
  assert(history.redone.alpha && history.redone.beta && history.redone.editable)
  const reopen = await cold(fs.readFileSync(test.filePath), build)
  const report = {
    buildManifestSha: sha(fs.readFileSync(path.join(dir, 'inputs.json'))),
    mode: 'offline scripted model, native desktop and editor',
    blank,
    singleSubmission: true,
    autoSave: saves[0],
    unchangedInput: true,
    checks: pass.checks,
    versions,
    history,
    reopen,
  }
  fs.writeFileSync(
    path.join(dir, 'report.json'),
    JSON.stringify(report, null, 2),
  )
  console.log(report)
}
async function main() {
  const mode = process.argv[2] || 'both'
  assert(['blank', 'auto', 'both'].includes(mode))
  if (mode !== 'blank') await run(false)
  if (mode !== 'auto') await run(true)
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
