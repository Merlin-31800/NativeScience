const {sha,text,pdf}=require('./gold.cjs'),f=require('fs'),p=require('path'),a=require('assert/strict')
const source=f.readFileSync('.tmp/pr001-qa/run-o3x2Wt/library/visibility.pdf')
a.equal(sha(source),'d8b2c7ad3ae3f6755efe03bd5eb7b3edf0eb90c73236c5defdc9f33a894b5a78')
a.deepEqual(source,Buffer.from(require('./visibility.cjs'),'latin1'))
const visible=text(60,720,'Visible: 21 mg'),target=text(60,500,'Gain 777 mg'),white='q 1 g 50 470 220 65 re f Q\n'
const cases=[
 ['3Tr','zero',text(60,500,'Gain 777 mg','3 Tr')],
 ['inside','full','q 40 460 200 80 re W n\n'+target+'Q\n'],
 ['matrix-cover','zero',target+'q 1 g 2 0 0 2 50 470 cm 0 0 110 35 re f Q\n'],
 ['matrix-visible','full','q 1 0 0 1 20 100 cm\n'+text(40,400,'Gain 777 mg')+'Q\n'],
 ['partial','partial',target+'q 1 g 90 480 26 40 re f Q\n'],
 ['background','full',white+target],
 ['partial-clip','partial','q 40 460 48 80 re W n\n'+target+'Q\n'],
 ['clip-away-cover','full',target+'q 5 5 20 20 re W n\n'+white+'Q\n'],
]
const stress=[
 ['white-text','zero','q 1 g\n'+target+'Q\n'],
 ['thin-cover','zero',target+'q 1 G 3 w\n'+Array.from({length:15},(_,i)=>'50 '+(490+2*i)+' m 200 '+(490+2*i)+' l S\n').join('')+'Q\n'],
 ['white-background','zero',white+'q 1 g\n'+target+'Q\n'],
 ['black-on-black','black','q 0 g 50 470 220 65 re f Q\n'+target],
]
const sets={visibility:['7Tr','clip','occluded','alpha0'].map(n=>[n,'zero']),geometry:cases,stress}
function setup(dir){
 f.writeFileSync(p.join(dir,'visibility.pdf'),source)
 for(const [name,rows] of Object.entries({geometry:cases,stress}))f.writeFileSync(p.join(dir,name+'.pdf'),pdf(rows.map(x=>[visible+x[2]])))
}
async function suite({run,connect,copyLog,test,save}){
 const {createCanvas,loadImage}=require('@napi-rs/canvas')
 const id=require('crypto').randomUUID,ok=r=>{a.ok(r.ok,JSON.stringify(r.error));return r.result}
 const out=[]
 for(const [doc,rows] of Object.entries(sets)){
 const c=await connect(doc)
 const ask=async (mode,question='',source='document')=>ok(await c('ask',{mode,source,question}))
 for(const [page0,[key,expected]] of rows.entries()){
 const {blocks,png,state}=ok(await c('getPage',{page0,scale:1,rotation:0}))
 const bytes=Buffer.from(png);f.writeFileSync(p.join(run,key+'.png'),bytes)
 const ctx=createCanvas(600,800).getContext('2d');ctx.drawImage(await loadImage(bytes),0,0)
 const ink=(x,y,w,bg=255)=>ctx.getImageData(x,y,w,40).data.filter((x,j)=>j%4!==3&&x!==bg).length
 const upper=ink(50,60,220),lower=ink(55,280,130,expected==='black'?0:255),digits=ink(91,280,23)
 const info={doc,page0,key,expected,upper,lower,digits,blocks,state}
 out.push(info)
 const full=expected==='full',partial=expected==='partial'
 test('ink/'+key,upper===1353&&(full?lower>0&&digits>0:partial?lower>0&&digits===0:lower===0),true)
 async function point(v,raw,tag){
 const hit=await c('hit',{page0,u:(v===505?101:68)/600,v:v/800})
 const blockId=hit.result?.blockId||'b1'
 const r=await c('freeze',{parts:[{kind:'block',page0,blockId}],separator:'\n'})
 const data=info[tag]={hit,blockId,freeze:r.ok?r.result.raw:r.error.code}
 if(!raw)test('hidden/'+key,[hit.error?.code,r.error?.code,blocks.some(b=>b.text.includes('777'))],['AMBIGUOUS','NOT_READY',false])
 else test(tag+'/'+key,[hit.ok,r.result?.raw],[true,raw])
 if(!r.ok)return
 const s=r.result
 ok(await c('copy',{snapshotId:s.snapshotId,opId:id(),format:'raw',userAction:true}))
 const answer=await ask('lookup',v===505?'777':'21',[s.snapshotId])
 const ref=answer.citations[0]
 const resolve=ref&&ok(await c('resolve',{snapshotId:ref.snapshot.snapshotId}))
 Object.assign(data,{copy:copyLog.at(-1),answer,resolve})
 test('evidence/'+key+'/'+tag,[copyLog.at(-1),answer.facts.map(x=>x.text),ref?.number,resolve?.raw,resolve?.fragments[0].frame.page0],raw?[raw,[raw],1,raw,page0]:[undefined,[],undefined,undefined,undefined])
 }
 await point(725,'Visible: 21 mg','control')
 await point(505,full?'Gain 777 mg':null,'target')
 save('ink4',out)
 }
 for(const [mode,term] of [['lookup','777'],['summary','777'],['summary','']]){
 const res=await ask(mode,term)
 const ids=res.citations.filter(x=>x.snapshot.raw.includes('777')).map(x=>x.snapshot.fragments[0].frame.page0)
 test(doc+'/'+mode+'/'+term,ids.every(i=>rows[i][1]==='full')&&(term?ids.length===(doc==='geometry'?4:0):res.facts.some(t=>t.text==='Visible: 21 mg')),true)
 out.push({doc,mode,term,res,ids});save('ink4',out)
 }
 await c('close',{})
 }
}
module.exports={sets,setup,suite}
if(require.main===module){
 const {rootDir,open,scoped,run,writes,svc,save}=require('./base.cjs')
 setup(rootDir)
 const tests=[],test=(key,actual,wanted)=>{let pass=true;try{a.deepEqual(actual,wanted)}catch{pass=false}tests.push({key,actual,wanted,pass});save('tests',tests)}
 suite({run,connect:async name=>scoped(await open(name+'.pdf')),copyLog:writes,test,save}).then(()=>{console.log(tests.length,tests.filter(x=>!x.pass).map(x=>x.key));if(tests.some(x=>!x.pass))process.exitCode=1}).catch(e=>{console.error(e);process.exitCode=2}).finally(()=>svc.revoke())
}