const p=require('path'),f=require('fs'),{sha}=require('./gold.cjs'),assert=require('assert/strict')
const dir=p.resolve('docs/product/PR-001/fixtures/extended'),read=n=>f.readFileSync(p.join(dir,n))
const sums=read('SHA256SUMS')
assert.equal(sha(sums),'938ff8619da9c557c8bc707c3124db199f11a9c4021fbd340db4e4888c1f8572')
const rows=sums.toString().trim().split(/\r?\n/)
for(const row of rows){const [hash,n]=row.split(/\s+/);assert.equal(sha(read(n)),hash,n)}
const {docs}=JSON.parse(read('extended.json'))
const {entries}=JSON.parse(require('zlib').gunzipSync(read('extended-ink.json.gz')))
const load=f.readFileSync('.tmp/pr001-fixtures/load-q8Obmv/long-300.pdf')
assert.equal(sha(load),'2ab1a65e2c09dd9217b33109d5d2663ef664270e88ff143ab87efbff90e59d64')
function setup(lib){for(const {name} of docs)f.writeFileSync(p.join(lib,name+'.pdf'),read(name+'.pdf'))
 f.writeFileSync(p.join(lib,'long-300.pdf'),load)}
function count({target,other,view},rect){
 const [l,t,r,b]=rect
 let all=0,miss=0,beyond1=0,foreign=0,over=0
 for(const [good,runs] of [[true,target],[false,other]])for(const [y,x,end] of runs)for(let i=x;i<end;i++){
 const d=Math.max(l-i-.5,t-y-.5,i+.5-r,y+.5-b)
 if(good){all++;if(d>0)miss++;if(d>1)beyond1++}else{foreign++;if(d<=0)over++}
 }
 return {all,miss,beyond1,foreign,over}
}
module.exports=async ctx=>{
 const {js,open,close,shot,click,button,drag,type,until,loadedPage,preview,resize,test,save,events,copies,wait}=ctx
 const evidence=[]
 save('manifest',{entries:rows,load:{length:load.length,MiB:load.length/1048576,hash:sha(load)}})
 const goto=async n=>{await click("$('nav button[aria-label=\"第 "+(n+1)+" 页\"]')");await wait(280);await loadedPage(n)}
 const metrics=async(doc,c,i,view,tag)=>{
 const n=c.fragments[i].page0
 const select="'[data-page=\""+n+"\"] .pr-flash'"
 await until('$('+select+')',45);await wait(90)
 const result=await js("(()=>{const e=$("+select+"),s=e.closest('.pr-sheet'),r=e.getBoundingClientRect(),a=s.getBoundingClientRect(),img=s.querySelector('img');return {n:+s.dataset.page,visible:r.bottom>96&&r.y<innerHeight&&r.right>0&&r.x<innerWidth,box:[r.x-a.x,r.y-a.y,r.right-a.x,r.bottom-a.y],w:a.width,h:a.height,source:[img.naturalWidth,img.naturalHeight]}})()")
 const {width,height,transform}=view.view
 const rect=result.box.map((v,j)=>v*(j%2?height/result.h:width/result.w))
 const [l,b,r,t]=c.fragments[i].rect,[a,k,d,m,x,y]=transform
 const xs=[a*l+d*b+x,a*r+d*t+x],ys=[k*l+m*b+y,k*r+m*t+y]
 const expected=[Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)]
 const raw=count(view,rect),error=Math.max(...expected.map((z,j)=>Math.abs(z-rect[j])*(j%2?result.h/height:result.w/width)))
 const step={tag,view:view.view,rect,expected,error,...raw,...result}
 evidence.push(step);save('ink',evidence)
 test(tag+' ink',[result.visible,raw.all>0,raw.foreign>0,raw.miss,raw.over],[true,true,true,0,0]);test(tag+' geometry',error<=1,true)
 await shot(tag)
 }
 const target=process.env.QA_DOC
 if(target==='load'){
 await open('long-300');test('300-first',await js("$('.pr-bar').innerText.includes('/ 300')"),true)
 await goto(299);test('300-last',events.some(e=>e.op==='getPage'&&e.ok&&e.page===299&&e.scale>.15),true)
 await shot('last');await close();return
 }
 const doc=docs.find(d=>d.name===target)
 await open(doc.name)
 const expectedNotes=[]
 for(const c of doc.cases){
 const views=entries.filter(v=>v.doc===target&&v.key===c.key)
 const initial=views[0].view
 const point=(g,end)=>{
 const [l,b,r,t]=g.rect,x=end?r-1:l+1,y=(t+b)/2,[a,k,d,m,u,v]=initial.transform
 return [g.page0,a*x+d*y+u,initial.height-(k*x+m*y+v)]
 }
 const first=c.fragments[0],last=c.fragments.at(-1),a=point(first,false),b=point(last,true)
 const select=reverse=>drag(a,b,reverse,initial.width,initial.height)
 for(const reverse of [false,true]){
 const tag=c.key+(reverse?'-rev':'-fwd')
 if(target==='long-30'){await goto(first.page0);await loadedPage(last.page0);await wait(250)}
 await select(reverse)
 const raw=await preview()
 test(tag+' preview',raw,c.raw);await shot(tag)
 if(!raw)continue
 const old=copies.length
 await click("all('.pr-preview button').find(b=>b.innerText.startsWith('复制'))")
 test(tag+' copy-port',copies.slice(old),[c.raw])
 await click("$('.pr-preview .pr-primary')");await until("$('.pr-compose pre')")
 test(tag+' attachment',await js("$('.pr-compose pre').textContent"),c.raw)
 const prev=await js("all('.pr-history article').length")
 await button('发送');await until("all('.pr-history article').length>"+prev)
 const answer=events.filter(e=>e.op==='ask').at(-1)
 test(tag+' submit',[answer.submitted,answer.facts?.map(t=>t.text).join('\n')],[[c.raw],c.raw])
 if(!reverse){
 for(let i=0;i<c.fragments.length;i++){
 const label=c.key+'-ref-'+i,link="all('.pr-history article').at(-1).querySelectorAll('.pr-ref')["+i+"]"
 if(!await js('!!'+link)){test(label+' reference',false,true);continue}
 await click(link)
 try{await metrics(doc,c,i,views[i],label)}catch(e){test(label+' jump',e.message,'visible')}
 }
 if(target==='long-30'){await goto(first.page0);await loadedPage(last.page0)}
 }
 await select(reverse);if(!await preview()){test(tag+' note','no selection',c.raw);continue}
 await button('添加笔记');await type(tag);await button('保存')
 await until("all('.pr-history article p').some(e=>e.textContent==='"+tag+"')")
 const saved=await js("all('.pr-history article').find(a=>a.querySelector('p').textContent==='"+tag+"').querySelector('pre').textContent")
 test(tag+' save',saved,c.raw);expectedNotes.push([tag,c.raw]);await button('Chat')
 }
 }
 await close();await open(target);await button('笔记');await wait(350)
 test('reopen',await js("all('.pr-history article').map(a=>[a.querySelector('p').textContent,a.querySelector('pre').textContent])"),expectedNotes)
 if(target==='frame'){
 await click("$('[aria-label=顺时针旋转]')");await loadedPage(0);await wait(300)
 await click("$('.pr-history article button')")
 await metrics(doc,doc.cases[0],0,entries.find(e=>e.doc==='frame'&&e.view.extra===90&&e.view.scale===1),'frame-cumulative180')
 }
 await close()
}
module.exports.setup=setup
if(require.main===module)console.log(rows.length,load.length,load.length/1048576)