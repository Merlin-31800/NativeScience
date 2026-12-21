const f=require('fs'),p=require('path'),{sha}=require('./gold.cjs'),assert=require('assert/strict')
const d=p.resolve('.tmp/pr001-front-9db7d541'),q=p.resolve('.tmp/pr001-qa')
const h=file=>sha(f.readFileSync(file)),both=['native3','temp22'],list=both.map((name,i)=>{
 const dir=p.join(d,name),s=p.join(dir,'seal.json')
 assert.equal(h(s),['603c3ed77e2836d145f73bf633c7ae582c42d35807233bc3c69ca9f1f7a35505','cd0008fa82032d5e23a4eb6465f8710b3e5b409d8c2db38ee2c08c2150ace9c2'][i])
 const seal=require(s)
 for(const [key,v] of Object.entries(seal))assert.equal(h(p.join(dir,key)),v,key)
 return seal
})
const delta=[...new Set(list.flatMap(Object.keys))].filter(n=>list[0][n]!==list[1][n])
assert.ok(delta.every(n=>n.startsWith('probe\\')&&n!=='probe\\ipc.cjs'))
const record=p.join(d,'native3-source/record.json')
assert.equal(h(record),'cdde393ff5f371186cdfa8587cd80e4cd2c4a04ef0299d155a55b9c7d973ea06')
const verified=[]
for(const [name,meta] of Object.entries(require(record).sources)){
 const path=name.startsWith('src/')?p.join(d,'native3-source/paperReader',p.basename(name)):p.resolve(name)
 assert.equal(h(path),meta.after);verified.push(name)
}
function stamp(){
 const old=p.join(d,'test3')
 return Object.fromEntries(['library/sample.pdf',...f.readdirSync(p.join(old,'private-paper-v1'),{recursive:true}).map(n=>p.join('private-paper-v1',n))].filter(n=>f.statSync(p.join(old,n)).isFile()).map(n=>[n,h(p.join(old,n))]))
}
const data={delta,verified,counts:list.map(x=>Object.keys(x).length),old:stamp(),list}
if(require.main===module){console.log(data.counts,delta,verified.length);f.writeFileSync(p.join(q,'compare-'+Date.now()+'.json'),JSON.stringify(data,null,2))}
module.exports={data,stamp}