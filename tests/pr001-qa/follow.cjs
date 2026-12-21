const f=require('fs'),p=require('path'),{sha}=require('./gold.cjs'),assert=require('assert/strict')
const q=p.resolve('.tmp/pr001-qa'),prefix='F',d=p.resolve('.tmp/pr001-backend-followup'),first=p.join(d,'final/candidate')
const h=x=>sha(f.readFileSync(x))
assert.equal(h(p.join(first,'seal.json')),'8abdcbf481c69a91849f8273ea226378b741d2f40bdc1732afef4f6172b41e25')
assert.equal(h(p.join(d,'record.json')),'cdde393ff5f371186cdfa8587cd80e4cd2c4a04ef0299d155a55b9c7d973ea06')
const seal=require(p.join(first,'seal.json')),sources=require(p.join(d,'record.json')).sources
function verify(dir){for(const [name,hash] of Object.entries(seal))assert.equal(h(p.join(dir,name)),hash,name);assert.equal(Object.keys(seal).length,66)}
verify(first)
const dest=p.join(q,prefix)
if(!f.existsSync(dest))f.cpSync(first,dest,{recursive:true})
verify(dest)
const src=p.join(q,'F-src'),files={}
const base=require(p.join(q,'freeze.json')).hashes
const paths=Object.keys(base).filter(n=>/^src\/(shared\/|main\/(library|automation\/lock-primitive)\/|packages\/docx-engine\/)/.test(n))
for(const name of [...paths,...Object.keys(sources).filter(n=>n.startsWith('src/main/paperReader/'))]){
 const hash=sources[name]?.after||base[name],out=p.join(src,name)
 if(!f.existsSync(out)){
 const input=['A','M3-focus-src'].map(folder=>p.join(q,folder,name)).concat([name]).find(n=>f.existsSync(n)&&h(n)===hash)
 assert.ok(input,name);f.mkdirSync(p.dirname(out),{recursive:true});f.copyFileSync(input,out)
 }
 assert.equal(h(out),hash,name);files[name]=hash
}
if(require.main===module){console.log(Object.keys(files).length);f.writeFileSync(p.join(q,'F-source.json'),JSON.stringify(files,null,2))}
module.exports={first,q,seal,verify,prefix,bundle:'index-B1P9HU0V.js'}