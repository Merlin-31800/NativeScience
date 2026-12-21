const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const q=p.resolve('.tmp/pr001-qa'),prefix=process.env.QA_VERSION,r=p.resolve('.tmp/pr001-backend-qa07/rc'),E=p.resolve('.tmp/pr001-perf-622197ea'),five=false,first=five?p.join(E,'five'):p.join(r,'candidate'),dst=p.join(q,prefix)
a.ok(['V6'].includes(prefix))
const hash=x=>sha(f.readFileSync(x)),check=(x,v)=>a.equal(hash(x),v,x)
check(p.join(r,'source.json'),'fad0169831afdcc7509186841af09dfeaf913b64f901506962c0207e854be41a')
check(p.join(first,'seal.json'),five?'995f8d6b9b33d5066e3cba8ef48d7ad665eb134b599b28a7ed7e65ea7d85bed4':'546908f860534907eeec4c130e2e3e354d65659651364e2654147f7bd4688cd0')
check(p.join(q,'H-1797619958764.json'),'3da6eb0ec43ac9da0563cf62900b086ec023aed93be73af5d61c6f1fa172e330')
const seal=require(p.join(first,'seal.json')),src=require(p.join(r,'source.json')),manifest={...require(p.join(q,'H-1797619958764.json')).manifest,...src}
a.equal(Object.keys(src).length,13);a.equal(Object.keys(seal).length,five?80:70)
const worker=five?'2082f1a9bc87f3d4d519a0a264332637844d6c339feff9df74c1e29c28332158':'fb6887c8f7d144adca122529589b527853614bce71f313758264ce0ccc47f2f3',ipc='d2ecfdb1975c88d900bc4e25cf56f325d0f09c917a169854aad78ef095ded78c'
function verify(dir){
 a.equal(seal['main\\paper-worker.js'],worker);a.equal(seal['probe\\ipc.cjs'],ipc)
 for(const [n,h] of Object.entries(seal))check(p.join(dir,n),h)
}
verify(first)
if(!f.existsSync(dst))f.cpSync(first,dst,{recursive:true,errorOnExist:true,force:false})
verify(dst)
for(const [n,h] of Object.entries(manifest)){
 const target=p.join(q,'V6-src',n)
 if(!f.existsSync(target)){
 const from=src[n]?n:p.join(q,'H-src',n)
 check(from,h);f.mkdirSync(p.dirname(target),{recursive:true});f.copyFileSync(from,target,f.constants.COPYFILE_EXCL)
 }
 check(target,h)
}
function track(run){
 const cp=require('child_process'),orig=cp.fork,proof={worker,ipc,pids:[]}
 function save(){f.writeFileSync(p.join(run,'fork6.json'),JSON.stringify(proof,null,2))}
 cp.fork=function(file,...args){
 a.equal(p.resolve(file),p.join(dst,'main/paper-worker.js'));check(file,worker)
 const child=orig.call(this,file,...args)
 proof.pids.push({pid:child.pid,file});save();return child
 }
 require('module').syncBuiltinESMExports()
}
function seeds(){
 return ['test11','test26','test28'].map(n=>{
 const dir=p.resolve('.tmp/pr001-front-9db7d541',n,'private-paper-v1')
 return Object.fromEntries(f.readdirSync(dir,{recursive:true}).filter(x=>/\.(snapshot|jsonl)$/.test(x)).map(x=>[x,hash(p.join(dir,x))]))
 })
}
if(require.main===module){const dest=p.join(q,'seal6-'+Date.now()+'.json');f.writeFileSync(dest,JSON.stringify({manifest,seal,worker,ipc},null,2));console.log(dest,Object.keys(manifest).length)}
module.exports={q,prefix,first,seal,verify,track,seeds,bundle:five?'index-BuUoUG7C.js':'index-BuUoUG7C.js'}