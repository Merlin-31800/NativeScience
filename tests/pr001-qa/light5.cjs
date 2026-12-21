module.exports=async({open,close,js,button,click,drag,preview,test,events,shot,wait,loadedPage,until,copies,save})=>{
 await open('contrast')
 const output=[]
 for(let n=0;n<8;n++){
 await click("$('nav button[aria-label=\"第 "+(n+1)+" 页\"]')");await loadedPage(n);await wait(295)
 const select=async x=>{await drag([n,x,505],[n,x,505],false,600,800);return (await preview())?.trim()||null}
 if(n<4){
 const raw=await select(78)
 test('light-'+n,raw,n<3?'Trial 83 mg':null)
 if(raw){
 await button('复制');await click("btn('放入 Chat')||btn('替换附件')");await button('发送');await wait(260)
 await click("all('.pr-history article').at(-1).querySelector('.pr-ref')")
 await until("$('[data-page=\""+n+"\"] .pr-flash')")
 const ask=events.filter(x=>x.op==='ask').at(-1)
 test('chain-'+n,[copies.at(-1),ask.submitted,ask.facts[0].references,events.filter(x=>x.op==='resolve').at(-1).raw],['Trial 83 mg',['Trial 83 mg'],[1],'Trial 83 mg'])
 }
 }else{
 const left=await select(68),middle=await select(117),right=await select(151)
 output.push({n,left,middle,right})
 test('absent-'+n,middle,null)
 test('sides-'+n,[left,right],['North','South'])
 }
 await shot('contrast-'+n);save('sides',output)
 }
 await button('整篇速读');await wait(600)
 test('no hidden summary',events.filter(x=>x.op==='ask').at(-1).facts.some(x=>x.text.includes('777')),false)
 await close()
}