const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs'),{stamp}=require('./repeat4.cjs'),{q}=require('./rc.cjs')
const base=p.join(q,'run-GsqtH3'),origin=p.join(base,'notes'),raw=stamp(origin),resume=process.env.QA_RESUME,folder='private-paper-v1'
a.equal(sha(f.readFileSync(p.join(base,'seeds.json'))),'5373a87921236745dfce60bb3d5ad13d392670b521d56f85c1997213f750bbcc')
const seeds=require(p.join(base,'seeds.json'))
module.exports=async({open,close,button,click,wait,js,until,events,shot,test,user,lib,save,loadedPage,drag,type,preview})=>{
 const root=p.join(user,folder),start=stamp(root)
 for(const {name,doc,snapshot,req,page0} of seeds){
 a.equal(doc.layout,'native4');a.equal(snapshot.raw,'Gain 777 mg');a.equal(page0,1)
 a.equal(sha(f.readFileSync(p.join(lib,name+'.pdf'))),doc.sha256)
 const body='校核 '+name+' 第 2 页',i=events.length
 await open(name);await button('笔记');await wait(300)
 if(!resume){
 const before=stamp(root)
 for(const confirm of [false,true]){
 if(!await js("$('.pr-history summary').closest('details').open"))await click("$('.pr-history summary')")
 await button('核对旧笔记');await until("$('.pr-review pre')")
 test(name+'/legacy/'+confirm,await js("[...all('.pr-review pre').map(x=>x.textContent),btn('使用当前选区重绑').disabled,!!$('.pr-flash')]"),[snapshot.raw,req.body,true,false])
 await click("$('nav button[aria-label=\"第 2 页\"]')");await loadedPage(1);await wait(300)
 await drag([1,78,725],[1,78,725],false,600,800)
 test(name+'/preview/'+confirm,await preview(),'Visible: 21 mg')
 await button('使用当前选区重绑');await until("$('.pr-compose textarea')")
 test(name+'/blank/'+confirm,await js("$('.pr-compose textarea').value"),'')
 if(!confirm){await button('放弃');test(name+'/cancel',[stamp(root),events.slice(i).filter(e=>e.op==='rebind').length],[before,0])}
 else{await type(body);await button('确认重绑并保存');await until("$('.pr-history article p')")}
 }
 }
 test(name+'/once',events.slice(i).filter(e=>e.op==='rebind'&&e.ok).length,resume?0:1)
 test(name+'/current',await js("all('.pr-history article').map(a=>[a.querySelector('pre').textContent,a.querySelector('p').textContent])"),[['Visible: 21 mg',body]])
 await click("$('.pr-history article button')");await until("$('[data-page=\"1\"] .pr-flash')")
 test(name+'/target',await js("(()=>{const a=$('.pr-flash'),b=a.closest('.pr-sheet'),r=b.getBoundingClientRect(),h=a.getBoundingClientRect();return [b.dataset.page,Math.abs((h.y+h.height/2-r.y)/r.height-75/800)<.02]})()"),['1',true])
 await shot(name+'-jump');await close()
 }
 const after=stamp(root);save('stamps',{raw,start,after})
 test('original',stamp(origin),raw)
 test('preserved',Object.entries(resume?start:raw).every(([k,h])=>after[k]===h),true)
}
module.exports.setup=user=>{
 if(resume)a.match(resume,/^ui-\w+$/)
 f.cpSync(resume?p.join(q,resume,'user',folder):origin,p.join(user,folder),{recursive:true})
}
