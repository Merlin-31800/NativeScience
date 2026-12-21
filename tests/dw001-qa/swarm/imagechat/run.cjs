// R8 image_search. Exercise the production desktop chat with the local offline model.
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
  const test = require('../imagedesk/cases.cjs')[0]
  const fixture = p.resolve(tests,'../../integration/.tmp/trycases/run-mIPXIS/seed.docx')
  assert.equal(sha(fixture),'15ca7e7ad6c2f70620a1e75dbccec4052730e4a5a3da5e2bd1c5160d2b9af610')
  const start = load(p.join(tests,'dw001-mx/loopback.cjs'),
    '14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1',
    src => src
      .replace('const fixtureHash=fixtures[fixture]', 'const fixtureHash='+JSON.stringify(sha(fixture)))
      .replace(/const source = fs.readFileSync\(path\.join.+/, 'const source=fs.readFileSync('+JSON.stringify(fixture)+')')
      .replace(/const basePrompt = .+/, 'const basePrompt = ' + JSON.stringify('DW001-R8 '+test.prompt))
      .replace(/const steps = [\s\S]*?let objectId/, 'const steps = '+JSON.stringify([['docx_image_search',test.proposal]])+'\n  let objectId')
      .replace('const messages = body.messages', "audit('catalog',{names})\n    const messages = body.messages")
      .replace('const info = summarize(r.content,layout)', "audit('actual',{content:r.content})\n      const info = summarize(r.content,layout)")
      .replace('module.exports={start}', 'return start'))
  const scenario = fs.readFileSync(p.join(__dirname,'scenario.txt'),'utf8')
    .replace('IMAGE_CASE',JSON.stringify({proposal:test.proposal,args:test.args}))
  const desktop = load(p.join(__dirname,'../desktop/run.cjs'),
    'cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376',
    src => src.slice(0,src.indexOf('async function verifyDocx'))
      .replace('if (i === 1)', [
        'if (i === 2) {',
        ' const start = js.indexOf("await choose(18,")',
        ' const end = js.lastIndexOf("}catch(e){await shot")',
        ' assert(start>0 && end>start)',
        ' js = js.slice(0,start)+'+JSON.stringify(scenario)+'+js.slice(end)',
        '}',
        'if (i === 1)'
      ].join('\n'))+'return {copyBundle,launch,lines,put}')
  const handle = await start('read')
  try {
    const dir = handle.dir
    console.log(dir)
    desktop.copyBundle(dir,false)
    const q = encodeURIComponent(test.args.query)
    const urls = [
      'https://duckduckgo.com/?q='+q,
      'https://duckduckgo.com/i.js?l=us-en&o=json&q='+q+'&vqd=123-456',
    ]
    // Only the two synthetic HTTP responses are supplied in memory. Every
    // other request stays subject to the launcher's loopback-only policy.
    function provider(urls, images, role, log) {
      if (role !== 'agent') return
      const guardedFetch = globalThis.fetch
      let index = 0
      globalThis.fetch = async (input, init) => {
        const url = String(input.url || input)
        if (url !== urls[index]) return guardedFetch(input, init)
        const method = init?.method || input.method || 'GET'
        log('imageHTTP', { url, method })
        if (method !== 'GET' || init?.body) throw Error('unexpected image request')
        if (++index === 1) return new Response('vqd="123-456"')
        return Response.json({ results: images })
      }
    }
    fs.appendFileSync(p.join(dir,'build/guard.cjs'),
      '\n;('+provider+')('+JSON.stringify(urls)+','+JSON.stringify(test.images)+',role,log)\n')
    const pass = await desktop.launch(dir,false)
    const events = desktop.lines(dir,'events.jsonl')
    const main = desktop.lines(dir,'main.jsonl')
    const shown = JSON.parse(fs.readFileSync(p.join(dir,'result.json'),'utf8')).visible
    assert.match(shown,/本地固定序列已停止，请核对实际工具记录。/)
    const calls = desktop.lines(dir,'agent.jsonl').filter(e=>e.event==='imageHTTP')
    assert.deepEqual(calls.map(e=>e.url),urls)
    assert.equal(main.filter(e=>e.event==='ipc' && e.channel==='agent:respond-approval' && e.ok).length,1)
    assert(events.some(e=>e.kind==='catalog' && e.names.includes('docx_image_search')))
    assert(!events.some(e=>e.kind==='rejected'))
    const issued = events.filter(e=>e.kind==='issued')
    const receipts = events.filter(e=>e.kind==='receipt')
    assert.deepEqual(issued.map(e=>e.name),['docx_image_search'])
    assert.deepEqual(issued[0].args,test.proposal)
    assert.deepEqual(receipts.map(e=>e.toolCallId),[issued[0].toolCallId])
    assert(events.some(e=>e.kind==='stop'&&e.reason==='single-call'))
    assert(!main.some(e=>['mcp','writeAudit','blocked'].includes(e.event)))
    const actual = events.filter(e=>e.kind==='actual')
    assert.equal(actual.length,1)
    await test.verify({before:fs.readFileSync(fixture),after:fs.readFileSync(handle.filePath),
      output:actual[0].content.split('\n\n[Guidance: In your next response,')[0],side:'local'})
    assert.equal(sha(handle.filePath),handle.fixtureHash)
    const report = {syntheticHTTP:true,calls,manifest:sha(p.join(dir,'inputs.json')),
      document:sha(handle.filePath),tool:issued[0].name,toolCallId:issued[0].toolCallId,
      chatMs:pass.chatMs,approvalToVisibleMs:pass.approvalToVisibleMs,receiptMs:receipts[0].elapsedMs,output:actual[0].content,dirty:pass.dirty}
    desktop.put(p.join(dir,'verified-imagechat.json'),report)
    console.log(report)
  } finally {
    handle.close()
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
