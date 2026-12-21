const p=require('path'),f=require('fs'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const source=f.readFileSync('.tmp/pr001-pair-d58019a7/controls/library/control.pdf')
a.equal(sha(source),'9b2ae124b20715bd7895f75caf51df1fe6f7a094301f32b72ecde183005bf874')
module.exports=async({js,open,close,click,button,drag,wait,until,preview,events,test,save,shot,loadedPage,copies})=>{
 const rows=[]
 await open('control')
 const c=await require('./ipc4.cjs').api(js).connect('control')
 for(const n of [0,1,2]){
 await click("$('nav button[aria-label=\"第 "+(n+1)+" 页\"]')");await loadedPage(n);await wait(360)
 if(await js("!!btn('续栏')"))await button('续栏')
 const pg=(await c('getPage',{page0:n,scale:1,rotation:0})).result
 const [,,W,H]=pg.view,pt=async x=>(await c('hit',{page0:n,u:x/W,v:256/H})).result,right=n?190:346
 a.equal(W,500);a.equal(H,400)
 const left=await pt(42),end=await pt(right)
 a.equal(left.offset,0);a.equal(end.offset,4)
 for(const cont of [false,true]){
 if(cont)await button('锁栏')
 for(const rev of [false,true]){
 const tag=[n,cont,rev].join('-')
 const fr=await c('freeze',{parts:[{kind:'range',from:rev?end:left,to:rev?left:end,continueColumns:cont}],separator:'\n'})
 await drag([n,42,256],[n,86,256],false,W,H)
 test(tag+'-prior',await preview(),'East')
 const i=events.length
 await drag([n,42,256],[n,right,256],rev,W,H)
 const raw=await preview(),toast=await js("$('.pr-toast')?.innerText"),actions=await js("!!btn('复制')||!!btn('添加笔记')||!!btn('放入 Chat')")
 const ops=events.slice(i).filter(e=>e.op)
 rows.push({tag,raw,toast,actions,ops,fr,left,end,links:pg.omissionLinks,blocks:pg.blocks});save('controls',rows);await shot(tag)
 const good=n===0&&cont
 if(process.env.QA_VERSION==='F7B')test(tag+'-request',ops.filter(x=>x.op==='freeze').map(x=>x.parts[0].continueColumns),[cont])
 test(tag+'-ipc',fr.ok?fr.result.raw:fr.error.code,good?'East\nWest':'AMBIGUOUS')
 test(tag+'-ui',[raw||null,actions,ops.some(e=>['saveNote','ask','copy','resolve'].includes(e.op))],[good?'East\nWest':null,good,false])
 if(n)test(tag+'-notice',/分段核对/.test(toast)&&!/续栏/.test(toast),true)
 else if(!cont)test(tag+'-locked',/续栏/.test(toast),true)
 }
 }
 }
 await c('close',{});await close()
}
module.exports.setup=lib=>f.writeFileSync(p.join(lib,'control.pdf'),source)