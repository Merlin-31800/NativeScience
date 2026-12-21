const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const q=p.resolve('.tmp/pr001-qa'),prefix=process.env.QA_VERSION,r=p.resolve('.tmp/pr001-backend-qa06/rc'),E=p.resolve('.tmp/pr001-perf-622197ea'),five=prefix==='F5',first=five?p.join(E,'five'):p.join(r,'candidate'),dst=p.join(q,prefix)
a.ok(['V5','F5'].includes(prefix))
const hash=x=>sha(f.readFileSync(x)),check=(x,v)=>a.equal(hash(x),v,x)
check(p.join(r,'source.json'),'2a434e093b946cca5b29c0b3c834a27d7e8d84397e298f88b8fd97480db6cd27')
check(p.join(first,'seal.json'),five?'995f8d6b9b33d5066e3cba8ef48d7ad665eb134b599b28a7ed7e65ea7d85bed4':'9e201f656fcb56fbb914603bcc8c9e46b06696a885a830336c9dfc34c097237b')
check(p.join(q,'H-1797619958764.json'),'3da6eb0ec43ac9da0563cf62900b086ec023aed93be73af5d61c6f1fa172e330')
const seal=require(p.join(first,'seal.json')),src=require(p.join(r,'source.json')),manifest={...require(p.join(q,'H-1797619958764.json')).manifest,...src}
a.equal(Object.keys(src).length,13);a.equal(Object.keys(seal).length,five?80:70)
if(five){
 for(const [file,h] of Object.entries({'five-src.json':'9dc526fa1cb737ad52648d0eb9c96e708385c86dfe704e5613d25735ef4aa2d5','five.log':'832b9df90233357e2bdeefeb5efd0df07559a3b5dd5ae1e3f0e8a9de272539fd','verify.log':'db3cdee5829034cfc2069a96211d5468e28ee3f50f4bce495af600c6b4cca20e'}))check(p.join(E,file),h)
 const list=require(p.join(E,'five-src.json')).out
 for(const [n,h] of Object.entries(src)){check(p.join(E,'five-source',n),h);a.equal(list.find(x=>x[0].replaceAll('\\','/')===n)[2],h)}
 const vp=list.find(x=>x[0].endsWith('paperReader\\Viewport.tsx'))
 const dst=p.join(q,'V5-src',vp[0])
 if(!f.existsSync(dst)){check(vp[0],vp[2]);f.mkdirSync(p.dirname(dst),{recursive:true});f.copyFileSync(vp[0],dst,f.constants.COPYFILE_EXCL)}
 check(dst,vp[2])
}
const worker=five?'2082f1a9bc87f3d4d519a0a264332637844d6c339feff9df74c1e29c28332158':'864ab2df3e145fdc85400f0a48585153ab438f6648a4af7851306bb3ce5f4d42',ipc='77c9eaca69670dd770195d49671ac167c290a7486da1a200f7ace555a5f921b7'
function verify(dir){
 a.equal(seal['main\\paper-worker.js'],worker);a.equal(seal['probe\\ipc.cjs'],ipc)
 for(const [n,h] of Object.entries(seal))check(p.join(dir,n),h)
}
verify(first)
if(!f.existsSync(dst))f.cpSync(first,dst,{recursive:true,errorOnExist:true,force:false})
verify(dst)
for(const [n,h] of Object.entries(manifest)){
 const target=p.join(q,'V5-src',n)
 if(!f.existsSync(target)){
 const from=src[n]?n:p.join(q,'H-src',n)
 check(from,h);f.mkdirSync(p.dirname(target),{recursive:true});f.copyFileSync(from,target,f.constants.COPYFILE_EXCL)
 }
 check(target,h)
}
function track(run){
 const cp=require('child_process'),orig=cp.fork,proof={worker,ipc,pids:[]}
 function save(){f.writeFileSync(p.join(run,'fork5.json'),JSON.stringify(proof,null,2))}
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
if(require.main===module){const dest=p.join(q,'seal5-'+Date.now()+'.json');f.writeFileSync(dest,JSON.stringify({manifest,seal,worker,ipc},null,2));console.log(dest,Object.keys(manifest).length)}
module.exports={q,prefix,first,seal,verify,track,seeds,bundle:five?'index-BuUoUG7C.js':'index-FzBp1XSV.js'}