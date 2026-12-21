module.exports=async({open,close,loadedPage,drag,button,type,click,until,test,events,shot,wait,js})=>{
 await open('next');await loadedPage(1)
 await js("$('.pr-scroll').scrollTop=500");await wait(250)
 await drag([1,37,684],[1,82,624],false,600,800)
 await button('添加笔记');await type('原文复核 · 2/2 (β)');await button('保存');await until("$('.pr-history article p')")
 await click("$('.pr-history article button')");await until("$('[data-page=\"1\"] .pr-flash')")
 test('native2',events.find(e=>e.op==='open').layout,'native2')
 test('body',await js("$('.pr-history article p').textContent"),'原文复核 · 2/2 (β)')
 test('raw',events.filter(e=>e.op==='resolve').at(-1).raw,'WEST0\nWEST1\nWEST2')
 await shot('native2');await close()
}