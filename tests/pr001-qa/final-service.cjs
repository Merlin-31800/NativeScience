const {open,scoped,svc,save,p,f,rootDir,page,ok,freeze,assert}=require('./base.cjs')
const {expected,layout}=require('./mask.cjs')
const {createCanvas,loadImage}=require('@napi-rs/canvas')
const evidence=[]
const add=(name,pass,data)=>{evidence.push({name,pass,data});save('checks',evidence)}
async function run(){
 f.writeFileSync(p.join(rootDir,'visibility.pdf'),Buffer.from(require('./visibility.cjs'),'latin1'))
 f.writeFileSync(p.join(rootDir,'layout.pdf'),layout)
 const doc=await open('visibility.pdf'),c=scoped(doc)
 for(const [i,mode] of ['7Tr','clip','occluded','alpha0'].entries()){
 const {png,blocks,state}=await page(c,i)
 f.writeFileSync(p.join(rootDir,'..',mode+'.png'),png)
 const ctx=createCanvas(600,800).getContext('2d');ctx.drawImage(await loadImage(Buffer.from(png)),0,0)
 const ink=y=>ctx.getImageData(50,y,300,50).data.filter(x=>x!==255).length
 const hidden=blocks.find(b=>b.text.includes('777')),visible=blocks.find(b=>b.text.includes('21 mg'))
 let reply
 if(hidden){
 const snapshot=await freeze(c,{kind:'block',page0:i,blockId:hidden.blockId})
 reply=ok(await c('ask',{mode:'lookup',source:[snapshot.snapshotId],question:'777'}))
 }
 add(mode,ink(270)===0&&ink(50)>0&&!!visible&&!hidden,{state,blocks,visible:ink(50),invisible:ink(270),reply})
 }
 await c('close')
 const h=scoped(await open('layout.pdf'))
 for(const i of [0,1])for(const scale of [.15,1,1.333,2]){
 const {png,blocks,width,height}=await page(h,i,scale)
 const ctx=createCanvas(width,height).getContext('2d');ctx.drawImage(await loadImage(Buffer.from(png)),0,0)
 const ink=ctx.getImageData(0,0,width,height).data.filter((v,j)=>j%4===0&&v<255).length
 const valid=expected.lines.filter(x=>x.page0===i).every(x=>blocks.some(b=>b.text===x.text&&b.quad.flat().every((v,j)=>Number.isFinite(v)&&v>=0&&v<=1&&Math.abs(v-(x.cell?.quad||x.quad).flat()[j])<=1e-7)&&b.quad[2][0]>b.quad[0][0]&&b.quad[2][1]>b.quad[0][1]))
 const target=expected.cases.at(-1).fragments[i]
 const point=async index=>ok(await h('hit',{page0:i,u:target.quad[index][0]+(index?-.00001:.00001),v:(target.quad[0][1]+target.quad[2][1])/2}))
 const from=await point(0),to=await point(1)
 const snap=await freeze(h,{kind:'range',from,to})
 const jumped=ok(await h('resolve',{snapshotId:snap.snapshotId}))
 add('service-'+i+'-'+scale,valid&&ink>0&&snap.raw===target.id&&jumped.raw===snap.raw&&from.offset===0&&to.offset===target.end,{ink,valid,from,to,raw:snap.raw})
 }
}
run().catch(e=>{console.error(e);process.exitCode=2}).finally(()=>{svc.revoke();console.log(evidence.map(x=>[x.name,x.pass,x.data.invisible,x.data.ink]));if(evidence.some(x=>!x.pass))process.exitCode=1})