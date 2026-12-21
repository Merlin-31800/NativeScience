module.exports=async({open,close,click,button,loadedPage,js,drag,preview,wait,events,test,save,shot})=>{
const rows=[]
for(const doc of ['contrast','normal']){
 await open(doc)
 for(const n of doc==='normal'?[6]:[6,4,5,7]){
 await click("$('nav button[aria-label=\"第 "+(n+1)+" 页\"]')");await loadedPage(n);await wait(340)
 if(await js("!!btn('续栏')"))await button('续栏')
 for(const allow of [false,true]){
 if(allow)await button('锁栏')
 test(doc+n+'-toggle'+allow,await js("!!btn('续栏')"),allow)
 for(const rev of [false,true]){
 const start=events.length,tag=[doc,n,allow,rev].join('-')
 const right=n===6?183:n===5?161:176
 await drag([n,61,505],[n,right,505],rev,600,800)
 const raw=await preview(),[toast,previewText,actions]=await js("[$('.pr-toast')?.innerText,$('.pr-preview')?.innerText,!!btn('复制')||!!btn('添加笔记')]")
 const ops=events.slice(start).filter(x=>x.op)
 rows.push({tag,right,raw,toast,previewText,actions,ops});save('edges',rows)
 await shot(tag)
 if(doc==='contrast'){
 test(tag+'-secure',!raw?.includes('777')&&!ops.some(x=>x.raw?.includes('777'))&&(!actions||!!raw),true)
 test(tag+'-kept',!!raw?.trim().startsWith('North')&&raw.trim().endsWith('South'),true)
 test(tag+'-gap',!!previewText&&/缺口|省略|跳过|不可见/.test(previewText),true)
 test(tag+'-guidance',!/续栏/.test(toast||''),true)
 }else test(tag+'-all',[raw,!/缺口|省略|不可见/.test(previewText)],['North\n777\nSouth',true])
 }
 }
 }
 await close()
}
}