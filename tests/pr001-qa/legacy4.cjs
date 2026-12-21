module.exports=async({open,close,drag,button,click,type,until,wait,shot,loadedPage,events,test,preview})=>{
 await open('visibility')
 test('old-version',events.find(e=>e.op==='open').layout,'native3')
 for(const [i,y,body] of [[2,505,'旧结论 · 未核验'],[1,725,'公开对照 · 21']]){
 await click("$('nav button[aria-label=\"第 "+(i+1)+" 页\"]')");await loadedPage(i);await wait(350)
 await drag([i,61,y],[i,y===505?139:147,y],false,600,800)
 test('legacy-'+i,await preview(),i===2?'Gain 777 mg':'Visible: 21 mg')
 await button('添加笔记');await type(body);await button('保存');await until("all('.pr-history article p').some(e=>e.textContent==="+JSON.stringify(body)+")")
 await shot('saved'+i)
 }
 await close()
}
module.exports.setup=(_,lib)=>require('./ink4.cjs').setup(lib)