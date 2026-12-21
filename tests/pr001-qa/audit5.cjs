const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const q=p.resolve('.tmp/pr001-qa')
const data=[]
for(const [idx,v] of ['V5','F5'].entries()){
 const seal=require(p.join(q,v,'seal.json'))
 for(const [n,h] of Object.entries(seal))a.equal(sha(f.readFileSync(p.join(q,v,n))),h)
 let pass=0,total=0
 for(const [script,list] of Object.entries({
 'run ink4':'UK7dpU 47kmAG','run contrast5':'eosntc aUIWEn','run final-service':'NfMFHy tJZi9I','run service':'NOWv6Q 2Z20jO','run journal4':'q68e4o Qr7cyJ',
 ipc4:'HgZihl Q47rha','screen4 stress':'jxenKb URXuoV','screen4 visibility':'6kBP2z 6cua3j','screen4 geometry':'KuBLcK D2Rhhs',same4:'CMZEHt j4kBdX',contrast5:'869fdL Y2yLAc',light5:'fsJbEm mHxrNk',back:'n9RgRH Rt7OCj',tabs:'LJ6Wcq 27Ox5U',deep:'d2x1X3 dsz8hW',number:'H26JzF N7Psea','repeat4 test26':'bf3ajm sIz5eq','repeat4 test28':'RWkxoo NxKFfl','repeat4 test26 resume':'bCQKmh T9hrp6','repeat4 test28 resume':'YmiSks rECwXT',shadow4:'OZlGfc dxjQN0',old5:'r41TAs uFyZQ3',
 tj5:'- NjV5PQ',ui:'- c1ZQr8','extended mixed':'- a79mNl','extended frame':'- QuDM3o','extended long-30':'- GOiVEN','extended load':'- LYQofm',cycle5:'- D96E9L',bind5:'- TkAuJp','bind5 resume':'- vrYLib',timing5:'- lXBvbe'
 })){
 const id=list.split(' ')[idx];if(id==='-')continue
 const svc=script.startsWith('run '),path=svc?'run-'+id:'ui-'+id+'/user',read=name=>require(p.join(q,path,name+'.json'))
 const proof=read('fork5')
 a.equal(proof.worker,seal['main\\paper-worker.js']);a.equal(proof.ipc,seal['probe\\ipc.cjs']);a.ok(proof.pids.length)
 for(const x of proof.pids)a.equal(x.file,p.join(q,v,'main/paper-worker.js'))
 const t=read(script==='run service'?'results':script==='run final-service'?'checks':'tests')
 if(!svc){
 const e=read('evidence')
 a.ok(!e.error&&!e.visible&&!e.net.length,path);a.deepEqual(t,e.tests);a.ok(e.events.some(x=>x.layout==='native5'),path)
 }
 if(script==='tj5'){
 // Re-assert the two real logs under the stronger release criteria. No new input or product calls.
 for(const doc of ['normal','contrast']){
  const log=read(doc)
  const set=(key,value)=>{const r=t.find(x=>x.key===doc+'-'+key);a.ok(r);r.pass=value}
  set('complete',log.summary[0].complete===false)
  for(const x of log.drag.filter(x=>x.l===61&&x.r===183)){
   set('drag-61-183-'+x.reverse,x.raw?.split(/\s+/).join(' ')===(doc==='normal'?'North 777 South':'North South'))
  }
 }
}
const failures=t.filter(x=>!x.pass).map(x=>x.key||x.name)
 const row={v,script,path,pass:t.length-failures.length,total:t.length,failures,pids:proof.pids.map(x=>x.pid)}
 console.log(v,script,row.pass+'/'+row.total,failures.length)
 data.push(row);pass+=row.pass;total+=row.total
 }
 console.log(v,pass,total,total-pass)
}
const dest=p.join(q,'audit5-'+Date.now()+'.json')
f.writeFileSync(dest,JSON.stringify(data,null,2));console.log(dest)
