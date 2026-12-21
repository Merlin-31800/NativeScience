if(process.env.QA_VERSION==='F7B'){module.exports=require('./seal7b.cjs');return}
if(process.env.QA_VERSION==='F7'){module.exports=require('./seal7.cjs');return}
if(process.env.QA_VERSION==='V6'){module.exports=require('./seal6.cjs');return}
if(['V5','F5'].includes(process.env.QA_VERSION)){module.exports=require('./seal5.cjs');return}
const p=require('path'),f=require('fs'),assert=require('assert/strict'),{sha}=require('./gold.cjs')
const q=p.resolve('.tmp/pr001-qa'),d=p.resolve('.tmp/pr001-front-9db7d541'),rc=p.resolve('.tmp/pr001-backend-history/rc')
const prefix=process.env.QA_VERSION,b=prefix==='P4b',paired=b||prefix==='P4'
assert.ok(paired||prefix==='H')
const first=paired?p.join(d,b?'paired4b':'paired4'):p.join(rc,'candidate'),dest=p.join(q,prefix)
const h=x=>sha(f.readFileSync(x)),check=(file,hash)=>assert.equal(h(file),hash,file)
check(p.join(first,'seal.json'),b?'2c7383aefe3674017b494aeac70ebaec1b58fc030577b4cb0bab0f1333a7df13':paired?'79df56e4b3aed0576dfbb36bfa21a6c4f17ec2ad0f3e2416f95fdeaa88aeb91e':'04fc9a25f5f8540522bdb291272c542ed770fe8069b315500b564f28276419e8')
check(p.join(rc,'source.json'),'21c135e4b193d77e293ea8bee9e2d904dfedc77564baafc8689ef2eb9f74ec45')
check(p.join(q,'F-source.json'),'8c472ad56f22604b171103c0ce344ea36fde93166446ff8587a95f8315e9b8d9')
check(p.join(d,'paired4-src.json'),'8b082e5168c01900cc0cb15d5fffa8cead875c6de51c8cf0dc3bd33189b70a91')
check(p.join(d,'paired4.log'),'af1cc1daa5906c278a94c3186b6e795cf02de8a06c68356d27568da02b1d2ad4')
const sources=require(p.join(rc,'source.json')),src=require(p.join(d,'paired4-src.json')).out,seal=require(p.join(first,'seal.json'))
const changes=[]
if(b){
 check(p.join(d,'paired4b-src.json'),'c6d7322b34e1b96a06e1b10290df0bdc4123adc74498c9a6caa14f7cc54ad043')
 const original=require(p.join(d,'paired4/seal.json'))
 check(p.join(d,'paired4/seal.json'),'79df56e4b3aed0576dfbb36bfa21a6c4f17ec2ad0f3e2416f95fdeaa88aeb91e')
 for(const [k,v] of Object.entries(original))if(/^(main|preload)|ipc\.cjs$/.test(k))assert.equal(seal[k],v,k)
 assert.equal(Object.keys(seal).length,80)
 const map=out=>new Map(out.filter(([n])=>n.startsWith('src\\')).map(([n,,h])=>[n,h]))
 const A=map(src),B=map(require(p.join(d,'paired4b-src.json')).out)
 for(const k of new Set([...A.keys(),...B.keys()]))if(A.get(k)!==B.get(k))changes.push([k,A.get(k),B.get(k)])
 console.log(changes)
 assert.equal(changes.length,1);assert.ok(changes[0][0].endsWith('HistoryPanel.tsx'))
}
const manifest={...require(p.join(q,'F-source.json')),...sources}
assert.equal(Object.keys(sources).length,12)
for(const [name,hash] of Object.entries(sources)){
 check(p.join(d,'paired4-source',name),hash)
 assert.equal(src.find(([n])=>n.replaceAll('\\','/')===name)?.[2],hash,name)
}
for(const [name,hash] of Object.entries(manifest)){
 const out=p.join(q,'H-src',name),input=sources[name]?p.join(d,'paired4-source',name):p.join(q,'F-src',name)
 if(!f.existsSync(out)){check(input,hash);f.mkdirSync(p.dirname(out),{recursive:true});f.copyFileSync(input,out,f.constants.COPYFILE_EXCL)}
 check(out,hash)
}
function verify(dir){
 for(const [n,v] of Object.entries(seal))check(p.join(dir,n),v)
 if(!paired)assert.equal(Object.keys(seal).length,66)
 check(p.join(dir,'probe/ipc.cjs'),'7f560c5fbd1147a5f9ceb8b2c143a63dad2ecda012bd01c6a2652e6d78710760')
 check(p.join(dir,'main/paper-worker.js'),paired?'1088d17615c3672521e03817421ae8b26a0d34fe6ef79d07c709b07b5f7e8011':'2ae649a5b488eccaebcd64db9db048d372e20bafdb01dcbecf84724ca1dbc9ff')
}
verify(first)
if(!f.existsSync(dest))f.cpSync(first,dest,{recursive:true,errorOnExist:true,force:false})
verify(dest)
function seeds(){
 return (b?['test11']:['test3','test26','test28']).map(n=>{
 const root=p.join(d,n,'private-paper-v1'),files=f.readdirSync(root,{recursive:true}).filter(x=>/\.(snapshot|jsonl)$/.test(x))
 const snap=JSON.parse(f.readFileSync(p.join(root,files.find(x=>x.endsWith('.snapshot')))))
 const event=JSON.parse(f.readFileSync(p.join(root,files.find(x=>x.endsWith('.jsonl'))),'utf8').split('\n')[0]).event
 assert.equal(snap.layout,(n==='test28'||n==='test11')?'native3':'native2')
 return {n,pdf:h(p.join(d,n,'library/sample.pdf')),layout:snap.layout,raw:snap.raw,body:event.note.body,fragments:snap.fragments,files:Object.fromEntries(files.map(x=>[x,h(p.join(root,x))]))}
 })
}
if(require.main===module){
 const result={prefix,changes,seal:h(p.join(first,'seal.json')),files:Object.keys(seal).length,manifest,sources,seeds:seeds()}
 console.log(result.files,Object.keys(manifest).length,result.seeds.map(x=>[x.n,x.layout,x.raw,x.body]))
 f.writeFileSync(p.join(q,prefix+'-'+Date.now()+'.json'),JSON.stringify(result,null,2))
}
module.exports={first,q,seal,verify,prefix,seeds,bundle:b?'index-FzBp1XSV.js':paired?'index-C0_abxf2.js':'index-B1P9HU0V.js'}