const bounds={North:[57,99],777:[110,138],South:[145,188]}
function measure(){
 const b=$('[data-page="6"]'),r=b.getBoundingClientRect(),im=b.querySelector('img'),canvas=document.createElement('canvas')
 const w=canvas.width=im.naturalWidth,h=canvas.height=im.naturalHeight,ctx=canvas.getContext('2d')
 ctx.drawImage(im,0,0)
 const data=ctx.getImageData(0,0,w,h).data
 const marks=[...b.querySelectorAll('.pr-flash')].map(el=>{
  const t=el.getBoundingClientRect()
  return {rect:[(t.x-r.x)*600/r.width,(t.y-r.y)*800/r.height,(t.right-r.x)*600/r.width,(t.bottom-r.y)*800/r.height],shown:t.top>=75&&t.bottom<=innerHeight&&t.left>=0&&t.right<=innerWidth}
 })
 const ink={}
 for(const [s,[left,right]] of Object.entries({North:[57,99],777:[110,138],South:[145,188]})){
 let total=0,covered=0
 for(let y=0;y<h;y++){
 const v=(y+.5)*800/h;if(v<282||v>=310)continue
 for(let x=0;x<w;x++){
 const u=(x+.5)*600/w
 if(u<left||u>=right||data[(x+y*w)*4]>=150)continue
 total++
 if(marks.some(({rect:[x0,y0,x1,y1]})=>u>=x0&&u<x1&&v>=y0&&v<y1))covered++
 }}
 ink[s]={total,covered}
 }
 return {w,h,marks,ink}
}
module.exports=async({events,open,close,click,button,loadedPage,drag,wait,save,shot,until,preview,type,test,js,copies})=>{
 const rows=[]
 for(const doc of ['contrast','normal']){
 const clean=doc==='normal',notes=[]
 await open(doc);await click("$('nav button[aria-label=\"第 7 页\"]')");await loadedPage(6);await wait(340)
 for(const [l,r,target] of [[113,135,clean?'777':null],[61,93,'North'],[149,183,'South'],[61,183,clean?'North\n777\nSouth':'gap']])for(const rev of [false,true]){
 const tag=[doc,l,r,rev].join('-'),select=()=>drag([6,l,505],[6,r,505],rev,600,800)
 const start=events.length
 await select()
 const raw=await preview(),row={tag,raw,pre:await js("$('.pr-preview')?.innerText"),toast:await js("$('.pr-toast')?.innerText"),freeze:events.slice(start).find(x=>x.op==='freeze')}
 rows.push(row);save('chains',rows);await shot(tag+'-preview')
 if(!target){test(tag+'-no',[raw||null,!!row.freeze?.ok,await js("!!btn('复制')||!!btn('添加笔记')")],[null,false,false]);continue}
 const gap=target==='gap',parts=gap?['North','South']:target.split('\n')
 const secure=x=>x==='North〔中间内容已省略〕South'
 test(tag+'-preview',gap?!!secure(raw):raw,gap?true:target)
 if(!raw){row.blocked=['copy','attach','submit','save','reopen','jump'];save('chains',rows);continue}
 test(tag+'-fragments',row.freeze?.fragments?.map(z=>[z.text,z.frame.page0]),parts.map(x=>[x,6]))
 test(tag+'-boundary',[row.freeze.raw,row.freeze.omissions||[],row.freeze.fragments.map(z=>[z.start,z.end]),!!row.pre?.includes('省略标记不属于原文')],[raw,gap?[{beforeFragment:1}]:[],parts.map(z=>[0,z.length]),gap])
 const old=copies.length
 await click("all('.pr-preview button').find(b=>b.innerText.startsWith('复制'))")
 row.copy=copies.slice(old);test(tag+'-copy',row.copy,[raw])
 await click("$('.pr-preview .pr-primary')");await until("$('.pr-compose pre')")
 row.attachment=await js("$('.pr-compose pre').textContent");test(tag+'-attach',row.attachment,raw)
 const prev=await js("all('.pr-history article').length");await button('发送')
 await until("all('.pr-history article').length>"+prev)
 const ans=row.ask=events.filter(x=>x.op==='ask').at(-1)
 test(tag+'-submit',[ans.submitted,ans.facts.map(z=>[z.text,z.references]),ans.cites.map(z=>[z.n,z.raw])],[[raw],parts.map((x,i)=>[x,[i+1]]),parts.map((x,i)=>[i+1,x])])
 test(tag+'-facts',ans.facts.map(x=>x.kind),parts.map(()=>'quote'))
 row.jumps=[]
 for(const [i,name] of parts.entries()){
 const link="all('.pr-history article').at(-1).querySelectorAll('.pr-ref')["+i+"]"
 if(!await js('!!'+link)){test(tag+'-link'+i,false,true);continue}
 await click(link);await until("$('[data-page=\"6\"] .pr-flash')");await wait(130)
 const m=await js('('+measure+')()')
 m.name=name;m.resolve=events.filter(x=>x.op==='resolve').at(-1);row.jumps.push(m)
 const denominator=Object.entries(m.ink).filter(([s])=>s!==name&&(clean||s!=='777')).map(([,v])=>v)
 const own=m.ink[name]
 const foreign=denominator.reduce((a,x)=>a+x.total,0),over=denominator.reduce((a,x)=>a+x.covered,0)
 Object.assign(m,{foreign,over,miss:own.total-own.covered})
 test(tag+'-ink'+i,[m.resolve?.raw,m.marks.some(e=>e.shown),own.total>0,foreign>0,m.miss,over],[name,true,true,true,0,0])
 await shot(tag+'-ref'+i);save('chains',rows)
 }
 await select();await until("$('.pr-preview pre')");await button('添加笔记');await type(tag);await button('保存')
 await until("all('.pr-history article p').some(e=>e.textContent==='"+tag+"')")
 const stored=await js("all('.pr-history article').find(a=>a.querySelector('p').textContent==='"+tag+"').querySelector('pre').textContent")
 row.saved=stored;test(tag+'-saved',stored,raw);notes.push([tag,raw]);await button('Chat');save('chains',rows)
 }
 await close();await open(doc);await button('笔记');await wait(400)
 test(doc+'-reopened',await js("all('.pr-history article').map(a=>[a.querySelector('p').textContent,a.querySelector('pre').textContent])"),notes)
 await shot(doc+'-reopen');await close()
 }
}