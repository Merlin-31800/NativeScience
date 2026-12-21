const {expected}=require('./mask.cjs')
module.exports=async({js,open,close,shot,click,button,drag,until,loadedPage,preview,test,save,events,wait,gold,copies})=>{
 const calls=events.filter(e=>e.op==='getPage'&&e.gen===2)
 for(const r of calls){
 const valid=expected.lines.filter(l=>l.page0===r.page).every(l=>r.blocks.some(([s,q])=>l.text===s&&q.flat().every((x,j)=>Number.isFinite(x)&&x>=0&&x<=1&&Math.abs(x-(l.cell?.quad||l.quad).flat()[j])<=1e-7)&&q[2][0]>q[0][0]&&q[2][1]>q[0][1]))
 test('ipc-ink-'+r.page+'-'+r.scale,[valid,r.ink>0],[true,true])
 }
 await shot('pages')
 for(const [a,b,t] of [[[0,42,157],[0,42,157],'A11'],[[0,231,157],[0,231,157],'B12'],[[0,42,157],[0,44,127],'A11\nC21'],[[0,44,127],[0,42,157],'A11\nC21'],[[0,31,29],[1,106,315],'ENDONE\nSTARTTWO']]){
 await drag(a,b);test('table-and-cross',await preview(),t)
 }
 await button('放入 Chat');await button('发送');await until("all('.pr-ref').length===2")
 for(const i of [0,1]){
 await click("all('.pr-ref')["+i+"]")
 await until("$('[data-page=\""+i+"\"] .pr-flash')")
 test('jump-'+i,events.filter(e=>e.op==='resolve').at(-1).raw,['ENDONE','STARTTWO'][i])
 await shot('ref'+i)
 }
 await close();await open('blind')
 for(const n of [0,1]){
 if(n){await js("$('.pr-scroll').scrollTop=500");await loadedPage(1);await wait(200)}
 for(const rev of [false,true]){
 await drag([n,37,684],[n,82,624],rev,600,800)
 test('WEST-'+n+'-'+rev,[await preview(),events.filter(e=>e.op==='freeze').at(-1).raw],[gold.left,gold.left])
 await shot('west'+n+rev)
 }}
 await click("$('nav button[aria-label=\"第 7 页\"]')");await loadedPage(6);await wait(400)
 const b=events.filter(e=>e.op==='getPage'&&e.page===6&&e.ok).at(-1)
 test('blocks',b.blocks.map(t=>t[0]),['Result: loss 8 mg'])
 await drag([6,70,503],[6,70,503],false,600,800)
 test('hidden-selection',!!await preview(),false)
 await drag([6,70,723],[6,70,723],false,600,800)
 test('visible',await preview(),'Result: loss 8 mg')
 await button('复制');test('copy-port',copies,['Result: loss 8 mg'])
 await button('放入 Chat');await button('发送');await until("$('.pr-ref')")
 await button('整篇速读');await until("all('.pr-history article').length===2")
 test('hidden',await js("$('.pr-root').outerHTML.includes('gain 91 mg')"),false)
 test('visible-reference',await js("$('.pr-history article').innerText.includes('loss 8 mg')"),true)
 await click("$('.pr-ref')");await until("$('[data-page=\"6\"] .pr-flash')")
 test('visible-jump',events.filter(e=>e.op==='resolve').at(-1).raw,'Result: loss 8 mg')
 await shot('visible');await close()
}