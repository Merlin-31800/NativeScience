const f=require('fs'),p=require('path'),assert=require('assert/strict'),{sha,make}=require('./gold.cjs')
const seven=process.env.QA_VERSION==='F7'
const six=seven||process.env.QA_VERSION==='V6'
const v5=six||['V5','F5'].includes(process.env.QA_VERSION)
const rc=six||['H','P4','V5','F5'].includes(process.env.QA_VERSION)
const q=p.resolve(__dirname,'../../.tmp/pr001-qa'),a=p.join(q,seven?'F7-src':six?'V6-src':v5?'V5-src':rc?'H-src':['F','native3'].includes(process.env.QA_VERSION)?'F-src':'A'),info=require(p.join(q,'freeze.json'))
if(v5)require('./seal.cjs');else if(rc)require('./rc.cjs');else if(['F','native3'].includes(process.env.QA_VERSION))require('./follow.cjs');else {
for(const [n,h] of Object.entries(info.hashes))assert.equal(sha(f.readFileSync(p.join(a,n))),h,n)
assert.equal(sha(f.readFileSync(p.join(a,'src/renderer/src/components/LibraryView.tsx'))),info.drift[0][1])}
const run=f.mkdtempSync(p.join(q,'run-')),rootDir=p.join(run,'library'),gold=make(rootDir)
console.log(run)
if(v5)require('./seal.cjs').track(run)
const ts=require('typescript')
require.extensions['.ts']=(m,path)=>{assert.ok(path.startsWith(a+p.sep));m._compile(ts.transpileModule(f.readFileSync(path,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,path)}
const main=n=>require(p.join(a,'src/main',n+'.ts'))
const {LibraryService}=main('library/LibraryService'),{PaperService}=main('paperReader/service')
const writes=[],network=[],ports={library:new LibraryService({rootDir}),root:p.join(run,'notes'),worker:rc?p.join(q,process.env.QA_VERSION,'main/paper-worker.js'):process.env.QA_VERSION==='native3'?p.join(q,'N3/main/paper-worker.js'):process.env.QA_VERSION==='F'?p.join(q,'F/main/paper-worker.js'):p.join(a,'candidate/main/paper-worker.js'),write:v=>writes.push(v)}
const deny=()=>{network.push('denied');throw Error('offline')}
global.fetch=require('net').Socket.prototype.connect=deny
const svc=new PaperService(ports),id=require('crypto').randomUUID, owner='a'.repeat(64)+':41', start={generation:0,revision:''}
const invoke=(op,data={},scope=start,who=owner,progress)=>svc.invoke({version:1,requestId:id(),op,...scope,...data},()=>who,progress)
const ok=r=>{assert.ok(r.ok,JSON.stringify(r.error));return r.result}
async function open(entry='blind.pdf',password){
 const {grant}=ok(await invoke('authorize',{entry}))
 const doc=ok(await invoke('open',{grant,password}))
 if(v5){assert.equal(doc.layout,seven?'native7':six?'native6':'native5');save(seven?'identity7':six?'identity6':'identity5',doc)}
 return doc
}
const scoped=({generation,revision,handle})=>(op,d,who,progress)=>invoke(op,d,{generation,revision,handle},who,progress)
const page=(call,page0,scale=1)=>call('getPage',{page0,rotation:0,scale}).then(ok)
const freeze=(call,...parts)=>call('freeze',{parts,separator:'\n'}).then(ok)
function save(name,data){f.writeFileSync(p.join(run,name+'.json'),JSON.stringify(data,null,2))}
module.exports={a,run,rootDir,gold,main,writes,network,ports,svc,id,owner,start,invoke,ok,open,scoped,page,freeze,save,assert,sha,f,p}