const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const {q,first,verify,seal,prefix}=require('./seal6.cjs')
a.equal(prefix,'V6');verify(first);verify(p.join(q,prefix))
const list=[]
for(const [type,map] of Object.entries({
 service:{'range6':'3CsRkr','contrast5':'DUW4t1','ink4':'TgiHrN','journal4':'FHSnNo','journal4 from5':'zXLoSV','final-service':'R7JWBL','service':'CpMV9N'},
 ui:{tj5:'qEvSla',edge6:'w7nSNE',chain6:'NF62rY',range6:'xEIPxo',contrast5:'QjVdtc',light5:'ZqY2DR',same4:'vFegT9','screen4 visibility':'RJPwqO','screen4 stress':'zzOx1s',ipc4:'oh2eOc',old5:'1kjZxF',bind5:'OFdbkd','bind5 resume':'3ImHnP','repeat4 test26':'8YoJng','repeat4 test28':'kGXHEO','repeat4 test26 resume':'2aupfw','repeat4 test28 resume':'Pix2tS',back:'bHfBtG',tabs:'R4NWUR'}
})){
 for(const [name,id] of Object.entries(map)){
 const ui=type==='ui',dir=ui?'ui-'+id+'/user':'run-'+id
 const read=n=>require(p.join(q,dir,n+'.json')),t=read(name==='final-service'?'checks':name==='service'?'results':'tests'),proof=read('fork6')
 a.equal(proof.worker,seal['main\\paper-worker.js']);a.equal(proof.ipc,seal['probe\\ipc.cjs']);a.ok(proof.pids.length)
 for(const {file} of proof.pids)a.equal(file,p.join(q,prefix,'main/paper-worker.js'))
 if(ui){
 const e=read('evidence')
 a.deepEqual(e.tests,t);a.ok(!e.error&&!e.visible&&!e.net.length)
 const opens=e.events.filter(x=>x.op==='open'&&x.ok)
 a.ok(opens.length&&opens.every(x=>x.layout==='native6'))
 a.equal(read('version').ipc,proof.ipc)
 if(['chain6','edge6','tj5','range6'].includes(name)){
 for(const [pdf,h] of [['contrast','9f63b29d9f93b7a5cc5d01f334f6d3063630e648862c5b3c5d0d021b7545448e'],['normal','61ae331cb8a2eac93205aae97f1625ca42adc1a586c11f5b96ce1f58eeb6c568']])a.equal(sha(f.readFileSync(p.join(q,dir,'library',pdf+'.pdf'))),h)
 }
 }
 const bad=t.filter(x=>!x.pass).map(x=>x.key||x.name)
 console.log(name,id,t.length-bad.length,t.length)
 list.push({type,name,dir,total:t.length,failed:bad,pids:proof.pids.map(x=>x.pid)})
 }}
const chains=require(p.join(q,'ui-NF62rY/user/chains.json')),jumps=chains.flatMap(x=>x.jumps||[])
let max=0
for(const jump of jumps){
 const [l,,r]=jump.marks[0].rect
 const [x0,x1]={North:[60,94.230],777:[112.43,135.782],South:[148.382,184.964]}[jump.name]
 max=Math.max(max,Math.abs(x0-l),Math.abs(x1-r))
 a.equal(jump.miss+jump.over,0)
}
a.ok(max<1)
const base=p.join(q,'ui-NF62rY/user/private-paper-v1'),files=f.readdirSync(base,{recursive:true}),records=[]
for(const journal of files.filter(n=>n.endsWith('.jsonl'))){
 for(const line of f.readFileSync(p.join(base,journal),'utf8').trim().split('\n')){
 const event=JSON.parse(line).event,tag=event.note.body,row=chains.find(x=>x.tag===tag)
 const snapshot=JSON.parse(f.readFileSync(p.join(base,p.dirname(journal),event.snapshotKey+'.snapshot'),'utf8'))
 a.equal(snapshot.layout,'native6');a.equal(snapshot.raw,row.raw);a.deepEqual(snapshot.fragments,row.freeze.fragments)
 a.deepEqual(snapshot.fragments.map(x=>x.text),row.raw.split('\n'))
 a.deepEqual(snapshot.fragments.map(x=>[x.text,x.quad,x.frame.page0]),row.ask.cites.flatMap(x=>x.fragments.map(z=>[z.text,z.quad,z.frame.page0])))
 records.push({tag,key:event.snapshotKey,raw:snapshot.raw,parts:snapshot.fragments.map(x=>[x.text,x.blockId,x.start,x.end])})
 }
}
a.equal(new Set(records.map(r=>r.tag)).size,12)
const points={}
for(const doc of ['contrast','normal']){
 const d=require(p.join(q,'ui-qEvSla/user',doc+'.json'))
 points[doc]=d.points.map(t=>[t.x,t.hit.result?.offset??null,t.raw??null])
 a.deepEqual(points[doc],[[63,0,'North'],[68,1,'North'],[74,2,'North'],[82,3,'North'],[91,5,'North'],doc==='normal'?[117,1,'777']:[117,null,null],[150,0,'South'],[155,1,'South'],[164,2,'South'],[172,3,'South']])
}
const result={records,points,list,executed:list.reduce((s,x)=>s+x.total,0),failed:list.reduce((s,x)=>s+x.failed.length,0),jumpCount:jumps.length,maxHorizontalPt:max,blocked:chains.filter(x=>x.blocked).map(x=>[x.tag,x.blocked])}
const out=p.join(q,'audit6-'+Date.now()+'.json');f.writeFileSync(out,JSON.stringify(result,null,2))
console.log(out,result.executed,result.failed,result.jumpCount,max)
