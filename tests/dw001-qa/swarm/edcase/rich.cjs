'use strict'
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const sha = (x) =>
  require('node:crypto').createHash('sha256').update(x).digest('hex')
const JSZip = require('jszip')
const source = require.resolve('./run.cjs'),
  driver = fs.readFileSync(source, 'utf8')
assert.equal(
  sha(driver),
  'e52bfaadfac83b5f78cec7de62a623273c9d549a42acca6ded522eecd86d1770',
)
const picture = require('../picturedesk/cases.cjs')[0].args.url
const chart = {
  kind: 'line',
  categories: ['0', '30', '60'],
  series: [
    { name: 'A1', values: [100, 62, 40] },
    { name: 'A2', values: [100, 45, 20] },
  ],
}
const steps = [
  {
    name: 'docx_create',
    args: { draft: true, content: '<h1>模拟研究</h1><p>PhaseAlpha112</p>' },
  },
  {
    name: 'docx_insert_picture',
    args: {
      afterBlockIndex: 1,
      url: picture,
      width: '220px',
      altText: 'A1A2 diagram',
    },
  },
  {
    name: 'docx_set_header_footer',
    args: { kind: 'header', text: 'StudyHeader321' },
  },
  {
    name: 'docx_insert_chart',
    args: { ...chart, afterBlockIndex: 2, title: 'ResultChart234' },
  },
  {
    name: 'docx_set_header_footer',
    args: { kind: 'footer', text: 'StudyFooter432 {PAGE} / {NUMPAGES}' },
  },
  {
    name: 'docx_insert_content',
    args: { afterBlockIndex: 3, html: '<p>PhaseBeta294</p>' },
  },
]
function probe() {
  const doc = window.__aidocs.editor.state.doc
  const charts = []
  doc.forEach((n) => {
    const c = n.attrs.chartDisplay
    if (c)
      charts.push({
        kind: c.kind,
        series: c.series.map(({ name, values }) => ({ name, values })),
        categories: c.categories,
      })
  })
  const pane = document.querySelector('[data-word-host]')
  return {
    charts,
    images: [...pane.querySelectorAll('.ProseMirror img')].map((img) => [
      img.naturalWidth,
      img.naturalHeight,
      img.complete,
    ]),
    text: pane.innerText.slice(-500),
    editable: window.__aidocs.editor.isEditable,
    dirty: window.__aidocs.hasUnsavedChanges(),
  }
}
const observe =
  'await wait(700);const rich=await read(' +
  JSON.stringify('(' + probe.toString() + ')()') +
  ");fs.writeFileSync(p.join(root,'probe.json'),JSON.stringify(rich,null,2));"
const extra =
  "if (index && awaiting && fs.existsSync(filePath))fs.copyFileSync(filePath,path.join(dir,'step-'+index+'.docx'),fs.constants.COPYFILE_EXCL)\n"
const base = driver
  .slice(0, driver.indexOf('const steps ='))
  .replace(
    'if (index === 1 && awaiting)',
    extra + 'if (index === 1 && awaiting)',
  )
const body = driver
  .slice(
    driver.indexOf('async function cold('),
    driver.indexOf("  const main = lines(dir, 'main.jsonl')"),
  )
  .replace(
    'const reopened = await launch(dir, true)',
    "const f=path.join(dir,'build/p7ui.cjs');fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace('const cold=await record',observe+'const cold=await record'));const reopened = await launch(dir,true)",
  )
  .replace(
    "fs.readFileSync(path.join(__dirname, 'ui.txt'), 'utf8')",
    "fs.readFileSync(path.join(__dirname, 'ui.txt'), 'utf8').replace('await poll(2)', 'await poll(2);'+observe)",
  )
  .replace(
    '请写一篇模拟研究，先保存初稿，再补一段结果。',
    '请写一篇模拟研究，插入示意图、页眉、折线图和含页码的页脚，再补一段结果。',
  )
const { run, cold } = require('node:vm').compileFunction(
  base + body + 'return {test,pass,build,input}};return {run,cold}',
  ['require', '__dirname', 'steps', 'observe'],
  { filename: source },
)(require, __dirname, steps, observe)
async function main() {
  const { test, pass, build, input } = await run(false)
  const { dir } = test
  const read = (f) => fs.readFileSync(path.join(dir, f))
  const json = (f) => JSON.parse(read(f))
  const log = (f) => read(f).toString().trim().split('\n').map(JSON.parse)
  const events = log('events.jsonl'),
    ipc = log('main.jsonl')
  const sent = ipc.filter((e) => e.event === 'sent')
  const issued = events.filter((e) => e.kind === 'issued'),
    receipts = events.filter((e) => e.kind === 'receipt')
  console.log(receipts)
  assert.equal(sent.length, 1)
  assert.deepEqual(
    issued.map((e) => e.name),
    steps.map((e) => e.name),
  )
  assert.deepEqual(
    receipts.map((e) => e.toolCallId),
    issued.map((e) => e.toolCallId),
  )
  const cmds = ipc.filter(
    (e) => e.event === 'mcp' && e.command === 'native_draft',
  )
  const saves = ipc.filter(
    (e) => e.event === 'invoke' && e.channel === 'docs:writing:save',
  )
  const writes = ipc.filter(
    (e) => e.event === 'writeAudit' && e.op === 'tx-prepare',
  )
  assert.deepEqual(
    cmds.map((e) => e.toolCallId),
    issued.slice(1).map((e) => e.toolCallId),
  )
  assert.equal(saves.length, steps.length - 1)
  assert.equal(writes.length, steps.length)
  const versions = []
  for (const [i, step] of steps.entries()) {
    const n = i + 1,
      bytes = read('step-' + n + '.docx'),
      hash = sha(bytes)
    assert.equal(writes[i].sha, hash)
    assert.equal(
      JSON.parse(receipts[i].output).status,
      i ? 'applied' : 'created',
    )
    if (i) {
      assert.equal(saves[i - 1].mode, 'auto')
      assert.equal(saves[i - 1].expected, versions[i - 1].hash)
      assert.equal(saves[i - 1].session, sent[0].sid)
    }
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true }),
      xml = await zip.file('word/document.xml').async('string')
    assert(xml.includes('PhaseAlpha112'))
    assert.equal(xml.includes('PhaseBeta294'), n === 6)
    const parts = Object.keys(zip.files)
    if (n >= 2) {
      const media = parts.filter((f) => /^word\/media\/.+\.png$/i.test(f))
      assert.equal(media.length, 1)
      assert.equal(
        await zip.file(media[0]).async('base64'),
        picture.split(',')[1],
      )
      assert(xml.includes('a:blip'))
    }
    if (n >= 3) {
      const f = parts.find((x) => /^word\/header.*\.xml$/.test(x))
      assert(
        xml.includes('w:headerReference') &&
          (await zip.file(f).async('string')).includes('StudyHeader321'),
      )
    }
    if (n >= 4) {
      const f = parts.find((x) => /^word\/charts\/chart.*\.xml$/.test(x))
      assert(
        xml.includes('c:chart') &&
          (await zip.file(f).async('string')).includes('ResultChart234'),
      )
    }
    if (n >= 5) {
      const f = parts.find((x) => /^word\/footer.*\.xml$/.test(x))
      const footer = await zip.file(f).async('string')
      assert(
        xml.includes('w:footerReference') &&
          footer.includes('StudyFooter432') &&
          /\bPAGE\b/.test(footer) &&
          footer.includes('NUMPAGES'),
      )
    }
    versions.push({ n, name: step.name, hash, ms: receipts[i].elapsedMs })
  }
  assert.deepEqual(read('workspace/old.docx'), input)
  const final = read('workspace/size.docx')
  assert.equal(sha(final), versions.at(-1).hash)
  const state = json('version-2.json')
  assert(
    !state.preview &&
      state.paneIds.length === 2 &&
      state.sameInstance &&
      state.editable &&
      !state.dirty &&
      state.alpha &&
      state.beta,
  )
  const history = json('history.json')
  assert(
    history.undone.alpha &&
      !history.undone.beta &&
      history.undone.dirty &&
      history.redone.beta,
  )
  const reopen = await cold(final, build)
  const probes = [
    json('probe.json'),
    JSON.parse(fs.readFileSync(path.join(reopen.dir, 'probe.json'))),
  ]
  console.log(probes)
  for (const p of probes) {
    assert.match(
      p.text,
      /StudyHeader321[\s\S]*PhaseAlpha112[\s\S]*ResultChart234[\s\S]*PhaseBeta294[\s\S]*StudyFooter432 1 \/ 1/,
    )
    assert(p.editable && !p.dirty)
    assert.deepEqual(p.charts, [chart])
    assert(p.images.some(([w, h, ok]) => w === 800 && h === 400 && ok))
  }
  const report = {
    mode: 'six writes, offline model, native desktop',
    build: sha(read('inputs.json')),
    versions,
    state,
    history,
    probes,
    reopen,
    checks: pass.checks,
  }
  fs.writeFileSync(
    path.join(dir, 'rich-report.json'),
    JSON.stringify(report, null, 2),
  )
  console.log(versions)
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
