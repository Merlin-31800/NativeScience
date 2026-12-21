const p=require('path'),f=require('fs'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const setup=lib=>{
 const bytes=f.readFileSync('.tmp/pr001-qa/run-aUIWEn/library/contrast.pdf')
 a.equal(sha(bytes),'9f63b29d9f93b7a5cc5d01f334f6d3063630e648862c5b3c5d0d021b7545448e')
 f.writeFileSync(p.join(lib,'contrast.pdf'),bytes)
 const full=Buffer.from(bytes.toString('latin1').replace('0 g 106 475 30 60 re f Q\nBT /F 14 Tf 60 500 Td [(North)','1 g 106 475 30 60 re f Q\nBT /F 14 Tf 60 500 Td [(North)'),'latin1')
 a.equal(bytes.filter((v,i)=>full[i]!==v).length,1)
 f.writeFileSync(p.join(lib,'normal.pdf'),full)
}
module.exports=async({js,open,close,click,button,loadedPage,wait,test,save,shot,drag,events,preview})=>{
 const {connect}=require('./ipc4.cjs').api(js)
 for(const doc of ['contrast','normal']){
 const n=6,clean=doc==='normal',log={doc}
 await open(doc);await click("$('nav button[aria-label=\"第 7 页\"]')");await loadedPage(n);await wait(380)
 const c=await connect(doc)
 const pg=(await c('getPage',{page0:n,scale:1,rotation:0})).result
 Object.assign(log,{layout:c.doc.layout,blocks:pg.blocks,state:pg.state,sha:c.doc.sha256,points:[],drag:[]})
 for(const x of [63,68,74,82,91,117,150,155,164,172]){
 const hit=await c('hit',{page0:n,u:x/600,v:505/800})
 const frozen=hit.ok&&(await c('freeze',{parts:[{kind:'block',blockId:hit.result.blockId,page0:n}],separator:'\n'})).result
 await drag([n,x,505],[n,x,505],false,600,800)
 const raw=await preview()
 log.points.push({x,hit,raw,frozen:frozen?.raw})
 test(doc+'-point'+x,x===117?!!raw?.includes('777'):!!raw?.includes(x<100?'North':'South'),x===117?clean:true)
 }
 for(const [l,r] of [[61,93],[149,183],[61,183]])for(const reverse of [false,true]){
 const start=events.length
 await drag([n,l,505],[n,r,505],reverse,600,800)
 const raw=await preview(),message=await js("$('.pr-toast')?.innerText")
 log.drag.push({l,r,reverse,raw,message,ops:events.slice(start).filter(x=>x.op)})
 test(doc+'-drag-'+l+'-'+r+'-'+reverse,l===61&&r===183?(raw?.split(/\s+/).join(' ')===(clean?'North 777 South':process.env.QA_VERSION==='F7'?'North〔中间内容已省略〕South':'North South')):raw?.trim(),l===61&&r===183?true:l===61?'North':'South')
 }
 await shot(doc+'-select')
 log.pageText=await js("$('[data-page=\"6\"]').innerText")
 log.summary=[]
 for(const question of ['','777','North','South']){
 const r=await c('ask',{mode:'summary',source:'document',question});log.summary.push(r.result)
 }
 await button('整篇速读');await wait(650);log.ui=await js("$('.pr-history').innerText")
 await shot(doc+'-summary')
 test(doc+'-complete',!log.summary[0].complete,true)
 test(doc+'-summary',log.summary[1].citations.some(x=>x.snapshot.fragments.some(y=>y.frame.page0===n)),clean)
 save(doc,log)
 await c('close',{});await close()
 }
}
module.exports.setup=setup