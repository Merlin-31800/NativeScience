const {f,p,rootDir,svc,open,scoped,save,assert}=require('./base.cjs')
const {layout}=require('./mask.cjs')
f.writeFileSync(p.join(rootDir,'layout.pdf'),layout)
async function test(){
 const c=scoped(await open('layout.pdf')),result=[]
 for(const page0 of [0,1])for(const scale of [.15,1,1.333,2]){
 const r=await c('getPage',{page0,scale,rotation:0})
 const {png,...page}=r.result||{}
 result.push({page0,scale,error:r.error,page})
 }
 save('layout',result);console.log(result.map(x=>[x.page0,x.scale,x.error?.code,x.page.state]));assert.ok(result.every(x=>x.page.state))
}
test().finally(()=>svc.revoke())