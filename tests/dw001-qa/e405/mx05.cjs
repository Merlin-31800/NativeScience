'use strict'
// Receiver adapter must forward envelopes unchanged to the paired, isolated host.
// hold/release controls only the downstream test completion barrier.
// snapshot counters are cumulative for this isolated window (including the tool host).
const assert=require('node:assert/strict')
async function exercise(a){
 const trace=[]
 let transport=0
 function send(name,sessionId,toolCallId,pathIndex,command=a.command,mutate=()=>{}){
  const id='transport-'+(++transport)
  const params={sessionId,toolCallId,docPath:a.paths[pathIndex],command,payload:{sessionId,requestId:toolCallId,...(command==='cancel_writing'?{}:{args:a.dryArgs})}}
  mutate(params)
  const msg={type:'request',method:'desktop.pathCommand',hostEpoch:a.epoch,requestId:id,params}
  const record={name,msg};trace.push(record)
  return a.send(msg).then(r=>{
   assert.equal(r.requestId,id); assert.equal(r.hostEpoch,a.epoch)
   record.reply=r.error?.code||'ok'
   return r
  })
 }
 async function denied(name,s,c,cmd,mutate){
  const pre=await a.snapshot()
  const reply=await send(name,s,c,0,cmd,mutate)
  assert.equal(reply.error?.code,'GRANT_DENIED',name)
  const after=await a.snapshot()
  assert.deepEqual(after,pre,name+' must be side-effect free')
  trace.at(-1).snapshot=after
 }
 const first=send('correct','s1','r1',0)
 await a.started('r1')
 const second=send('transport','s2','r2',1)
 await a.started('r2')
 const cancel='cancel_writing'
 await denied('wrongSession','s2','r1',a.command,p=>p.payload.sessionId='s1')
 await denied('missingCall','s1','r1',a.command,p=>delete p.toolCallId)
 await denied('wrongRequest','s1','r1',a.command,p=>p.payload.requestId='r2')
 await denied('badCancel','s1','r1',cancel,p=>p.payload.requestId='r2')
 await denied('crossCancel','s2','r1',cancel)
 assert.deepEqual((await a.snapshot()).active,['r1','r2'])
 const reply=await send('correctCancel','s1','r1',0,cancel)
 assert(!reply.error)
 await a.release('r1')
 const aborted=await first
 assert(aborted.error?.code==='CANCELED'||aborted.result?.status==='canceled')
 await denied('lateCancel','s1','r1',cancel)
 const midway=await a.snapshot()
 assert.deepEqual(midway.active,['r2'])
 assert.deepEqual(midway.canceled,['r1'])
 await a.release('r2')
 assert(!(await second).error)
 const q1=send('queue','s1','r3',0,a.read)
 await a.started('r3')
 const q2=send('queue','s2','r4',0,a.read)
 await a.queued('r4')
 assert.deepEqual((await a.snapshot()).active,['r3'])
 await a.release('r3')
 assert(!(await q1).error)
 await a.started('r4');await a.release('r4')
 assert(!(await q2).error)
 const other=await a.nonWriting()
 trace.push({name:'nonWriting',ok:!!other.ok})
 assert(other.ok)
 const end=await a.snapshot()
 assert.deepEqual(end.active,[]);assert.deepEqual(end.canceled,['r1'])
 assert.deepEqual(end.started,['r1','r2','r3','r4'])
 for(const k of ['queueSize','headless','tempWrites','targetWrites','fallback','recoveryWrites'])assert.equal(end[k],0,k)
 return {receiver:a.receiver,trace,end}
}
module.exports=exercise
// Pure trace-oracle self-test. No production imports, no files, no IPC.
async function mock(bug){
 const state={active:[],started:[],canceled:[],headless:0,queueSize:0,tempWrites:0,targetWrites:0,fallback:0,recoveryWrites:0}
 const deferred=new Map()
 let queued
 const start=id=>{state.started.push(id);state.active.push(id)}
 return exercise({
  receiver:'mock-only',command:'synthetic_dry_run',dryArgs:{dryRun:true},read:'read_document',paths:['A','B'],epoch:'sim',
  snapshot:async()=>structuredClone(state),nonWriting:async()=>({ok:true}),
  started:async id=>assert(state.active.includes(id)),queued:async id=>assert.equal(queued,id),
  release:async id=>{
   state.active=state.active.filter(n=>n!==id)
   deferred.get(id)(state.canceled.includes(id)?'CANCELED':null)
   if(queued){start(queued);queued=null;state.queueSize--}
  },
  send:async msg=>{
   const {requestId,hostEpoch}=msg
   const reply=code=>({requestId,hostEpoch,error:code?{code}:undefined})
   const i=Number(requestId.split('-')[1]),id=msg.params.toolCallId
   if([3,4,5,6,7,9].includes(i)){
    if(i===7&&bug)state[bug]++
    return reply('GRANT_DENIED')
   }
   if(i===8){state.canceled.push(id);return reply()}
   if(i===11){queued=id;state.queueSize++}else start(id)
   return new Promise(resolve=>deferred.set(id,code=>resolve(reply(code))))
  }
 })
}
if(require.main===module)(async()=>{
 const x=await mock()
 assert.equal(new Set(x.trace.map(t=>t.name)).size,11)
 for(const bug of ['tempWrites','targetWrites','fallback','queueSize','headless','recoveryWrites'])await assert.rejects(mock(bug),/side-effect free/)
 console.log('MX05 mock trace assertions only: 11 scenarios, 6 injected violations rejected. Real receiver untested.')
})().catch(e=>{console.error(e);process.exitCode=1})
