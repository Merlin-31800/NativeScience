const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const q=p.resolve('.tmp/pr001-qa'),P=p.resolve('.tmp/pr001-pair-d58019a7'),r=p.resolve('.tmp/pr001-backend-qa07-gap/final'),first=p.join(P,'paired'),prefix=process.env.QA_VERSION,dst=p.join(q,'F7'),input=p.join(P,'input')
a.equal(prefix,'F7')
const hash=x=>sha(f.readFileSync(x)),check=(x,v)=>a.equal(hash(x),v,x)
const pinned={'paired-src.json':'157c5ae1cb4eea007c9b9293f5c5229e68191ff1a62fd142f2ab65180094cec4','release.json':'1448098df4b11412bbdb5a201c21957c2e661b92e1a71dbf70f540bcb9ab25d9','build.log':'fe5115fce4300ae645da90ac8c36d880c97dc315671e9d1dea94b83cc26c1c25','paired/seal.json':'ec5f229a10924eec1ed648a8398fac6dd2e6a04a2abe4c99a41ff748e134e614'}
for(const [n,h] of Object.entries(pinned))check(p.join(P,n),h)
const rel=require(p.join(P,'release.json'))
a.equal(rel.layout,'native7');a.equal(p.resolve(rel.rc),r)
check(p.join(r,'source.json'),rel.source);check(p.join(r,'candidate/seal.json'),rel.seal)
const seal=require(p.join(first,'seal.json')),backend=require(p.join(r,'candidate/seal.json')),src=require(p.join(r,'source.json')),all=new Map(require(p.join(P,'paired-src.json')).out.map(([x,,h])=>[x,h]))
a.equal(Object.keys(seal).length,80);a.equal(Object.keys(backend).length,70);a.equal(Object.keys(src).length,13)
for(const [n,h] of Object.entries(backend))check(p.join(r,'candidate',n),h)
a.equal(backend['main\\paper-worker.js'],rel.worker)
for(const [n,h] of Object.entries(src)){a.equal(all.get(p.normalize(n)),h);check(p.join(input,n),h)}
const worker=seal['main\\paper-worker.js'],ipc=seal['probe\\ipc.cjs'],chunk='main\\chunks\\layout-DaZFi_XB.js'
a.equal(ipc,rel.ipc);a.equal(ipc,backend['probe\\ipc.cjs']);a.notEqual(worker,rel.worker)
for(const [n,h] of Object.entries({'main\\index.js':'885541b4','main\\paper-worker.js':'8164de78',[chunk]:'08f6a54f','renderer\\assets\\Reader-CghVJPyg.js':'9b0bcd7a','preload\\index.mjs':'0750c492'}))a.ok(seal[n].startsWith(h))
function verify(dir){
 check(p.join(dir,'seal.json'),pinned['paired/seal.json'])
 for(const [n,h] of Object.entries(seal))check(p.join(dir,n),h)
 a.ok(f.readFileSync(p.join(dir,'main/paper-worker.js'),'utf8').includes('./chunks/layout-DaZFi_XB.js'))
}
verify(first)
if(!f.existsSync(dst))f.cpSync(first,dst,{recursive:true,errorOnExist:true,force:false})
verify(dst)
const frozen=p.join(q,'F7-src')
const manifest=Object.fromEntries([...all].filter(([n])=>n.startsWith('src\\')))
for(const [n,h] of Object.entries(manifest)){
 const dest=p.join(frozen,n)
 if(!f.existsSync(dest)){const from=p.join(input,n);check(from,h);f.mkdirSync(p.dirname(dest),{recursive:true});f.copyFileSync(from,dest,f.constants.COPYFILE_EXCL)}
 check(dest,h)
}
function track(run){
 const cp=require('child_process'),orig=cp.fork,proof={worker,ipc,chunk:seal[chunk],pids:[]}
 const save=()=>f.writeFileSync(p.join(run,'fork7.json'),JSON.stringify(proof,null,2))
 cp.fork=function(file,...args){
 a.equal(p.resolve(file),p.join(dst,'main/paper-worker.js'));check(file,worker);check(p.join(dst,chunk),seal[chunk])
 const child=orig.call(this,file,...args),ev={pid:child.pid,file}
 proof.pids.push(ev);save()
 child.once('message',()=>{ev.reply=true;save()})
 child.once('exit',(code,signal)=>{ev.exit={code,signal};save()})
 return child
 }
 require('module').syncBuiltinESMExports()
}
function seeds(){return ['test11','test26','test28'].map(n=>{const dir=p.resolve('.tmp/pr001-front-9db7d541',n,'private-paper-v1')
 return Object.fromEntries(f.readdirSync(dir,{recursive:true}).filter(x=>/\.(snapshot|jsonl)$/.test(x)).map(x=>[x,hash(p.join(dir,x))]))})}
if(require.main===module){
 const file=p.join(q,'seal7-'+Date.now()+'.json');for(const [n,h] of Object.entries(manifest))check(p.join(input,n),h)
 f.writeFileSync(file,JSON.stringify({rel,pinned,seal,backend,src,manifest},null,2));console.log(file,Object.keys(manifest).length)
}
module.exports={q,prefix,first,seal,verify,track,seeds,bundle:'index-BeeVxk86.js'}
