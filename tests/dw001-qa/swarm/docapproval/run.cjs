// Isolated Electron, real non-selection chat, authorization and file transaction.
// Only the local model response and native workspace picker are fixtures.
'use strict'
const fs = require('node:fs')
const p = require('node:path')
const { createHash } = require('node:crypto')
const assert = require('node:assert/strict')
const { compileFunction } = require('node:vm')
const JSZip = require('jszip')
const project = p.resolve(__dirname, '../../../..')
const sha = b => createHash('sha256').update(b).digest('hex')
function load(rel, hash, transform) {
  const f = p.join(project, rel), bytes = fs.readFileSync(f)
  assert.equal(sha(bytes), hash, f)
  return compileFunction(transform(bytes.toString()), ['require', '__dirname', '__filename'], {filename:f})(require,p.dirname(f),f)
}
function replace(s,start,end,inject) {
  const a=s.indexOf(start),b=s.indexOf(end,a+1)
  assert(a>=0 && b>a,start)
  return s.slice(0,a)+inject+s.slice(b)
}
const {copyBundle,launch,lines} = load('tests/dw001-qa/swarm/desktop/run.cjs',
  'cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376',
  s => s.slice(0,s.indexOf('async function verifyDocx')).replace('../integration/out','out') + 'return {copyBundle,launch,lines}')
const start = load('tests/dw001-mx/loopback.cjs',
  '14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1',s=>{
    s=replace(s,'async function start','  const dir =',[
      'async function start(source,items,prompt) {',
      "const root=path.resolve(__dirname,'../..'),fixture='size',scenario='docapproval'",
      'const fixtureHash=sha(source)',
    ].join('\n')+'\n')
    s=replace(s,'  fs.writeFileSync(filePath,source','  const audit =',[
      "fs.writeFileSync(path.join(workspace,'old.docx'),source,{flag:'wx'})",
      "if(items[0].name!=='docx_create')fs.writeFileSync(filePath,source,{flag:'wx'})"
    ].join('\n')+'\n')
    s=replace(s,'  const block =','  let awaiting,',"  const steps=items.map(({name,args})=>[name,{...args,filePath}])\n")
    s=replace(s,'      const info = summarize(r.content','    if (index===steps.length)',[
      "      const output=r.content.split('\\n\\n[Guidance: In your next response,')[0]",
      "      audit('receipt',{toolCallId:r.tool_call_id,step:index,elapsedMs:Date.now()-awaiting.at,output})",
      '      awaiting=undefined',
      '    }'
    ].join('\n')+'\n')
    s=s.replace("return {content:'本地固定序列已停止，请核对实际工具记录。'}","return {content:'DW001-END '+reason}")
      .replace('    const [name,args] = steps[index]',"    audit('available',{names});const [name,args] = steps[index]")
    return s.slice(0,s.indexOf('module.exports='))+'return start'
  })
const seedFile = p.resolve(project,'../integration/.tmp/blackbox/run-f7KG3g/seed.docx')
async function run({input, steps, prompt, verify}) {
  assert(Buffer.isBuffer(input) && typeof verify==='function' && steps.length)
  for (const step of steps) assert(/^docx_[a-z_]+$/.test(step.name) && !('filePath' in step.args))
  const edit=await start(input,steps,'DW001-R8 '+prompt)
  const dir=edit.dir
  console.log('docapproval',dir)
  let pass
  try {
    copyBundle(dir,false)
    const script=p.join(dir,'build/p7ui.cjs')
    const preamble=replace(fs.readFileSync(script,'utf8'),"  await click(id('desktop-right'))","  if(mode==='multi')",'')
    fs.writeFileSync(script,preamble.slice(0,preamble.indexOf("  if(mode==='multi')")) + fs.readFileSync(p.join(__dirname,'ui.txt'),'utf8'))
    pass=await launch(dir,false)
  } finally { edit.close() }
  const log=lines(dir,'events.jsonl')
  const issued=log.filter(e=>e.kind==='issued')
  const receipts=log.filter(e=>e.kind==='receipt')
  assert.equal(log.find(e=>e.kind==='stop')?.reason,'sequence-ended')
  assert.deepEqual(issued.map(x=>x.name),steps.map(x=>x.name))
  assert.deepEqual(receipts.map(x=>x.toolCallId),issued.map(x=>x.toolCallId))
  assert.equal(new Set(issued.map(x=>x.toolCallId)).size,steps.length)
  for (const [i,s] of steps.entries()) {
    const output=receipts[i].output
    assert(output && output.trim(),output)
    if(!s.rejected)assert(!/GRANT_DENIED|INVALID_INPUT|IO_FAILED|NO_ANCHOR|LIVE_DOCUMENT/.test(output),output)
    if(s.expect!==undefined) assert.equal(output,s.expect)
  }
  const after=fs.readFileSync(edit.filePath)
  assert.equal(sha(fs.readFileSync(p.join(edit.workspace,'old.docx'))),sha(input))
  await JSZip.loadAsync(after,{checkCRC32:true})
  const main=lines(dir,'main.jsonl')
  assert.equal(main.filter(r=>r.event==='sent').length,1)
  const writes=main.filter(x=>x.event==='writeAudit')
  assert.equal(main.filter(r=>r.event==='ipc' && r.channel==='agent:respond-approval' && r.ok).length,pass.decisions.length)
  const commits = writes.filter(w=>w.op==='tx-close')
  if (sha(input)!==sha(after) || steps[0].name==='docx_create') {
    assert(commits.length && commits.every(w=>w.code===0))
    assert.equal(writes.filter(w=>w.op==='tx-prepare').at(-1)?.sha,sha(after))
    const opened=main.find(r=>r.event==='invoke' && r.channel==='docs:writing:open')
    assert(opened && main.indexOf(opened)>main.indexOf(commits.at(-1)), 'target opened before commit')
    assert.equal(pass.doc.name,'size.docx')
  } else {
    assert.equal(commits.length,0)
    assert(!pass.doc.pane)
  }
  await verify({before:input,after,pass,receipts,output:receipts.at(-1).output,side:'local',root:dir})
  const report={dir,manifest:sha(fs.readFileSync(p.join(dir,'inputs.json'))),before:sha(input),after:sha(after),
    issued,receipts,pass,writes,output:receipts.at(-1).output}
  fs.writeFileSync(p.join(dir,'verified.json'),JSON.stringify(report,null,2),{flag:'wx'})
  console.log(JSON.stringify(report))
  return report
}
function seed() {
  const b=fs.readFileSync(seedFile)
  assert.equal(sha(b),'8cc8772abde294a348ebf99a92158bdac763d6f015de46d375da3f86e2f01e58')
  return b
}
async function runCase(c,bytes){
  const name='docx_'+({get_document_context:'get_context',create_document:'create'}[c.name]||c.name)
  const input=bytes ?? Buffer.from(c.seed?await c.seed(seed()):seed())
  const args={...(c.localArgs||c.args)}
  return run({input,steps:[{name,args}],prompt:c.prompt,verify:c.verify})
}
async function main(lanes){
  if (!lanes.length) return run({input:seed(),prompt:'请在工作区 size.docx 第一段后插入 B。',steps:[
    {name:'docx_insert_content',args:{afterBlockIndex:0,html:'<p>B</p>'},expect:'applied'}
  ],verify:async({after,pass})=>{
    assert.deepEqual(pass.doc.text.split(/\s+/),['left','B','middle','right'])
    const xml=await (await JSZip.loadAsync(after)).file('word/document.xml').async('string')
    assert.deepEqual(Array.from(xml.matchAll(/<w:t(?: [^>]*)?>(.*?)<\/w:t>/g),m=>m[1]),['left','B','middle','right'])
  }})
  for(const lane of lanes){
    assert(/^[a-z]+$/.test(lane))
    for(const c of require('../'+lane+'/cases.cjs')) await runCase(c)
  }
}
module.exports={run,runCase}
if(require.main===module)main(process.argv.slice(2)).catch(e=>{console.error(e);process.exitCode=1})