const f=require('fs'),p=require('path'),{sha}=require('./gold.cjs'),q=p.resolve('.tmp/pr001-qa'),assert=require('assert/strict')
const groups={
 first:['AojS6b','p3X75O','Wl16oy'],
 qa2:['7pH3Hu','uPl6aX','KyNeLi','DJnEEk','7Q40OS','7Acw3U','PJaF9V','ZSv7qX'],
 focus:['1dzSnc'],F:['jN9lMI'],
 native3:['STo1Ci','YSbwCr','YgflWD','APWutJ','PNAB8d','krCRHv','5SEQ3Q','ugCMtq','eMi4VB','AlFeOt','1WT3nL','jxQVtC']
}
const out={date:new Date(),task:'task_195b99b87086',role:'QA',versions:{},backend:{},hashes:{}}
const hash=file=>sha(f.readFileSync(file)),get=(dir,name)=>JSON.parse(f.readFileSync(p.join(dir,name+'.json')))
function retain(dir){
 for(const n of f.readdirSync(dir,{withFileTypes:true})){
 const file=p.join(dir,n.name)
 if(n.isFile()&&/\.(json|png|cjs|jsonl|snapshot)$/.test(n.name))out.hashes[p.relative(q,file)]=hash(file)
 }
}
for(const [name,dirs] of Object.entries(groups)){
 const group=out.versions[name]={}
 let pass=0,total=0
 for(const id of dirs){
 const dir=p.join(q,'ui-'+id,'user'),ev=get(dir,'evidence'),tests=ev.tests
 assert.ok(!ev.error&&!ev.visible&&!ev.net.length)
 const failing=tests.filter(t=>!t.pass).map(t=>t.key)
 total+=tests.length;pass+=tests.length-failing.length
 const row=group[id]={total:tests.length,failing,passed:tests.length-failing.length,clock:f.statSync(p.join(dir,'evidence.json')).mtime.toISOString()}
 const proc=get(p.dirname(dir),'launcher')
 row.exit=proc.result.status
 assert.equal(row.exit,failing.length?1:0)
 if(f.existsSync(p.join(dir,'paths.json'))){
 row.paths=get(dir,'paths').map(({i,mod,trail,bg})=>({i,mod,out:trail.filter(t=>!t.inside).length,first:trail.find(t=>!t.inside)?.n,background:bg.length}))
 }
 if(f.existsSync(p.join(dir,'ink.json')))row.ink=get(dir,'ink').map(({tag,all,miss,foreign,over,error})=>({tag,all,miss,foreign,over,error}))
 console.log(name,id,tests.length,row.passed,failing.join(' '))
 retain(dir)
 }
 console.log(name,'total',total,pass,total-pass)
}
for(const [id,file] of Object.entries({BZZtmv:'results',qufkg9:'results',bQo1GT:'results',o3x2Wt:'checks',JhbI4n:'checks'})){
 const dir=p.join(q,'run-'+id),checks=get(dir,file)
 out.backend[id]={total:checks.length,failed:checks.filter(t=>!t.pass).map(t=>t.key||t.name)}
 retain(dir)
}
for(const n of ['A','M3','M3-qa2','M3-focus','F','N3']){const dir=p.join(q,n)
 const manifest=n==='A'?get(q,'freeze').hashes:get(dir,'seal')
 for(const [k,h] of Object.entries(manifest))assert.equal(hash(p.join(dir,k)),h,k)
}
retain(__dirname)
const report=p.join(q,'audit-'+Date.now()+'.json')
f.writeFileSync(report,JSON.stringify(out,null,2));console.log(report,hash(report))