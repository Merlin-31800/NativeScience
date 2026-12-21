const {pdf,text,sha}=require('./gold.cjs'),p=require('path'),f=require('fs'),a=require('assert/strict')
const ctrl=text(60,720,'Visible: 21 mg'),target=text(60,500,'Trial 83 mg')
const forms=[['pale','q .96 g\n'+target+'Q\n'],['reverse','q .12 .18 .28 rg 45 450 270 100 re f 1 g\n'+target+'Q\n'],['tiny','q .996 g\n'+target+'Q\n'],['near','q .9999 g\n'+target+'Q\n'],['one','q 0 g 106 475 30 60 re f Q\n'+text(60,500,'North   777   South')],['many','BT /F 14 Tf 60 500 Td (North ) Tj 1 g (777) Tj 0 g ( South) Tj ET\n'],['TJ','q 0 g 106 475 30 60 re f Q\nBT /F 14 Tf 60 500 Td [(North) -1300 (777) -900 (South)] TJ ET\n'],['cover',text(60,500,'North   777   South')+'q 1 g 103 474 32 62 re f Q\n']]
const bytes=pdf(forms.map(([,s])=>[ctrl+s]))
const pair=f.readFileSync('.tmp/pr001-front-9db7d541/test49/library/stress.pdf')
a.equal(sha(pair),'045a0afb3fe3ba5c425d369c8346c4a306d0f4f0841a624d203eb7b737e12c51')
function setup(dir){
 require('./ink4.cjs').setup(dir)
 a.equal(sha(f.readFileSync(p.join(dir,'stress.pdf'))),'a39f309b82f54e2af70b927740a9da359f98ee93c9cf0f1bc9f79d750ba0361f')
 f.writeFileSync(p.join(dir,'dual.pdf'),pair);f.writeFileSync(p.join(dir,'contrast.pdf'),bytes)
}
async function exercise({connect,run,save,test,copies}){
 const {createCanvas,loadImage}=require('@napi-rs/canvas'),id=require('crypto').randomUUID
 const rows=[],ok=x=>{a.ok(x.ok,JSON.stringify(x.error));return x.result}
 for(const name of ['dual','stress','contrast']){
 const c=await connect(name)
 for(let i=0;i<(name==='dual'?2:name==='stress'?4:forms.length);i++){
 const label=name==='contrast'?forms[i][0]:name+i
 const pg=ok(await c('getPage',{page0:i,rotation:0,scale:1})),blocks=pg.blocks.map(b=>b.text)
 const img=Buffer.from(pg.png);f.writeFileSync(p.join(run,label+'.png'),img)
 const ctx=createCanvas(600,800).getContext('2d');ctx.drawImage(await loadImage(img),0,0)
 function ink(x,y,w){
 const data=ctx.getImageData(x,y,w,28).data,bg=data.slice(0,3)
 let count=0,max=0
 for(let k=0;k<data.length;k++)if(k%4!==3){const d=Math.abs(data[k]-bg[k%4]);if(d){count++;max=Math.max(max,d)}}
 return {count,max,bg:[...bg]}
 }
 const row={label,blocks,state:pg.state,control:ink(56,62,110),target:ink(56,282,90),center:ink(label==='many'?101:108,282,20),left:ink(57,282,40),right:ink(137,282,50)}
 rows.push(row)
 const visible=name==='contrast'&&i<4&&row.target.count>0
 const expected=visible?'Trial 83 mg':null
 const point=async(y,wanted,x)=>{
 const hit=await c('hit',{page0:i,u:x/600,v:y/800})
 const fr=await c('freeze',{parts:[{kind:'block',page0:i,blockId:hit.result?.blockId||'b99'}],separator:'\n'})
 const detail={hit,raw:fr.result?.raw,err:fr.error?.code};row['y'+y]=detail
 if(!wanted){test(label+'/absent',[hit.error?.code,fr.error?.code,blocks.some(t=>/777|83 mg/.test(t))],['AMBIGUOUS','NOT_READY',false]);return}
 test(label+'/select/'+y,fr.result?.raw,wanted)
 if(!fr.ok)return
 const snapshotId=fr.result.snapshotId
 ok(await c('copy',{opId:id(),userAction:true,format:'raw',snapshotId}))
 const ans=ok(await c('ask',{source:[snapshotId],question:wanted.includes('21')?'21':'83',mode:'lookup'}))
 const cite=ans.citations[0],jump=cite&&ok(await c('resolve',{snapshotId:cite.snapshot.snapshotId}))
 Object.assign(detail,{copy:copies.at(-1),ans,jump})
 test(label+'/chain/'+y,[detail.copy,ans.facts.map(x=>x.text),cite?.number,jump?.raw,jump?.fragments[0].frame.page0],[wanted,[wanted],1,wanted,i])
 }
 await point(725,'Visible: 21 mg',78)
 await point(505,expected,name==='contrast'&&i>=4?117:78)
 if(name==='contrast'&&i>=4){
 const sides=[]
 for(const u of [68,151]){
 const h=await c('hit',{page0:i,u:u/600,v:505/800})
 const frozen=h.ok&&await c('freeze',{parts:[{kind:'block',page0:i,blockId:h.result.blockId}],separator:'\n'})
 sides.push(frozen?.result?.raw?.trim()||h.error?.code)
 }
 row.sides=sides
 test(label+'/visible-parts',sides,['North','South'])
 }
 if(name!=='contrast')test(label+'/ink',[row.control.count>0,row.target.count,pg.state],[true,0,'mixed'])
 else if(i>=4)test(label+'/split',[row.center.count,row.left.count>0,row.right.count>0,blocks.some(x=>x.includes('777'))],[0,true,true,false])
 const rotated=ok(await c('getPage',{page0:i,rotation:270,scale:.15}))
 test(label+'/rotate',rotated.blocks.map(b=>b.text),blocks)
 save('contrast',rows)
 }
 for(const [mode,question] of [['lookup','777'],['summary','777'],['summary','']]){
 const ans=ok(await c('ask',{source:'document',mode,question}))
 rows.push({name,mode,question,ans})
 test(name+'/'+mode+'/'+question,question?[ans.facts.length,ans.citations.length]:[ans.facts.some(x=>x.text.includes('21 mg')),JSON.stringify(ans.citations).includes('Gain 777'),ans.complete],question?[0,0]:[true,false,false])
 }
 save('contrast',rows);await c('close',{})
 }
}
module.exports=async({js,user,test,save,copies,send})=>{
 const connect=async name=>{
 const c=await require('./ipc4.cjs').api(js).connect(name)
 return async(op,d)=>{if(op==='copy')for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,x:1,y:1,button:'left',clickCount:1})
 return c(op,d)}
 }
 await exercise({connect,run:user,test,save,copies})
}
module.exports.setup=setup
if(require.main===module){
 const {rootDir,open,scoped,run,writes,svc,save}=require('./base.cjs')
 setup(rootDir)
 const tests=[],test=(key,actual,wanted)=>{let pass=true;try{a.deepEqual(actual,wanted)}catch{pass=false}tests.push({key,actual,wanted,pass});save('tests',tests)}
 exercise({run,connect:async name=>scoped(await open(name+'.pdf')),copies:writes,test,save}).then(()=>{console.log(tests.length,tests.filter(x=>!x.pass).map(x=>x.key));if(tests.some(x=>!x.pass))process.exitCode=1}).catch(e=>{console.error(e);process.exitCode=2}).finally(()=>svc.revoke())
}