const {gold,open,scoped,page,freeze,ok,save,svc,run,p,f,assert}=require('./base.cjs')
async function test(){
 const call=scoped(await open())
 const report={}
 for(const i of [0,1,2,6]){
 const {png,...s}=await page(call,i)
 f.writeFileSync(p.join(run,i+'.png'),png)
 report[i]=s
 if(i===0||i===1){
 const endpoint=(t,offset)=>({blockId:s.blocks.find(b=>b.text===t).blockId,offset,page0:i})
 report['range'+i]=(await freeze(call,{kind:'range',from:endpoint('WEST0',0),to:endpoint('WEST2',5)})).raw
 }
 }
 const a=ok(await call('ask',{source:'document',mode:'lookup',question:'gain 91 mg'}))
 report.answer=a;save('probe',report)
 console.log(JSON.stringify([report.range0,report.range1,a.facts]))
 assert.deepEqual([report.range0,report.range1,a.facts],[gold.left,gold.left,[]])
}
test().finally(()=>svc.revoke()).catch(e=>{console.error(e);process.exitCode=1})