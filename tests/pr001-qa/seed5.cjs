const {ports,rootDir,save,p,f,ok,sha,assert,id,svc}=require('./base.cjs')
assert.equal(process.env.QA_VERSION,'P4')
require('./contrast5.cjs').setup(rootDir)
async function run(){
 const seeds=[]
 for(const [name,page0] of [['dual',1],['stress',1]]){
 const call=(op,d={},scope={revision:'',generation:0})=>svc.invoke({version:1,requestId:id(),op,...scope,...d},()=>sha('qa-shell')+':51')
 const doc=ok(await call('open',ok(await call('authorize',{entry:name+'.pdf'}))))
 const {handle,generation,revision}=doc
 const c=(op,d)=>call(op,d,{handle,generation,revision})
 assert.equal(doc.layout,'native4')
 ok(await c('getPage',{page0,scale:1,rotation:0}))
 const hit=ok(await c('hit',{u:78/600,v:505/800,page0}))
 const snapshot=ok(await c('freeze',{parts:[{kind:'block',blockId:hit.blockId,page0}],separator:'\n'}))
 assert.equal(snapshot.raw,'Gain 777 mg')
 const req={expectedNoteRev:0,opId:id(),noteId:id(),snapshotId:snapshot.snapshotId,body:'核对 '+name}
 const saved=ok(await c('saveNote',req))
 const notes=ok(await c('listNotes',{history:true}))
 assert.equal(notes.notes.length,1);assert.equal(notes.notes[0].snapshot.raw,snapshot.raw)
 seeds.push({name,page0,doc,snapshot,req,saved});save('seeds',seeds)
 ok(await c('close'))
 }
}
run().catch(e=>{console.error(e);process.exitCode=2}).finally(()=>svc.revoke())