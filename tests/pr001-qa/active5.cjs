const {svc,rootDir,p,f,open,scoped,id,ok,save,assert,sha,ports}=require('./base.cjs')
const data=f.readFileSync('.tmp/pr001-fixtures/load-q8Obmv/long-300.pdf')
assert.equal(sha(data),'2ab1a65e2c09dd9217b33109d5d2663ef664270e88ff143ab87efbff90e59d64')
f.writeFileSync(p.join(rootDir,'load.pdf'),data)
const rows=[],now=()=>performance.now()
async function run(){
 for(let i=0;i<3;i++){
 const doc=await open('load.pdf'),c=scoped(doc),s=svc.sessions.get(doc.handle),child=s.parser.child,target=id()
 let done=0,last=0
 const response=c('ask',{mode:'summary',question:'',source:'document',requestId:target},undefined,r=>{done=r.done;last=now()})
 const start=now()
 while(done<25||!child.listenerCount('message')||!svc.queue.stats.active){if(now()-start>6000)throw Error('no live worker');await new Promise(r=>setTimeout(r,1))}
 const prior=done,at=now(),death=new Promise(r=>child.once('exit',()=>r(now()-at)))
 const cancelled=ok(await c('cancel',{target})).cancelled
 const status=(await response).error?.code
 const ack=now()-at
 const exitMs=await Promise.race([death,new Promise(r=>setTimeout(()=>r(null),2500).unref())])
 const stats=svc.queue.stats
 const row={pid:child.pid,prior,done,elapsed:at-last,cancelled,status,ack,exitMs,stats,worker:sha(f.readFileSync(ports.worker)),layout:doc.layout}
 rows.push(row);save('active',rows)
 await c('close')
 assert.ok(cancelled&&status==='CANCELLED'&&done===prior&&exitMs!==null&&exitMs<=2000&&!stats.waiting&&!stats.active)
 }
 console.log(rows.map(x=>x.exitMs))
}
run().catch(e=>{console.error(e);process.exitCode=2}).finally(()=>svc.revoke())