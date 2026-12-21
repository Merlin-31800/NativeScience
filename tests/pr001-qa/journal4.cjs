const {ports,save,rootDir,assert,f,p,ok,id,svc,sha,writes}=require('./base.cjs')
const {stamp}=require('./repeat4.cjs'),{q}=require('./rc.cjs')
const tests=[],log=[]
const check=(key,actual,wanted)=>{let pass=true;try{assert.deepEqual(actual,wanted)}catch{pass=false}tests.push({key,actual,wanted,pass});save('tests',tests)}
async function run(){
const before6=process.argv[2]==='from6'
const prior=process.argv[2]==='from5'||before6
if(prior)assert.ok(['V6','F6','F7'].includes(process.env.QA_VERSION))
for(const [tag,name,oldLayout] of prior?[[before6?'ui-OFdbkd':'ui-TkAuJp','dual',before6?'native6':'native5']]:[['ui-Wl16oy','next','native2'],['ui-1uhxEt','visibility','native3']]){
 const base=p.join(q,tag,'user'),origin=p.join(base,'private-paper-v1'),raw=stamp(origin),files=Object.keys(raw)
 const read=n=>f.readFileSync(p.join(origin,n),'utf8')
 const ev=JSON.parse(read(files.find(x=>x.endsWith('.jsonl')&&(!prior||read(x).includes('校核 dual 第 2 页')))).split('\n')[0]).event
 const snap=JSON.parse(read(files.find(x=>x.endsWith(ev.snapshotKey+'.snapshot'))))
 const copy=p.join(rootDir,name+'.pdf')
 f.copyFileSync(p.join(base,'library',name+'.pdf'),copy)
 f.cpSync(origin,ports.root,{recursive:true})
 assert.equal(snap.workspaceId,sha('qa-shell'));assert.equal(snap.layout,oldLayout);assert.equal(snap.sha256,sha(f.readFileSync(copy)))
 const who=snap.workspaceId+':75'
 const call=async(op,d={},scope={generation:0,revision:''},requestId=id())=>{
 const reply=await svc.invoke({version:1,requestId,op,...scope,...d},()=>who)
 log.push({tag,requestId,op,ok:reply.ok,error:reply.error?.code,result:op!=='getPage'?reply.result:undefined})
 save('events',log);return reply}
 const start=async()=>{
 const g=ok(await call('authorize',{entry:name+'.pdf'}))
 const {handle,generation,revision,layout}=ok(await call('open',{grant:g.grant}))
 assert.equal(layout,process.env.QA_VERSION==='F7'?'native7':process.env.QA_VERSION==='V6'?'native6':['V5','F5'].includes(process.env.QA_VERSION)?'native5':'native4')
 return (op,d,r)=>call(op,d,{handle,generation,revision},r)
 }
 const c=await start(),req={previousRevision:ev.revision,previousNoteId:ev.note.noteId},snapshotId=snap.snapshotId
 const t=(key,v,w)=>check(oldLayout+'/'+key,v,w)
 const hist=ok(await c('readHistory',req))
 if(process.env.QA_VERSION==='F7'&&name==='visibility')t('archive',hist,{status:'restricted',reason:'UNVERIFIED'})
 else t('archive',[hist.trusted,hist.excerpt,hist.body,hist.layout,hist.pages0],[false,snap.raw,ev.note.body,snap.layout,[snap.fragments[0].frame.page0]])
 const bind={...req,opId:id(),noteId:id(),expectedNoteRev:0,body:'独立核对 '+oldLayout,confirmed:true,snapshotId}
 for(const [op,data] of [['copy',{snapshotId,opId:id(),format:'raw',userAction:true}],['resolve',{snapshotId}],['ask',{mode:'lookup',source:[snapshotId],question:''}],['rebind',bind]])t('old-'+op,(await c(op,data)).error?.code,'NOT_READY')
 t('sink',writes,[])
 const page0=prior?1:name==='visibility'?2:0
 const page=ok(await c('getPage',{page0,rotation:0,scale:1}))
 const text=prior||name==='visibility'?'Visible: 21 mg':'WEST0'
 const block=page.blocks.find(b=>b.text===text)
 const fresh=ok(await c('freeze',{parts:[{kind:'block',page0,blockId:block.blockId}],separator:'\n'}))
 const req2={...bind,snapshotId:fresh.snapshotId}
 t('confirm',(await c('rebind',{...req2,confirmed:false})).error?.code,'INVALID')
 const requestId=id(),pending=c('rebind',req2,requestId)
 const cancel=await c('cancel',{target:requestId})
 t('cancel',[cancel.result?.cancelled,(await pending).error?.code,ok(await c('listNotes',{history:true})).notes.length],[true,'CANCELLED',0])
 const result=ok(await c('rebind',req2))
 t('idempotent',ok(await c('rebind',req2)),result)
 await c('close')
 const again=await start(),list=ok(await again('listNotes',{history:true}))
 t('reopen',list.notes.map(n=>[n.body,n.snapshot.raw,n.snapshot.fragments[0].frame.page0,n.previous]),[[bind.body,text,page0,{noteId:ev.note.noteId,revision:ev.revision}]])
 t('return',ok(await again('resolve',{snapshotId:fresh.snapshotId})).raw,text)
 t('history-again',ok(await again('readHistory',req)),hist)
 await again('close')
 const after=stamp(ports.root)
 t('immutable',Object.entries(raw).every(([k,v])=>after[k]===v)&&JSON.stringify(stamp(origin))===JSON.stringify(raw),true)
}
}
run().then(()=>{console.log(tests.length,tests.filter(x=>!x.pass));if(tests.some(x=>!x.pass))process.exitCode=1}).catch(e=>{console.error(e);process.exitCode=2}).finally(()=>svc.revoke())