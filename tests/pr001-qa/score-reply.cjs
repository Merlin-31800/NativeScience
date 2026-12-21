'use strict'
// Offline only. Read captured crops; stdout contains the derived observations.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),assert=require('assert/strict')
const UPNG=require('@pdf-lib/upng').default
const id=process.argv[2]
assert(/^reply7-[a-f0-9]{10}$/.test(id))
const root=path.resolve('.tmp/pr001-qa',id),read=n=>fs.readFileSync(path.join(root,n))
const log=read('events.jsonl').toString().trim().split(/\r?\n/).map(s=>JSON.parse(s))
const rows=n=>log.filter(e=>e.name===n)
const sum=b=>crypto.createHash('sha256').update(b).digest('hex')
const stats=values=>{
 const xs=values.filter(Number.isFinite).sort((a,b)=>a-b)
 const n=xs.length,m=Math.floor(n/2)
 return !n?{n:0}:{n,min:xs[0],median:(xs[m]+xs[n-1-m])/2,max:xs[n-1],p95:n>=30?xs[Math.ceil(.95*n)-1]:null}
}
const manifest={}
function image(tag,suffix){
 const name='frames/'+tag+'-'+suffix+'.png',raw=read(name)
 manifest[name]=sum(raw)
 const png=UPNG.decode(raw.buffer.slice(raw.byteOffset,raw.byteOffset+raw.byteLength))
 return {w:png.width,h:png.height,buf:Buffer.from(UPNG.toRGBA8(png)[0])}
}
function compare(x,y,r,ref){
 assert.equal(x.w,ref.width);assert.equal(x.h,ref.height)
 assert.equal(y.buf.length,x.buf.length)
 let diff=0
 for(let j=r.y-ref.y;j<r.y-ref.y+r.height;j++)for(let i=r.x-ref.x;i<r.x-ref.x+r.width;i++){
  const n=(j*x.w+i)*4
  if(x.buf.readUInt32LE(n)!==y.buf.readUInt32LE(n))diff++
 }
 return diff
}
const evidence=[],glitches=[]
const line='试验甲第8周A组5 mg，B组8 mg，组间差异未达到统计学显著。'
const refusal='当前范围没有可核验证据。请选取原句或同一行的两个同单位数值格。'
const qs={short:'第8周A组数值是多少？只答数值和单位。',long:'分别列出两组数值、差值和显著性，逐项标明依据。',negative:'第4周A组数值是多少？',find:'查找第8周A组',quote:'',partial:''}
const display=new Map(rows('display').map(r=>[r.tag,r]))
for(const s of rows('score')){
 const {tag,key,slot}=s,d=display.get(tag),f=d.ui.final
 const end=image(tag,'final'),base=image(tag,'pre')
 const fields={first:f.first,last:f.last,body:f.bodyRect,complete:f.article,...(f.link?{cite:f.link}:{})}
 const time={},changed={},transitions=[]
 let consistent=true
 for(const [k,r] of Object.entries(fields)){
  changed[k]=compare(base,end,r,f.article)
  if(!changed[k]||changed[k]!==d.control[k].count)consistent=false
 }
 for(const [i,q] of d.frames.entries()){
  const frame=image(tag,i)
  const same=[]
  for(const [k,r] of Object.entries(fields)){
   const n=compare(frame,end,r,f.article)
   if(n!==q.matches[k])consistent=false
   if(!n&&q.at>=d.ask.end){
    same.push(k)
    if(changed[k]&&time[k]===undefined)time[k]=q.at-d.t0
   }
  }
  transitions.push({dt:q.dt,same})
 }
 const [down,click]=d.ui.gesture
 const correctInput=down.trusted&&click.trusted&&d.ui.n===slot-1&&d.q===qs[key]&&d.ask.question===qs[key]&&d.doc===d.ask.handle
 assert(correctInput,tag)
 const valid=s.valid&&consistent&&Object.keys(fields).every(k=>time[k]===d.timing[k])
 if(!valid)glitches.push({tag,changed,time,consistent,transitions,valid:s.valid,control:d.control})
 const a=d.ask.result,unsupported=!!a.refusal
 const isRefusal=unsupported&&a.facts.length===0&&a.citations.length===0&&f.body===a.refusal
 const ok=s.quality&&!unsupported&&s.verified&&s.jump?.ok&&f.body===line
 const sameFrame=time.first===time.last&&time.first===time.body&&d.distinct.length===1
 const verdict=isRefusal?(key==='negative'?'safe refusal':'refused'):ok?'grounded excerpt':'review'
 evidence.push({tag,key,slot,round:d.round,valid,verdict,chars:[...f.body].length,mode:d.ask.mode,fullCoverage:a.complete,reason:a.coverage[0]?.reason,standard:isRefusal&&f.body===refusal,jump:s.jump?.ok,ink:s.jump?.ink.total,hit:s.jump?.ink.covered,sameFrame,frames:d.frames.length,gesture:d.sent-d.t0,ipc:d.ask.end-d.ask.at,baseline:d.ask.end-d.t0,pressToRelease:d.up-d.t0,raf:d.ui.raf.slice(1).map((x,i)=>x.t-d.ui.raf[i].t),cost:d.frames.map(x=>x.cost),...time,answer:f.body})
}
const groups=[]
for(const key of Object.keys(qs))for(const slot of [1,2]){
 const all=evidence.filter(x=>x.key===key&&x.slot===slot),xs=all.filter(x=>x.valid)
 const group={key,slot,n:all.length,valid:xs.length,correct:xs.filter(x=>x.verdict==='grounded excerpt').length,refused:xs.filter(x=>x.verdict.includes('refus')).length,jumped:xs.filter(x=>x.jump).length,chars:[...new Set(xs.map(x=>x.chars))],states:[...new Set(xs.map(x=>x.verdict))]}
 for(const k of ['first','last','body','complete','cite','baseline','ipc','gesture'])group[k]=stats(xs.map(x=>x[k]))
 groups.push(group)
}
const open=rows('open'),fork=rows('fork'),reply=rows('reply'),exit=rows('exit')
const summary={id,done:rows('done')[0],loaded:rows('loaded')[0],ready:rows('ready')[0],started:log[0].utc,ended:log.at(-1).utc,
 n:evidence.length,distinctRequests:new Set(rows('display').map(x=>x.ask.id)).size,distinctHandles:new Set(open.map(x=>x.doc.handle)).size,
 pairing:fork.every((x,i)=>x.pid===reply[i]?.pid&&x.pid===exit[i]?.pid&&x.round===open[i]?.round&&reply[i]?.sha===open[i]?.doc.sha256&&(!i||x.t>exit[i-1].t)),
 pids:fork.map(x=>x.pid),signals:[...new Set(exit.map(x=>x.signal))],files:Object.keys(manifest).length,
 same:evidence.filter(x=>x.sameFrame).length,valid:evidence.filter(x=>x.valid).length,
 frameInterval:stats(evidence.flatMap(x=>x.raf)),crop:stats(evidence.flatMap(x=>x.cost)),timeUp:stats(evidence.map(x=>x.pressToRelease)),frameCount:stats(evidence.map(x=>x.frames)),jump:stats(evidence.map(x=>x.ink)),
 distinctAnswers:[...new Set(evidence.map(x=>x.answer))],glitches,groups}
for(const n of ['events.jsonl','gate.json','finish.json','guard.json','library/plain.pdf','library/partial.pdf'])manifest[n]=sum(read(n))
console.log(JSON.stringify({summary,evidence,manifest},null,1))
