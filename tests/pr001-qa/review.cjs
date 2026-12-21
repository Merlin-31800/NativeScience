const f=require('fs'),p=require('path'),{sha}=require('./gold.cjs')
module.exports=async({js,open,close,button,click,drag,until,test,events,save,control,lib,user,revoke,wait,shot,type})=>{
 const root=p.join(user,'private-paper-v1'),old=require(p.join(user,'old.json'))
 const digest=()=>Object.fromEntries(f.readdirSync(root,{recursive:true}).filter(n=>/\.(snapshot|jsonl)$/.test(n)).map(n=>[p.basename(n),sha(f.readFileSync(p.join(root,n)))]))
 const rev='8324294084606878043df15cd094a279a25018ffe6e56b9984dc3676bd93343d',note='f0d38b43-c4ce-4a2b-91fd-1e42222b7167',sid='15ecd0a7-d723-4dbc-835a-3eb0c4aa412c'
 const req={previousRevision:rev,previousNoteId:note},raw='WEST0\nWEST1\nWEST2',body='原文复核 · 2/2 (β)'
 const count=op=>events.filter(e=>e.op===op).length
 const go=async()=>{await open('next');await button('笔记');await wait(260)}
 await go()
 test('layout-version',events.find(e=>e.op==='open').layout,'native4')
 if(!process.env.QA_RESUME){
 await click("$('.pr-history summary')")
 await button('核对旧笔记');await until("$('.pr-review pre')")
 const data=events.filter(e=>e.review).at(-1).review
 test('history', [data.status,data.trusted,data.revision,data.noteId,data.body,data.excerpt,data.pages0],['available',false,rev,note,body,raw,[1]])
 test('review UI',await js("all('.pr-review pre').map(e=>e.textContent)"),[raw,body])
 test('page/id/disclaimer',await js("['未核验 · 仅供对照','第 2 页','f0d38b43-c','8324294084','可能重复'].every(t=>$('.pr-history').innerText.includes(t))"),true)
 test('read-only',await js("[!!btn('复制'),!!btn('放入 Chat'),!!$('.pr-review .pr-ref'),!!$('.pr-flash'),btn('使用当前选区重绑').disabled]"),[false,false,false,false,true])
 test('no auto',[count('ask'),count('resolve'),count('copy'),count('rebind')],[0,0,0,0])
 await shot('history');await button('取消核对')
 test('cancel-review',digest(),old)
 await button('Chat');test('no-attach',await js("[!!$('.pr-compose pre'),btn('发送').disabled]"),[false,true])
 await button('笔记');await click("$('.pr-history summary')")
 for(const cancel of [true,false]){
 await button('核对旧笔记');await until("$('.pr-review pre')")
 await js("$('.pr-scroll').scrollTop=500");await wait(300)
 await drag([1,37,684],[1,82,624],false,600,800)
 await button('使用当前选区重绑')
 await until("$('.pr-compose textarea')")
 test('not-prefilled',await js("$('.pr-compose textarea').value"),'')
 if(cancel){await button('放弃');test('cancel-rebind',[count('rebind'),digest()],[0,old])}
 else{await type(body);await button('确认重绑并保存');await until("$('.pr-history article')");test('rebind',count('rebind'),1)}
 }
 }
 test('one',await js("all('aside article').map(a=>[a.querySelector('pre').textContent,a.querySelector('p').textContent])"),[[raw,body]])
 control.ambiguous=true;await click("$('.pr-history article button')");await wait(240)
 test('injected-ambiguous',await js("[!!$('.pr-flash'),$('.pr-toast')?.innerText]"),[false,'QA-AMBIGUOUS'])
 await click("$('.pr-history article button')");await until("$('[data-page=\"1\"] .pr-flash')")
 test('repeat-sentence-location',await js("all('.pr-flash').map(e=>e.closest('.pr-sheet').dataset.page)"),['1','1','1'])
 await shot('jump');await close()
 const direct=async(name,fn)=>{
 const call=(op,params={},scope={generation:0,revision:''})=>js('window.electronAPI.paperReader.invoke('+JSON.stringify({version:1,requestId:require('crypto').randomUUID(),op,...params,...scope})+')')
 const granted=await call('authorize',{entry:name+'.pdf'})
 const opened=await call('open',{grant:granted.result.grant,...(name==='denied'?{password:'qa-reader'}:{})})
 const {handle,revision,generation}=opened.result
 const run=(op='readHistory',args=req)=>call(op,args,{handle,revision,generation})
 await fn(run)
 await run('close',{})
 }
 const checkDenied=(name,r)=>test(name,[r.result?.status==='available',!!r.result?.body,!!r.result?.excerpt],[false,false,false])
 await direct('next',async run=>{
 for(const [op,args] of [['resolve',{snapshotId:sid}],['ask',{source:[sid],question:'',mode:'lookup'}],['copy',{snapshotId:sid,opId:'copy-old',userAction:true,format:'raw'}]])test('old-'+op,(await run(op,args)).ok,false)
 const wrong=await run('readHistory',{...req,previousRevision:'bad'});test('malformed',wrong.error?.code,'INVALID')
 test('available-before-revoke',(await run()).result?.status,'available')
 control.workspace='other';test('other-workspace-handle',(await run()).error?.code,'DENIED')
 control.workspace='qa-shell';revoke();test('revoked',(await run()).error?.code,'EXPIRED')
 })
 control.workspace='other';await direct('next',async run=>checkDenied('workspace',await run()));control.workspace='qa-shell'
 await direct('same',async run=>checkDenied('same-bytes-other-entry',await run()))
 await direct('denied',async run=>test('restricted',(await run()).error?.code,'DENIED'))
 f.copyFileSync(p.join(lib,'blind.pdf'),p.join(lib,'next.pdf'))
 await direct('next',async run=>{const r=await run();checkDenied('changed',r);test('changed-reason',r.result?.reason,'DOCUMENT_CHANGED')})
 f.copyFileSync(p.join(lib,'same.pdf'),p.join(lib,'next.pdf'))
 const after=digest();test('immutable',Object.entries(old).every(([k,h])=>after[k]===h),true);test('no-dupes',Object.keys(after).length,4)
 save('after',after)
}