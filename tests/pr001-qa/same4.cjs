const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const pdf=f.readFileSync('.tmp/pr001-front-9db7d541/test49/library/stress.pdf')
a.equal(sha(pdf),'045a0afb3fe3ba5c425d369c8346c4a306d0f4f0841a624d203eb7b737e12c51')
module.exports=async({js,open,close,button,click,loadedPage,wait,test,shot,events,copies,drag,preview,until,save})=>{
 const {connect}=require('./ipc4.cjs').api(js),c=await connect('stress')
 const details=[]
 const last=op=>events.filter(x=>x.op===op).at(-1)
 await open('stress')
 for(const n of [0,1]){
 const page=await c('getPage',{page0:n,scale:1,rotation:0})
 const hit=await c('hit',{page0:n,u:78/600,v:505/800})
 const blocked=await c('freeze',{parts:[{kind:'block',page0:n,blockId:hit.result?.blockId||'b1'}],separator:'\n'})
 test('hit-'+n,[hit.error?.code,blocked.error?.code],['AMBIGUOUS','NOT_READY'])
 await click("$('nav button[aria-label=\"第 "+(n+1)+" 页\"]')");await loadedPage(n);await wait(300)
 const ink=await js('('+function(n){
 const img=document.querySelector('[data-page="'+n+'"] img'),canvas=document.createElement('canvas')
 const w=canvas.width=img.naturalWidth,h=canvas.height=img.naturalHeight
 const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0)
 const diff=(x,y,dx,bg)=>ctx.getImageData(Math.round(x*w/600),Math.round(y*h/800),Math.round(dx*w/600),Math.round(35*h/800)).data.filter((x,j)=>j%4!==3&&x!==bg).length
 return {w,h,hidden:diff(55,280,110,n===1?0:255),visible:diff(55,60,110,255)}
 }+')('+n+')')
 test('ink-'+n,[ink.hidden,ink.visible>0],[0,true])
 await shot('before-'+n)
 const detail={n,ink,blocks:page.result.blocks,hit,blocked,chains:[]}
 details.push(detail)
 for(const y of [505,725]){
 await drag([n,78,y],[n,78,y],false,600,800)
 const raw=await preview(),wanted=y===505?null:'Visible: 21 mg'
 test('selected-'+n+'-'+y,raw||null,wanted)
 if(!raw)continue
 const frozen=last('freeze').raw
 await button('复制');await click("btn('放入 Chat')||btn('替换附件')");await button('发送');await wait(280)
 const answer=last('ask')
 await click("all('.pr-history article').at(-1).querySelector('.pr-ref')")
 await until("$('[data-page=\""+n+"\"] .pr-flash')")
 const chain={raw,frozen,copy:copies.at(-1),answer,jump:last('resolve').raw,page:n}
 detail.chains.push(chain)
 test('chain-'+n+'-'+y,[frozen,chain.copy,answer.submitted,answer.facts[0].text,answer.facts[0].references,chain.jump],[wanted,wanted,[wanted],wanted,[1],wanted])
 await shot('jump-'+n+'-'+y)
 }
 save('point',details)
 }
 await button('整篇速读');await wait(500)
 const answer=last('ask')
 save('summary',answer)
 test('summary',answer.facts.map(x=>x.text),['Visible: 21 mg','Visible: 21 mg'])
 await shot('summary');await close();await c('close',{})
}
module.exports.setup=lib=>f.writeFileSync(p.join(lib,'stress.pdf'),pdf)