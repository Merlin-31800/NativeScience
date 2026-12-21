// Run at project root. These digests pin the archived inputs, not the evolving working tree.
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')
const hash=file=>require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const root=path.resolve('.tmp/dw001-mx-3a85edbe')
function check(dir,name,sha,count,sub=''){
  const file=path.join(root,dir,name)
  assert.equal(hash(file),sha,file)
  const data=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))
  const records=Array.isArray(data)?data.map(row=>[row.path,row.actual]):Object.entries(data)
  assert.equal(records.length,count,file)
  const base=path.resolve(root,dir,sub)
  const seen=new Set()
  for(const [key,value] of records){
    const full=path.resolve(base,key), local=path.relative(base,full)
    assert.ok(local && !path.isAbsolute(local) && !local.split(path.sep).includes('..'),key)
    assert.ok(!seen.has(local),key)
    seen.add(local)
    assert.equal(hash(full),value,full)
  }
  if(sub==='bundle')assert.equal(fs.readdirSync(base,{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).length,count)
  return data
}
const pairs=[
  ['PAIR6',912,'560d768d4849c98064019234f81c687733445907c49d02d95e30d5b764987740','1276bd8a72ffe2c501a9711672620e4e80bef3075f112766ade767a77b7f4121'],
  ['PAIR7',912,'1f4d2ebd82c3c3754d50cc4d31a5821ed147151d38d81417a9ada456c9827481','a9a892f2286fe828f98de32ab337765188afaaee7156a2e88ae10506864dd68d'],
  ['PAIR7b',912,'928c3953c7933e3b314f1b905c61405b968a19ceba5a0c62ef8c1de11806dbe9','467986774ed90983bcd0e9c78ad57ff28bf25c29e3db81f27d36e533d0a640c8'],
  ['PAIR9',918,'835d21e8adaa42e5cd5c3dd61befc499c39d9e91a12d7b29f42b2794a041d2c6','290a9394541c6555cf3f6d602c255358fad1567d6f4e73892130cf87c97595c2'],
  ['PAIR10',918,'6970716c04c6b895cdb083d134f2e7f627278bde7fc0f215c9294fce5649405b','e5eaaf52a82c54b7716a0d80c6791f9f6b6e31ab6c7357f0d5e3c3c997a61320'],
  ['PAIR11',918,'e7c7ace961de0505cef980687e7a39148b26906f441619093de7957058b6a6ff','a209dc170b3869376d0befec5c6386507e6c77752a917cf15b39e95aa262c17e']
]
let prev,inputs
for (const [dir,n,manifest,bundle] of pairs){
  inputs=check(dir,'inputs.json',manifest,n)
  check(dir,'bundle.json',bundle,73,'bundle')
  const changed=prev?Object.keys(inputs).filter(k=>prev[k]!==inputs[k]):[]
  if(dir==='PAIR7b')assert.deepEqual(changed,['src/main/docxWritingModel.ts'])
  console.log(dir,n,73,'changed or added',changed.length)
  prev=inputs
}
const backend=check('backend4','inputs.json','754c7dc9c387195e86949aef23a42244e220ca2c9afad0e3fab12dbc4d6d0c4b',93)
let src=0
for(const [file,sha] of Object.entries(backend))if(file.startsWith('src/')){
  assert.equal(inputs[file],sha,file)
  src++
}
assert.equal(src,60)
check('','protected.json','8bfcb6063b3a8e79cf5e4d4991bf1cdd634781be26274090bb2ba5fbad46c2e0',154,process.cwd())
console.log('PASS backend4',Object.keys(backend).length,'PAIR11 source',src,'protected',154)

