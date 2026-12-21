const a=require('assert/strict'),id=require('crypto').randomUUID
async function run({connect,copies,test,save}){
const rows=[]
for(const doc of ['contrast','normal']){
 const c=await connect(doc),n=6,clean=doc==='normal',ok=x=>{a.ok(x.ok);return x.result}
 const pg=ok(await c('getPage',{page0:n,scale:1,rotation:0}))
 const hit=async x=>c('hit',{page0:n,u:x/600,v:505/800})
 const detail={doc,blocks:pg.blocks,points:[],ranges:[],ans:[]};rows.push(detail)
 const fr=parts=>c('freeze',{parts,separator:'\n'})
 for(const x of [63,68,74,82,91,117,150,155,164,172]){
 const h=await hit(x)
 const target=x===117?clean?'777':null:x<100?'North':'South'
 const b=h.ok?pg.blocks.find(b=>b.blockId===h.result.blockId):null
 test(doc+'-point'+x,b?.text||h.error?.code,target||'AMBIGUOUS')
 detail.points.push({x,h});save('ranges',rows)
 }
 for(const [l,r,t] of [[61,93,'North'],[113,135,clean?'777':null],[149,183,'South'],[61,183,clean?'North\n777\nSouth':'North\nSouth']]){
 for(const reverse of [false,true])for(const cont of l===61&&r===183?[false,true]:[false]){
 const k=[doc,l,r,reverse,cont].join('-'),from=await hit(reverse?r:l),to=await hit(reverse?l:r)
 const record={k,from,to};detail.ranges.push(record)
 if(!t){
 test(k+'-endpoints',[from.error?.code,to.error?.code],['AMBIGUOUS','AMBIGUOUS'])
 const fake=await fr([{kind:'block',page0:n,blockId:'b2'}]);test(k+'-forged',fake.error?.code,'NOT_READY');continue
 }
 const f=await fr([{kind:'range',from:ok(from),to:ok(to),continueColumns:cont}])
 record.f=f;save('ranges',rows)
 const gap=!clean&&l===61&&r===183
 if(gap){
 test(k+'-no-hidden',!f.result?.raw.includes('777'),true)
 test(k+'-kept',f.result?.fragments.map(z=>z.text)||f.error.code,['North','South'])
 }else test(k+'-contents',[f.result?.raw,f.result?.fragments.map(z=>z.text)],[t,t.split('\n')])
 if(!f.ok)continue
 const s=f.result
 ok(await c('copy',{snapshotId:s.snapshotId,userAction:true,format:'raw',opId:id()}))
 const ask=ok(await c('ask',{source:[s.snapshotId],mode:'lookup',question:''}))
 const jumps=[]
 for(const cit of ask.citations)jumps.push(ok(await c('resolve',{snapshotId:cit.snapshot.snapshotId})))
 Object.assign(record,{copy:copies.at(-1),ask,jumps})
 test(k+'-copy',record.copy,s.raw)
 test(k+'-answers',ask.facts.map(x=>x.text).join('\n'),s.raw)
 test(k+'-jump',jumps.flatMap(v=>v.fragments.map(z=>[z.text,z.quad,z.frame.page0])),s.fragments.map(z=>[z.text,z.quad,n]))
 save('ranges',rows)
 }}
 for(const mode of ['lookup','summary'])for(const question of ['North','South','777','']){
 const ans=ok(await c('ask',{source:'document',mode,question}))
 const here=ans.citations.filter(x=>x.snapshot.fragments.some(z=>z.frame.page0===n))
 detail.ans.push({mode,question,ans})
 if(question)test([doc,mode,question].join('-'),here.map(x=>x.snapshot.raw),question==='777'&&!clean?[]:[question])
 else if(mode==='summary')test(doc+'-partial',[ans.complete,here.map(x=>x.snapshot.raw)],[false,['Visible: 21 mg']])
 }
 await c('close',{});save('ranges',rows)
}
}
module.exports=async({js,send,test,save,copies})=>{
 const connect=async name=>{const c=await require('./ipc4.cjs').api(js).connect(name)
 return async(op,d)=>{if(op==='copy')for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,x:1,y:1,button:'left',clickCount:1});return c(op,d)}}
 await run({connect,test,save,copies})
}
if(require.main===module){
 const {rootDir,open,scoped,save,writes,svc}=require('./base.cjs')
 require('./tj5.cjs').setup(rootDir)
 const arr=[],test=(key,actual,wanted)=>{let pass=true;try{a.deepEqual(actual,wanted)}catch{pass=false};arr.push({key,actual,wanted,pass});save('tests',arr)}
 run({connect:async d=>scoped(await open(d+'.pdf')),test,save,copies:writes}).then(()=>{console.log(arr.length,arr.filter(x=>!x.pass).map(x=>x.key));if(arr.some(x=>!x.pass))process.exitCode=1}).catch(e=>{console.error(e);process.exitCode=2}).finally(()=>svc.revoke())
}