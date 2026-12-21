module.exports=async({js,events,open,close,drag,preview,click,button,loadedPage,until,shot,test,copies,wait,save})=>{
 const docs=process.env.QA_DOC?[process.env.QA_DOC]:['visibility','stress','geometry']
 for(const doc of docs){
 await open(doc)
 const rows=require('./ink4.cjs').sets[doc]
 const output=[]
 const latest=op=>events.filter(x=>x.op===op).at(-1)
 for(const [n,[key,mode]] of rows.entries()){
 await click("$('nav button[aria-label=\"第 "+(n+1)+" 页\"]')");await loadedPage(n);await wait(280)
 async function choose(y,end,s){
 const wanted=s?y===505?'Gain 777 mg':'Visible: 21 mg':null
 await drag([n,61,y],[n,end,y],n%2===1,600,800)
 const raw=await preview(),log={n,key,mode,y,wanted,raw}
 output.push(log);save(doc,output)
 test(key+'-'+y+'-drag',raw||null,wanted)
 if(!raw){
 test(key+'-'+y+'-no-actions',await js("[!!btn('复制'),!!(btn('放入 Chat')||btn('替换附件')),!!btn('添加笔记')]"),[false,false,false])
 return
 }
 await button('复制')
 await click("btn('放入 Chat')||btn('替换附件')");await button('发送')
 await until("all('.pr-history article').at(-1)?.querySelector('.pr-ref')")
 await wait(170)
 const ask=latest('ask')
 await click("all('.pr-history article').at(-1).querySelector('.pr-ref')")
 await until("$('[data-page=\""+n+"\"] .pr-flash')")
 const resolve=latest('resolve')
 Object.assign(log,{copy:copies.at(-1),submitted:ask.submitted,facts:ask.facts,jump:resolve.raw,page:n})
 test(key+'-'+y+'-chain',[log.copy,ask.submitted,ask.facts[0].text,ask.facts[0].references,resolve.raw],[wanted,[wanted],wanted,[1],wanted])
 await shot(doc+'-'+key+'-'+y)
 }
 await choose(505,139,mode==='full')
 await choose(725,147,true)
 save(doc,output)
 }
 const count=events.filter(e=>e.op==='ask').length
 await button('整篇速读')
 for(let i=0;i<80&&events.filter(e=>e.op==='ask').length===count;i++)await wait(100)
 await wait(240)
 const answer=latest('ask')
 test(doc+'-summary',[answer.source,answer.facts.some(v=>v.text==='Visible: 21 mg'),doc==='geometry'||!answer.facts.some(v=>v.text.includes('777'))],['document',true,true])
 await shot(doc+'-summary');await close()
 }
}