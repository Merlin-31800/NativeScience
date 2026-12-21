if(process.env.QA_VERSION==='F7B'){module.exports=require('./seal7b.cjs');return}
if(process.env.QA_VERSION==='F7'){module.exports=require('./seal7.cjs');return}
if(process.env.QA_VERSION==='V6'){module.exports=require('./seal6.cjs');return}
if(['V5','F5'].includes(process.env.QA_VERSION)){module.exports=require('./seal5.cjs');return}
const f=require('fs'),p=require('path'),{sha}=require('./gold.cjs'),assert=require('assert/strict')
if(['H','P4','P4b'].includes(process.env.QA_VERSION)){module.exports=require('./rc.cjs');return}
if(process.env.QA_VERSION==='F'){module.exports=require('./follow.cjs');return}
const review=process.env.QA_VERSION==='review1'
const native=process.env.QA_VERSION==='native3'
const qa2=process.env.QA_VERSION==='qa2',focus=/^focus(-before)?$/.test(process.env.QA_VERSION),version=review?'review1':native?'native3':focus?'focus':qa2?'qa2':'first',prefix=review?'R1':native?'N3':focus?'M3-focus':qa2?'M3-qa2':'M3'
const q=p.resolve('.tmp/pr001-qa'),front=p.resolve('.tmp/pr001-front-9db7d541'),first=p.join(front,version)
const seal=require(p.join(first,'seal.json')),src=require(p.join(front,version+'-src.json'))
const h=n=>sha(f.readFileSync(n))
assert.equal(h(p.join(first,'seal.json')),review?'4e37adfeaab44e99e5d0837fd5e08815c5b39f020aacca4b9fb7643a9f7d637c':native?'603c3ed77e2836d145f73bf633c7ae582c42d35807233bc3c69ca9f1f7a35505':focus?'a44a9f3ce0ff09b2436bf3310d356771fc0f9f94d999a2cb6fdb99fddc8c5eaf':qa2?'22c1ec3e9500213aa1f444349a1ed23e01b2e4a59db52614a2736d5fe66b1481':'a10826ba431735534dab7b9c7a99ee14e3456c1c061c51bacc19863cb9f776b7')
assert.equal(h(p.join(front,version+'-src.json')),review?'2d665fdc1d4b42950d4e4cad41c03e06cbea6a25b507612fb4a48e869dc81f95':native?'0407ba812232371b17369672816d2549ab9390bce76c8ee42917b093e3560eef':focus?'40164976eaf36822d85d09ae3dcde28e1ba6191cef91f4557d182c437ab82192':qa2?'78bf498932ec675b68615ba5c360725e07d85ff9ae09cd5eaaef6fec1c811e0c':'8414f2f66011c60f338ed394592e20ccded188fe5db9bd85612bce0de03e27c2')
function verify(dir){
 for(const [file,hash] of Object.entries(seal))assert.equal(h(p.join(dir,file)),hash,file)
 return Object.keys(seal).length
}
if(require.main===module){
 const files=verify(first),drift=[],matched=[],srcA=require(p.join(q,'freeze.json')).hashes
 const dest=p.join(q,prefix)
 if(!f.existsSync(dest))f.cpSync(first,dest,{recursive:true,errorOnExist:true,force:false})
 verify(dest)
 for(const [name,,hash] of src.out.filter(([n])=>n.startsWith('src\\')||n.startsWith('tests\\paper-ui')||n==='package-lock.json')){
 const cached=srcA[name.replaceAll('\\','/')]===hash
 if(cached){assert.equal(h(p.join(q,'A',name)),hash);continue}
 if(!f.existsSync(name)||h(name)!==hash){drift.push(name);continue}
 const file=p.join(q,prefix+'-src',name)
 if(!f.existsSync(file)){f.mkdirSync(p.dirname(file),{recursive:true});f.copyFileSync(name,file)}
 assert.equal(h(file),hash);matched.push(name)
 }
 const result={files,drift,matched,sourceCount:src.out.length,worker:seal['main\\paper-worker.js'],preload:seal['preload\\index.mjs'],firstSrc:h(p.join(front,version+'-src.json')),seal:h(p.join(first,'seal.json'))}
 console.log(result);f.writeFileSync(p.join(q,'seal-'+Date.now()+'.json'),JSON.stringify(result,null,2))
}
module.exports={verify,seal,first,q,prefix,qa2,bundle:review?'index-Cc9Trs-7.js':native?'index-DrQegS_F.js':focus?'index-BHLTpt9w.js':qa2?'index-XSHe1lQz.js':'index-B1P9HU0V.js'}