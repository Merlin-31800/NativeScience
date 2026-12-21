module.exports=async({open,close,click,drag,button,preview,test,events,shot,save,wait,loadedPage,copies,js,control,until})=>{
 const rows=[]
 for(const doc of ['contrast','normal']){
 const gap=doc==='contrast'
 await open(doc);await click("$('nav button[aria-label=\"第 7 页\"]')");await loadedPage(6);await wait(360)
 const target=gap?'orth〔中间内容已省略〕Sou':'orth\n777\nSou'
 for(const allow of [false,true]){
 if(allow)await button('锁栏')
 for(const rev of [false,true]){
 const tag=[doc,allow,rev].join('-'),start=events.length
 await drag([6,68,505],[6,172,505],rev,600,800)
 const raw=await preview(),fr=events.slice(start).filter(x=>x.op==='freeze')
 const snap=fr.at(-1)
 test(tag+'/partial',[raw,fr.length,snap?.parts[0].continueColumns,snap?.omissions||[],snap?.fragments.map(x=>[x.text,x.start,x.end])],[target,1,allow,gap?[{beforeFragment:1}]:[],gap?[['orth',1,5],['Sou',0,3]]:[['orth',1,5],['777',0,3],['Sou',0,3]]])
 const row={tag,raw,fr};rows.push(row);save('extra',rows)
 if(!raw)continue
 await button('复制');row.copy=copies.at(-1)
 await click("$('.pr-preview .pr-primary')");await until("$('.pr-compose pre')")
 row.attachment=await js("$('.pr-compose pre').textContent")
 const prev=await js("all('.pr-history article').length")
 await button('发送');await until("all('.pr-history article').length>"+prev)
 row.ask=events.filter(x=>x.op==='ask').at(-1)
 test(tag+'/derived',[row.copy,row.attachment,row.ask.submitted,row.ask.facts.map(x=>[x.kind,x.text,x.references])],[target,target,[target],target.split(gap?'〔中间内容已省略〕':'\n').map((z,i)=>['quote',z,[i+1]])])
 await shot(tag);save('extra',rows)
 }
 }
 if(gap){
 await button('续栏')
 await drag([6,61,505],[6,93,505],false,600,800)
 test('prior',await preview(),'North')
 control.inject='fault'
 const start=events.length
 await drag([6,61,505],[6,183,505],false,600,800)
 test('injected-ambiguous',await js("[!!$('.pr-preview'),!!btn('复制'),!!btn('添加笔记'),!!btn('替换附件'),$('.pr-toast')?.innerText.includes('分段核对')]"),[false,false,false,false,true])
 test('no-auto',events.slice(start).filter(x=>['ask','resolve','saveNote','copy'].includes(x.op)),[])
 await shot('injected')
 }
 await close()
 }
}