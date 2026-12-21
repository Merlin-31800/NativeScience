'use strict'
// Windows only. --offline uses the existing loopback fixture. --live opens a new
// private application profile and gives only the installed CLI its own login path.
const fs = require('node:fs'), p = require('node:path'), assert = require('node:assert/strict')
const {compileFunction} = require('node:vm'), {createHash}=require('node:crypto')
const JSZip = require('jszip')
const sha=b=>createHash('sha256').update(b).digest('hex')
const project=p.resolve(__dirname,'../../../..'), tmp=p.join(project,'.tmp')
const live=process.argv[2]==='--live'
assert(['--live','--offline'].includes(process.argv[2]),'Specify --offline or --live')
const cases=process.argv.slice(3)
if(!cases.length)cases.push('closed','deny','allow')
assert(cases.every(c=>['closed','deny','allow'].includes(c)))
function load(rel,digest,change,extra={}){
 const file=require.resolve(rel), src=fs.readFileSync(file)
 assert.equal(sha(src),digest)
 return compileFunction(change(src.toString()),['require','__dirname','__filename',...Object.keys(extra)],{filename:file})(require,p.dirname(file),file,...Object.values(extra))
}
const txt=n=>fs.readFileSync(p.join(__dirname,n),'utf8')
const before=(s,key)=>{assert(s.includes(key));return s.slice(0,s.indexOf(key))}
const cliEnv={}
if(live){
 const cli=p.join(process.env.LOCALAPPDATA,'Programs','CodexCLI','bin','codex.exe')
 assert(fs.realpathSync(cli)===cli && fs.lstatSync(cli).isFile())
 cliEnv.QA_CLI=cli
 cliEnv.QA_HOME=process.env.CODEX_HOME||p.join(process.env.USERPROFILE,'.codex')
 assert(p.isAbsolute(cliEnv.QA_HOME))
 cliEnv.QA_DIGEST=sha(fs.readFileSync(cli))
}
const {copyBundle,launch,lines}=load('../desktop/run.cjs','cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376',s=>
 before(s,'async function verifyDocx')
 .replace('../integration/out',live||fs.existsSync(p.join(project,'out'))?'out':'../integration/out')
 .replace('p.join(__dirname, "launch.ps1")','p.join(__dirname, "../cxdesktop/launch.ps1")')
 .replace('const env = {','const env = { ...(!cold ? cliEnv : {}),')
 +"return {copyBundle,launch,lines}",{cliEnv})
const startOffline=live?null:load('../docapproval/run.cjs','e521a694ef67680264b9af827fb776b1de2d6af75f187c7cfba00f08f74ac4ad',s=>before(s,'const seedFile')+'return start')
function fresh(){
 const dir=fs.mkdtempSync(p.join(tmp,'dw001-loopback-'))
 for(const k of ['home','profile','workspace'])fs.mkdirSync(p.join(dir,k))
 return {dir,filePath:p.join(dir,'workspace','size.docx')}
}
function install(dir,decision){
 const file=n=>p.join(dir,'build',n)
 const edit=(name,fn)=>{const src=fs.readFileSync(file(name),'utf8');const changed=fn(src);assert.notEqual(src,changed);fs.writeFileSync(file(name),changed)}
 edit('boot.cjs',s=>s.replace('42000','210000').replace('wc.send=(k,...args)=>{','wc.send=(k,...args)=>{'+txt('audit.txt'))
 .replace('error:x.error,output:x.result?.output','failed:!!x.error')
 .replace("error:String(e).replaceAll(root,'<run>').slice(0,180)","error:e.name")
 .replace("error:String(e.stack||e).replaceAll(root,'<run>').slice(0,1100)","error:e.name,location:e.stack?.split('\\n').filter(x=>/^ +at .*p7ui.cjs/.test(x)).map(x=>x.slice(-14))"))
 if(live)edit('guard.cjs',s=>before(s,"if(role==='agent'){")+s.slice(s.indexOf('const inside='))
 .replace('if(inside(f,root)){',"if(!write&&f===process.env.QA_CLI&&/^(stat|access|lstat|exists)/.test(op))return\n if(inside(f,root)){")
 .replace("require('node:module').syncBuiltinESMExports()",txt('spawn.txt')+"\nrequire('node:module').syncBuiltinESMExports()"))
 edit('p7ui.cjs',s=>before(s,"  await click(id('desktop-right'))")
 .replace("const shot=async label=>{","const shot=async label=>{ if(true)return;")
 .replace("async({wc,root,check})","async({wc,root,check,trace:bus})")
 +'const live='+live+', decision='+JSON.stringify(decision)+'\n'+txt('ui.txt'))
}
async function run(decision){
 fs.mkdirSync(tmp,{recursive:true})
 const selection=decision!=='closed'
 const bytes=fs.readFileSync(p.join(project,selection?'../integration/.tmp/dw001-qa-size-input-12c507e0/size.docx':'../integration/.tmp/blackbox/run-f7KG3g/seed.docx'))
 assert.equal(sha(bytes),selection?'f8cdad8a7fc8104d6427c4053fda5680f26cd647a45a0ca5819c6f1c33a45317':'8cc8772abde294a348ebf99a92158bdac763d6f015de46d375da3f86e2f01e58')
 const prompt=live&&selection?'请先看看选中文字现在是几磅，然后把它改成 16 磅。其他地方别动，拒绝后就停，告诉我是否已经保存。':selection?'仅调用一次 docx_apply_ops，把当前 size.docx 选区的字号改为 16 磅。参数 filePath 用当前文档路径，ops 只包含 { "op":"setFont","fontSize":16,"target":{"scope":"selection"}}。不预演，不读文件，不调用任何其他工具。拒绝则立即停止，不重试。完成后用一句中文简述实际工具结果。':'这是合成测试，请只调用一次 docx_insert_content 修改工作区根目录中已有的 size.docx，在第一个段落后添加单独一段 B。参数 afterBlockIndex 为 0，html 为 <p>B</p>，filePath 为 size.docx。不要调用其他工具，不要读取文件。若授权被拒绝立即停止，不得重试。根据实际工具结果用一句中文说明是否成功。'
 const edit=live?fresh():await startOffline(bytes,[selection?{name:'docx_apply_ops',args:{ops:[{op:'setFont',target:{scope:'selection'},fontSize:16}]}}:{name:'docx_insert_content',args:{afterBlockIndex:0,html:'<p>B</p>'}}],'DW001-R8 '+prompt)
 const {dir,filePath}=edit
 console.log(decision,dir)
 if(live){
  fs.writeFileSync(filePath,bytes,{flag:'wx'})
  // The inherited launcher requires a port. No loopback service runs in live mode.
  fs.writeFileSync(p.join(dir,'launch.json'),JSON.stringify({baseURL:'http://127.0.0.1:65534',filePath,prompt}))
 }
 let pass,inputs
 try{
  inputs=copyBundle(dir,false)
  install(dir,decision)
  pass=await launch(dir,false)
 }finally{edit.close?.()}
 const main=lines(dir,'main.jsonl'),agent=lines(dir,'agent.jsonl')
 assert.equal(main.filter(x=>x.event==='sent').length,1)
 if(selection){const receipt=main.filter(x=>x.event==='mcp-result'); assert.equal(receipt.length,live?2:1);if(live)assert(!receipt[0].mutated);assert.equal(!!receipt.at(-1).mutated,decision==='allow')}
 if(live)for(const logs of selection?[main,agent]:[agent])assert(logs.some(x=>x.event==='appServerLaunched'))
 const after=fs.readFileSync(filePath)
 const zipped=await JSZip.loadAsync(after,{checkCRC32:true})
 const xml=await zipped.file('word/document.xml').async('string')
 const contents=Array.from(xml.matchAll(/<w:t(?: [^>]*)?>(.*?)<\/w:t>/g),m=>m[1])
 const writes=main.filter(x=>x.event==='writeAudit')
 const allow=decision!=='deny'
 assert.equal(writes.filter(x=>x.op==='tx-close'&&x.code===0).length,Number(allow))
 if(selection){
  const origin=await JSZip.loadAsync(bytes)
  const prev=await origin.file('word/document.xml').async('string')
  const idx=prev.indexOf('乙组：')
  assert(idx>0)
  const expected=prev.slice(0,idx)+prev.slice(idx).replaceAll('<w:sz w:val="28"/>','<w:sz w:val="32"/>')
  assert.notEqual(prev,expected)
  assert.equal(xml,allow?expected:prev)
  for(const n of Object.keys(origin.files))if(!origin.files[n].dir&&n!=='word/document.xml')assert((await zipped.file(n).async('nodebuffer')).equals(await origin.file(n).async('nodebuffer')))
 }else assert.deepEqual(contents,allow?['left','B','middle','right']:['left','middle','right'])
 if(allow)assert.equal(writes.find(x=>x.op==='tx-prepare')?.sha,sha(after))
 else {assert.equal(writes.length,0);assert(bytes.equals(after))}
 const cold=fresh()
 fs.writeFileSync(cold.filePath,after,{flag:'wx'})
 assert.deepEqual(copyBundle(cold.dir,true),inputs)
 const reopened=await launch(cold.dir,true)
 if(selection)assert.deepEqual(reopened.cold.glyphs,pass.glyphs)
 else assert.deepEqual(reopened.cold.text.split(/\s+/),contents)
 assert(fs.readFileSync(cold.filePath).equals(after))
 const report={live,decision,cli:cliEnv.QA_DIGEST,pass,before:sha(bytes),after:sha(after),cold:cold.dir,reopenMs:reopened.upperMs}
 fs.writeFileSync(p.join(dir,'verified.json'),JSON.stringify(report,null,2))
 console.log('PASS',JSON.stringify(report,(k,v)=>k==='glyphs'?undefined:v))
}
;(async()=>{for(const d of cases)await run(d)})().catch(e=>{console.error(e.stack);process.exitCode=1})
