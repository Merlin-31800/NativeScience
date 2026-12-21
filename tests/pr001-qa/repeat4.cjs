const f=require('fs'),p=require('path'),{sha}=require('./gold.cjs'),a=require('assert/strict'),{q,seeds}=require('./rc.cjs')
const folder='private-paper-v1',seed=process.env.QA_DOC||'test26',resume=process.env.QA_RESUME
const stamp=root=>Object.fromEntries(f.readdirSync(root,{recursive:true}).filter(x=>/\.(snapshot|jsonl)$/.test(x)).map(x=>[x,sha(f.readFileSync(p.join(root,x)))]))
const read=(root,n)=>JSON.parse(f.readFileSync(p.join(root,n),'utf8'))
const openSeed=()=>{
 a.ok(['test26','test28'].includes(seed))
 return p.resolve('.tmp/pr001-front-9db7d541',seed)
}
const setup=(user,lib)=>{
 const before=seeds(),from=openSeed()
 if(resume)a.match(resume,/^ui-\w+$/)
 const old=p.join(from,folder),raw=stamp(old),base=resume?p.join(q,resume,'user',folder):old
 const snap=read(old,Object.keys(raw).find(x=>x.endsWith('.snapshot')))
 const event=read(old,Object.keys(raw).find(x=>x.endsWith('.jsonl'))).event
 a.equal(snap.raw,'A11');a.equal(snap.layout,seed==='test26'?'native2':'native3');a.equal(snap.fragments[0].frame.page0,0)
 for(const n of ['sample','other'])f.copyFileSync(p.join(from,'library/sample.pdf'),p.join(lib,n+'.pdf'))
 f.cpSync(base,p.join(user,folder),{recursive:true})
 f.writeFileSync(p.join(user,'original.json'),JSON.stringify({raw,snap,event,before},null,2))
}
module.exports=async({js,open,close,shot,click,button,loadedPage,until,drag,test,events,type,control,revoke,user,lib,wait,save})=>{
 const root=p.join(user,folder),{raw,snap,event,before}=read(user,'original.json')
 const request={previousRevision:snap.revision,previousNoteId:event.note.noteId}
 const head=()=>events.filter(x=>['resolve','ask','copy','saveNote','rebind'].includes(x.op)).map(x=>x.op)
 const {connect}=require('./ipc4.cjs').api(js)
 const name='确认页二 · '+snap.layout
 if(process.env.QA_VERSION!=='H'){
 await open('sample');await button('笔记');await wait(300)
 test('layout',events.find(e=>e.op==='open').layout,process.env.QA_VERSION==='F7'?'native7':process.env.QA_VERSION==='V6'?'native6':['V5','F5'].includes(process.env.QA_VERSION)?'native5':'native4')
 if(!resume){
 await click("$('.pr-history summary')")
 await button('核对旧笔记');await until("$('.pr-review pre')")
 test('fields',await js("[...all('.pr-review pre').map(e=>e.textContent),$('.pr-review').innerText.includes('第 1 页'),$('.pr-history').innerText.includes('原句可能重复'),!!$('.pr-flash'),btn('使用当前选区重绑').disabled]"),['A11','fixture',true,true,false,true])
 test('no-auto',head(),[]);await shot('old')
 await button('取消核对');test('cancel-view',stamp(root),raw)
 for(const confirm of [false,true]){
 await button('核对旧笔记');await until("$('.pr-review pre')")
 await click("$('nav button[aria-label=\"第 2 页\"]')");await loadedPage(1);await wait(300)
 await drag([1,110,695],[1,110,695],false,600,800)
 test('manual-'+confirm,await js("$('.pr-preview pre')?.textContent"),'A11')
 await button('使用当前选区重绑');await until("$('.pr-compose textarea')")
 test('new-'+confirm,await js("$('.pr-compose textarea').value"),'')
 await shot('confirm'+confirm)
 if(!confirm){await button('放弃');test('cancel-write',[head(),stamp(root)],[[],raw])}
 else{await type(name);await button('确认重绑并保存');await until("$('.pr-history article p')");test('once',head(),['rebind'])}
 }
 }
 test('current',await js("all('.pr-history article').map(a=>[a.querySelector('pre').textContent,a.querySelector('p').textContent])"),[['A11',name]])
 await click("$('.pr-history article button')");await until("$('[data-page=\"1\"] .pr-flash')")
 test('page2',await js("all('.pr-flash').map(e=>e.closest('.pr-sheet').dataset.page)"),['1'])
 await shot('jump');await close()
 await open('other');await button('笔记');await wait(230)
 test('other UI',await js("!!$('.pr-history article, .pr-history details')"),false);await close()
 }
 const r=await connect('sample'),readOld=c=>c('readHistory',request)
 const history=(await readOld(r)).result
 test('api-fields',[history.status,history.trusted,history.excerpt,history.body,history.noteId,history.pages0,history.layout],['available',false,'A11','fixture',request.previousNoteId,[0],snap.layout])
 const auth=await r('listNotes',{history:true})
 if(process.env.QA_VERSION!=='H')test('binding',auth.result.notes.map(n=>[n.previous,n.snapshot.fragments[0].frame.page0,n.snapshot.raw]),[[{revision:snap.revision,noteId:request.previousNoteId},1,'A11']])
 const pages=await Promise.all([0,1].map(page0=>r('getPage',{page0,scale:1,rotation:0})))
 test('duplicate',pages.map(x=>x.result.blocks.filter(b=>b.text==='A11').length),[1,1])
 const cell=pages[0].result.blocks.find(b=>b.text==='A11')
 test('real-rule-ambiguous',(await r('hit',{page0:0,u:cell.quad[1][0],v:(cell.quad[1][1]+cell.quad[2][1])/2})).error?.code,'AMBIGUOUS')
 test('no-old-resolve',(await r('resolve',{snapshotId:snap.snapshotId})).error?.code,'NOT_READY')
 control.workspace='foreign';test('foreign-owner',(await readOld(r)).error?.code,'DENIED')
 const foreign=await connect('sample')
 test('foreign-storage',(await readOld(foreign)).result?.status,'missing')
 control.workspace='fixture';revoke();test('revoke',(await readOld(r)).error?.code,'EXPIRED')
 const same=await connect('other')
 test('other',(await readOld(same)).result?.status,'missing')
 const denied=await connect('denied','qa-reader');test('deny',(await readOld(denied)).error?.code,'DENIED')
 await same('close',{});await denied('close',{})
 const active=await connect('sample')
 f.copyFileSync(p.join(lib,'blind.pdf'),p.join(lib,'sample.pdf'))
 test('swap-live',(await readOld(active)).error?.code,'CHANGED')
 await active('close',{})
 const replaced=await connect('sample')
 test('swap-reopen',(await readOld(replaced)).result,{status:'restricted',reason:'DOCUMENT_CHANGED'})
 f.copyFileSync(p.join(lib,'other.pdf'),p.join(lib,'sample.pdf'))
 const after=stamp(root);save('after',after)
 test('old-hashes',Object.entries(raw).every(([k,h])=>h===after[k]),true)
 test('source-safe',seeds(),before)
}
module.exports.setup=setup
module.exports.stamp=stamp