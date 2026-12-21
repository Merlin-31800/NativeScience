// R8-32. Exercise the production desktop chat with the local offline model.
// Reuse the existing guarded desktop launcher without changing any app code or IPC.
'use strict'
const fs = require('node:fs')
const p = require('node:path')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { compileFunction } = require('node:vm')
const tests = p.resolve(__dirname, '../../..')
const sha = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex')
function load(file, hash, fn) {
  assert.equal(sha(file), hash)
  return compileFunction(fn(fs.readFileSync(file,'utf8')), ['require','__dirname','__filename'],
    {filename:file})(require,p.dirname(file),file)
}

async function run() {
  const test = require('./cases.cjs')[0]
  const fixture = process.argv[2] ? p.resolve(process.argv[2]) :
    p.resolve(tests,'../../snapshot/.tmp/dw001-qa-size-input-12c507e0/size.docx')
  if (process.argv[2]) {
    const rel = p.relative(process.cwd(),fs.realpathSync(fixture)).split(p.sep).join('/')
    assert(/^\.tmp\/(trycases|updesk|blackbox)\/run-[a-zA-Z0-9_-]+\/(seed\.docx|generate_image\.input\.docx|generate_image\.docx\.input)$/.test(rel))
    assert.equal(sha(fixture),process.argv[3],'pass the paired synthetic input hash')
  }
  const start = load(p.join(tests,'dw001-mx/loopback.cjs'),
    '14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1',
    src => src
      .replace('const fixtureHash=fixtures[fixture]', 'const fixtureHash='+JSON.stringify(sha(fixture)))
      .replace(/const source = fs.readFileSync\(path\.join.+/, 'const source=fs.readFileSync('+JSON.stringify(fixture)+')')
      .replace(/const basePrompt = .+/, 'const basePrompt = ' + JSON.stringify('DW001-R8 '+test.prompt))
      .replace(/const steps = [\s\S]*?let objectId/, 'const steps = '+JSON.stringify([['docx_generate_image',test.args]])+'\n  let objectId')
      .replace('const messages = body.messages', "audit('catalog',{names})\n    const messages = body.messages")
      .replace('const info = summarize(r.content,layout)', "audit('actual',{content:r.content})\n      const info = summarize(r.content,layout)")
      .replace('module.exports={start}', 'return start'))
  const scenario = fs.readFileSync(p.join(__dirname,'scenario.txt'),'utf8')
  const desktop = load(p.join(__dirname,'../desktop/run.cjs'),
    'cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376',
    src => src.slice(0,src.indexOf('async function verifyDocx'))
      .replace('"../integration/out"', '"out"')
      .replace('if (i === 1)', [
        'if (i === 2) {',
        ' const start = js.indexOf("await choose(18,")',
        ' const end = js.lastIndexOf("}catch(e){await shot")',
        ' assert(start>0 && end>start)',
        ' js = js.slice(0,start)+'+JSON.stringify(scenario)+'+js.slice(end)',
        '}',
        'if (i === 1)'
      ].join('\n'))+'return {copyBundle,launch,lines,originalHash,put}')
  if (!process.argv[2]) assert.equal(sha(fixture),desktop.originalHash)
  const handle = await start('read')
  try {
    const dir = handle.dir
    console.log(dir)
    desktop.copyBundle(dir,false)
    const pass = await desktop.launch(dir,false)
    const events = desktop.lines(dir,'events.jsonl')
    const main = desktop.lines(dir,'main.jsonl')
    const shown = JSON.parse(fs.readFileSync(p.join(dir,'result.json'),'utf8')).visible
    assert.match(shown,/失败[^\n]*docx_generate_image/)
    assert(events.some(e=>e.kind==='catalog' && e.names.includes('docx_generate_image')))
    assert(!events.some(e=>e.kind==='rejected'))
    const issued = events.filter(e=>e.kind==='issued')
    const receipts = events.filter(e=>e.kind==='receipt')
    assert.deepEqual(issued.map(e=>e.name),['docx_generate_image'])
    assert.deepEqual(issued[0].args,test.args)
    assert.deepEqual(receipts.map(e=>e.toolCallId),[issued[0].toolCallId])
    assert(events.some(e=>e.kind==='stop'&&e.reason==='single-call'))
    assert(!main.some(e=>['mcp','writeAudit','blocked'].includes(e.event)))
    const actual = events.filter(e=>e.kind==='actual')
    assert.equal(actual.length,1)
    await test.verify({before:fs.readFileSync(fixture),after:fs.readFileSync(handle.filePath),
      output:actual[0].content,side:'local'})
    assert.equal(sha(handle.filePath),handle.fixtureHash)
    const report = {negativeOnly:true,manifest:sha(p.join(dir,'inputs.json')),
      document:sha(handle.filePath),tool:issued[0].name,toolCallId:issued[0].toolCallId,
      elapsedMs:receipts[0].elapsedMs,output:actual[0].content,dirty:pass.dirty}
    desktop.put(p.join(dir,'verified-unavailable.json'),report)
    console.log(report)
  } finally {
    handle.close()
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
