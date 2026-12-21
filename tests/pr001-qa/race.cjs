const {svc,open,scoped,page,id,assert,save}=require('./base.cjs')
const log=[],eq=assert.deepEqual
async function until(predicate){
 const until=Date.now()+4000
 while(!predicate()){if(Date.now()>until)throw Error('barrier timeout');await new Promise(r=>setImmediate(r))}
}
async function run(){
 const doc=await open(),c=scoped(doc),s=svc.sessions.get(doc.handle),q=svc.queue
 const start=q.started,ids=Array.from({length:20},idSafe)
 function idSafe(){return id()}
 const live=()=>[...q.jobs.values()].map(j=>j.users)
 const req=(requestId,page0)=>c('getPage',{requestId,page0,scale:2,rotation:0})
 const responses=ids.map(i=>req(i,0))
 await until(()=>live()[0]===20)
 log.push({subscriptions:live(),stats:q.stats})
 const cancel=target=>c('cancel',{target}).then(r=>r.result.cancelled)
 const cancelled=await Promise.all(ids.slice(0,19).map(cancel))
 const codes=(await Promise.all(responses)).map(r=>r.ok?'OK':r.error.code)
 log.push({cancelled,codes,stats:q.stats,started:q.started-start})
 eq(codes,[...Array(19).fill('CANCELLED'),'OK']);eq(cancelled,Array(19).fill(true));eq(q.started-start,1)
 eq(await cancel(ids[0]),false)
 const last=id(),child=s.parser.child,work=req(last,1)
 await until(()=>q.stats.active===1)
 const death=new Promise(resolve=>child.once('exit',()=>resolve(true)))
 eq(await cancel(last),true);eq((await work).error.code,'CANCELLED')
 const exited=await Promise.race([death,new Promise(r=>setTimeout(()=>r(false),4000).unref())])
 log.push({exited,stats:q.stats});eq(exited,true)
 eq((await page(c,1)).page0,1)
 // Hold a genuine result just after the worker reply, then invalidate the session.
 let release,returned=false
 const gate=new Promise(r=>release=r),original=s.parser.page.bind(s.parser)
 s.parser.page=async(...args)=>{const real=await original(...args);returned=true;await gate;return real}
 const stale=req(id(),2)
 await until(()=>returned)
 await c('close');release()
 const old=await stale
 await until(()=>q.stats.active===0)
 const newDoc=await open(),current=await page(scoped(newDoc),2)
 log.push({old:old.error?.code,oldCache:s.cache.size,nextGeneration:newDoc.generation,page:current.page0,stats:q.stats})
 eq(old.error.code,'EXPIRED');eq(s.cache.size,0);eq(current.page0,2);assert.ok(newDoc.generation>doc.generation)
}
run().catch(e=>{log.push({error:e.stack});process.exitCode=1}).finally(()=>{svc.revoke();save('race',log);console.log(log)})