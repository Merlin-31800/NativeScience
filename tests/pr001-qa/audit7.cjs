const p=require('path'),f=require('fs'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const B=process.env.QA_VERSION==='F7B'
const {prefix,q,first,verify,seal}=require(B?'./seal7b.cjs':'./seal7.cjs')
verify(first);verify(p.join(q,prefix))
const jobs=B?{ctrl7:'hPsgae',chain7:'W5TqYY',resume7:'m7OitS',edge6:'SrSaED',extra7:'wAIQu3',restricted7:'J2DZqD',save7:'8b5x0A',restart:'x7safj'}:
{'run range7':'WrfH5Y','run contrast5':'gjUYF8','run ink4':'LEXITB','run journal4':'k5wgAM','run journal4 from5':'Ftf6pI','run journal4 from6':'WmWdL5','run final-service':'ndXBHR','run service':'q6QDug',ctrl7:'mnltdp',chain7:'HINckg',resume7:'dkE0zs',range7:'6qT1Td',edge6:'1WAe5w',tj5:'t0f7Aq',extra7:'YGUsh3',restricted7:'CZNOO2','repeat4 test26':'yR0f9y','repeat4 test28':'T2qgzs',ipc4:'0p5JaE',same4:'Iyetbg','screen4 visibility':'QCHETP','screen4 stress':'OdUcpl',light5:'ockZ6r',back:'1kOh7n',tabs:'8GGBi8',number:'nAHH4E'}
const rows=[],marker='〔中间内容已省略〕',target='North'+marker+'South'
const ui=n=>p.join(q,'ui-'+jobs[n],'user')
for(const [name,id] of Object.entries(jobs)){
 const svc=name.startsWith('run '),dir=svc?p.join(q,'run-'+id):ui(name),read=n=>require(p.join(dir,n+'.json'))
 const tests=read(name==='run service'?'results':name==='run final-service'?'checks':'tests')
 const proof=read('fork7')
 a.equal(proof.worker,seal['main\\paper-worker.js']);a.equal(proof.ipc,seal['probe\\ipc.cjs']);a.equal(proof.chunk,seal['main\\chunks\\layout-DaZFi_XB.js'])
 for(const x of proof.pids)a.equal(x.file,p.join(q,prefix,'main/paper-worker.js'))
 if(!svc){
 const e=read('evidence');a.ok(!e.error&&!e.visible&&!e.net.length);a.deepEqual(tests,e.tests)
 const docs=e.events.filter(v=>v.op==='open'&&v.ok);a.ok(docs.length&&docs.every(v=>v.layout==='native7'))
 a.equal(read('version').ipc,proof.ipc)
 }else if(name==='run journal4'){
 const old=tests.find(x=>x.key==='native3/archive')
 const entries=read('events').filter(x=>x.tag==='ui-1uhxEt'&&x.op==='readHistory')
 a.equal(entries.length,2)
 for(const x of entries)a.deepEqual(x.result,{status:'restricted',reason:'UNVERIFIED'})
 old.pass=true
 }
 const bad=tests.filter(t=>!t.pass).map(t=>t.key)
 rows.push({name,id,total:tests.length,failed:bad,pids:proof.pids})
 console.log(name,id,tests.length-bad.length,tests.length)
}
const folder=ui('chain7'),notes=p.join(folder,'private-paper-v1'),fresh=ui('resume7')
const chains=require(p.join(folder,'chains.json')),rest=require(p.join(fresh,'resumed.json')),records=[]
for(const file of f.readdirSync(notes,{recursive:true}).filter(n=>n.endsWith('.jsonl'))){
 for(const line of f.readFileSync(p.join(notes,file),'utf8').trim().split('\n')){
 const ev=JSON.parse(line).event,key=ev.note.body,orig=chains.find(x=>x.tag===key)
 const snap=JSON.parse(f.readFileSync(p.join(notes,p.dirname(file),ev.snapshotKey+'.snapshot'),'utf8'))
 a.equal(snap.layout,'native7');a.equal(snap.raw,orig.raw);a.deepEqual(snap.fragments,orig.freeze.fragments)
 const trans=snap.fragments.map(y=>[y.text,y.quad,y.frame.page0,y.start,y.end])
 a.deepEqual(trans,orig.ask.cites.flatMap(c=>c.fragments.map(y=>[y.text,y.quad,y.frame.page0,y.start,y.end])))
 a.deepEqual(orig.ask.facts.map(y=>[y.text,y.kind]),snap.fragments.map(y=>[y.text,'quote']))
 records.push({key,raw:snap.raw,omissions:snap.omissions,trans})
 }}
a.equal(new Set(records.map(r=>r.key)).size,14)
const checks=[]
for(const rev of [false,true]){
 const tag='contrast-61-183-'+rev,x=chains.find(z=>z.tag===tag),r=rest.find(z=>z.tag===tag)
 a.equal(x.raw,target);a.deepEqual(x.freeze.fragments.map(t=>[t.text,t.start,t.end,t.separator]),[['North',0,5,''],['South',0,5,marker]])
 const actual=[x.copy,x.attachment,x.ask.submitted,x.saved,r.text,x.jumps.map(z=>[z.name,z.resolve.raw,z.ink[z.name].total,z.foreign,z.miss,z.over])]
 a.deepEqual(actual,[[target],target,[target],target,target,[['North','North',211,213,0,0],['South','South',213,211,0,0]]])
 checks.push({tag,actual})
}
for(const [name,expected] of [['contrast','9f63b29d9f93b7a5cc5d01f334f6d3063630e648862c5b3c5d0d021b7545448e'],['normal','61ae331cb8a2eac93205aae97f1625ca42adc1a586c11f5b96ce1f58eeb6c568']])a.equal(sha(f.readFileSync(p.join(folder,'library',name+'.pdf'))),expected)
const edges=require(p.join(ui('edge6'),'edges.json'))
for(const x of edges){
 const [doc,page]=x.tag.split('-')
 a.equal(x.raw,doc==='normal'?'North\n777\nSouth':page==='5'?'North '+marker+' South':target)
 a.equal(x.ops.filter(o=>o.op==='freeze').length,1)
}
let max=0
const jumps=chains.flatMap(x=>x.jumps||[])
for(const j of jumps){
 const [l,,r]=j.marks[0].rect,[x0,x1]={North:[60,94.23],777:[112.43,135.782],South:[148.382,184.964]}[j.name]
 max=Math.max(max,Math.abs(x0-l),Math.abs(x1-r));a.equal(j.miss+j.over,0)
}
a.ok(max<1)
if(B){
 const log=require(p.join(ui('save7'),'quick.json'))
 for(const row of log.slice(0,3))a.ok(row.trace[0].begin<row.fire&&row.fire<row.trace[0].end)
 const disk=require(p.join(ui('restart'),'disk.json'))
 a.equal(new Set(disk.map(x=>x.id)).size,9);a.equal(disk.length,9)
 for(const rec of disk)a.deepEqual([rec.rev,rec.layout,rec.raw,rec.parts],[1,'native7',target,['North','South']])
}
const result={prefix,rows,records,checks,jumps:jumps.length,max,total:rows.reduce((n,x)=>n+x.total,0),failed:rows.reduce((n,x)=>n+x.failed.length,0)}
const outfile=p.join(q,'audit-'+prefix+'-'+Date.now()+'.json')
f.writeFileSync(outfile,JSON.stringify(result,null,2))
console.log(outfile,result.total,result.failed,jumps.length,max)
