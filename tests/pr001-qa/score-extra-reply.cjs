'use strict'
// Offline only. Read captured crops; stdout contains the derived observations.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),assert=require('assert/strict')
const UPNG=require('@pdf-lib/upng').default
const id=process.argv[2]
assert(/^rex7-[a-f0-9]{10}$/.test(id))
const root=path.resolve('.tmp/pr001-qa',id),read=n=>fs.readFileSync(path.join(root,n))
const log=read('events.jsonl').toString().trim().split(/\r?\n/).map(s=>JSON.parse(s))
const rows=n=>log.filter(e=>e.name===n)
const sum=b=>crypto.createHash('sha256').update(b).digest('hex')
const stats=values=>{
 const xs=values.filter(Number.isFinite).sort((a,b)=>a-b)
 const n=xs.length,m=Math.floor(n/2)
 return !n?{n:0}:{n,min:xs[0],median:(xs[m]+xs[n-1-m])/2,max:xs[n-1]}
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
const seen=new Map(rows('display').map(v=>[v.tag,v]))
const links=rows('jumpPaint')
const gestures=[],totals=[],payload=[]
const table=['5','8'],sentences=['甲区记录了七次降雨。','乙区记录了三次降雨。','丙区记录了九次降雨。']
const keys=['lookup','diff','multi']
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
for(const score of rows('score')){
 const {tag,key,slot,jumps}=score,d=seen.get(tag),f=d.ui.final,ask=d.ask
 const expected=key==='multi'?sentences:key==='lookup'?['5']:['8时 · B组 (mg) 8 mg − A组 (mg) 5 mg = '+(8-5)+' mg']
 const refOrder=key==='lookup'?[0]:key==='diff'?[1,0]:[0,1,2]
 const uid=f.parts.map(x=>x.text)
 const expectedRefs=key==='multi'?[[1],[2],[3]]:key==='lookup'?[[1]]:[[1,2]]
 const answer=eq(uid,expected)&&eq(expectedRefs,f.parts.map(x=>x.refs))&&(!ask.result.refusal)
 const end=image(tag,'final'),pre=image(tag,'pre')
 const rect=f.articleVisible?f.article:d.area
 const stamps={},images=[]
 for(const [i,frame] of d.frames.entries()){
   const raw=image(tag,i)
   for(const [name,r] of Object.entries(d.regions)){
    const delta=compare(raw,end,r,rect),before=compare(pre,end,r,rect)
    assert.equal(delta,frame.matches[name]);assert.equal(before,d.control[name].count)
    if(delta===0&&before>0&&frame.at>=ask.end&&d.control[name].dark&&stamps[name]===undefined)stamps[name]=frame.at-d.t0
   }
   images.push(frame.dt)
 }
 assert.deepEqual(stamps,d.timing)
 const visible=f.visible&&f.articleVisible&&f.clickable&&f.enabled
 const trusted=d.ui.gesture.length===2&&d.ui.gesture.every(x=>x.trusted)&&d.ui.n===slot-1&&d.doc===ask.handle&&ask.at>=d.t0&&d.q===ask.question
 const consecutive=f.parts.map((p,i)=>stamps['fact'+(i+1)])
 const buttons=f.links.map((p,i)=>stamps['ref'+(i+1)])
 const valid=visible&&trusted&&score.valid&&[stamps.first,stamps.last,stamps.complete,...buttons,...consecutive].every(Number.isFinite)
 const jumpRows=[]
 for(let i=0;i<jumps.length;i++){
  const n=i+1,j=jumps[i],num=refOrder[i],v=links.find(v=>v.tag===tag&&v.n===n)
  const content=key==='multi'?sentences[num]:table[num]
  const frag=j.resolve.fragments[0]
  const ok=j.ok&&j.target===num&&j.resolve.raw===content&&j.resolve.snapshot===ask.result.citations[i].snapshot.snapshotId&&
    (key==='multi'||frag.cell.headers[0]===['A组 (mg)','B组 (mg)'][num]&&frag.cell.unit==='mg'&&frag.cell.rowLabel==='8时'&&frag.cell.row===1&&frag.cell.col===num+1)
  const [l,t,r,b,o]=v.marks[0],a=v.beforeJump.area,seq=[]
  const priorSame=v.beforeJump.old.some(p=>Math.abs(p[0]-l)<1&&Math.abs(p[1]-t)<1)
  for(const [k,ev] of v.natural.entries()){
   const raw=image(tag,'jump'+n+'-'+k)
   const sides=[0,0,0,0]
   for(let y=0;y<raw.h;y++)for(let x=0;x<raw.w;x++){
    const h=(y*raw.w+x)*4,p=raw.buf
    if(Math.abs(p[h]-35)>10||Math.abs(p[h+1]-101)>10||Math.abs(p[h+2]-187)>10)continue
    const xx=x+a.x+.5,yy=y+a.y+.5
    if(xx>l+2&&xx<r-2){
      if(yy>t-4&&yy<t)sides[0]++
      if(yy<b+4&&yy>b)sides[1]++
    }
    if(yy>t+2&&yy<b-2){
      if(xx>l-4&&xx<l)sides[2]++
      if(xx<r+4&&xx>r)sides[3]++
    }
   }
   const matched=sides.every((x,i)=>x>=Math.max(4,.1*(i<2?r-l:b-t)))
   seq.push({sides,matched,dt:ev.at-v.clickAt,afterResolve:ev.at>=v.resolveEnd})
  }
  const delay=ok&&!priorSame&&!v.over&&o>0?seq.find(x=>x.matched&&x.afterResolve)?.dt:null
  const row={tag,key,slot,n,raw:j.resolve.raw,block:frag.blockId,ok,scrolled:j.scrollBefore!==j.scrollAfter,priorSame,hit:j.ink.samples[num],other:j.ink.samples.filter((m,k)=>k!==num).reduce((s,y)=>s+y.covered,0),delay,seq}
  gestures.push(row);jumpRows.push(row)
 }
 const correct=answer&&score.exact&&score.support&&eq(jumps.map(j=>j.target),refOrder)&&jumpRows.every(v=>v.ok)
 const sameFrame=valid&&new Set(Object.values(stamps)).size===1&&d.distinct.length===1
 payload.push({tag,key,slot,question:d.q,answer:uid.join(' / '),mode:ask.mode,kind:ask.result.facts.map(x=>x.kind),chars:score.chars,valid,correct,sameFrame,visible,trusted,stamps,consecutive,buttons,first:stamps.first,last:stamps.last,complete:stamps.complete,firstRef:buttons[0],allRefs:buttons.every(Number.isFinite)?Math.max(...buttons):null,ipc:ask.end-d.t0,up:d.up-d.t0,scroll:f.scroll,extent:f.height-f.view,states:d.ui.states.length,frameCount:images.length})
}
const groups=[]
for(const key of keys)for(const slot of [1,2]){
 const all=payload.filter(x=>x.key===key&&x.slot===slot)
 const rows=all.filter(x=>x.valid&&x.correct)
 const clicks=gestures.filter(x=>x.key===key&&x.slot===slot)
 const group={key,slot,n:all.length,correct:all.filter(x=>x.correct).length,valid:rows.length,same:rows.filter(x=>x.sameFrame).length,jumps:clicks.length,ok:clicks.filter(x=>x.ok).length,delay:stats(clicks.map(x=>x.delay)),byNumber:[1,2,3].map(n=>stats(clicks.filter(x=>x.n===n).map(x=>x.delay)))}
 for(const k of ['first','last','complete','firstRef','allRefs','ipc'])group[k]=stats(rows.map(x=>x[k]))
 groups.push(group)
}
const open=rows('open'),exit=rows('exit'),fork=rows('fork'),reply=rows('reply'),display=rows('display')
const summary={groups,loaded:rows('loaded')[0],ready:rows('ready')[0],done:rows('done')[0],
 uniqueIds:new Set(display.map(x=>x.ask.id)).size,uniqueHandles:new Set(open.map(x=>x.doc.handle)).size,
 versions:fork.every((x,i)=>x.file===path.join(root,'paired/main/paper-worker.js')&&x.worker.startsWith('8164de78')&&x.layout.startsWith('08f6a54f')&&x.pid===reply[i]?.pid&&x.pid===exit[i]?.pid&&reply[i]?.layout==='native7'&&reply[i]?.sha===open[i]?.doc.sha256&&(!i||x.t>exit[i-1].t)),
 frames:display.reduce((n,d)=>n+d.frames.length,0),jumpFrames:links.reduce((n,d)=>n+d.natural.length,0),interval:stats(display.flatMap(d=>d.ui.raf.slice(1).map((x,i)=>x.t-d.ui.raf[i].t))),crop:stats(display.flatMap(d=>d.frames.map(f=>f.cost))),send:stats(payload.map(x=>x.up)),flash:stats(gestures.map(x=>x.delay)),scrolls:payload.filter(x=>x.scroll!==0).length,scrollToLink:gestures.filter(x=>x.scrolled).length,issues:rows('failed').length+rows('consoleError').length+rows('loadError').length}
for(const n of ['events.jsonl','gate.json','finish.json','guard.json','library/table.pdf','library/paragraphs.pdf'])manifest[n]=sum(read(n))
console.log(JSON.stringify({summary,payload,gestures,manifest},null,1))