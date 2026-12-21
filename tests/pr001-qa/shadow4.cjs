const f=require('fs'),p=require('path'),a=require('assert/strict'),{q}=require('./rc.cjs'),{stamp}=require('./repeat4.cjs'),id=require('crypto').randomUUID
const original='ui-1uhxEt',folder='private-paper-v1',baseline=p.join(q,original,'user',folder)
const raw=stamp(baseline),file=n=>p.join(baseline,n)
const entries=f.readFileSync(file(Object.keys(raw).find(n=>n.endsWith('.jsonl'))),'utf8').trim().split('\n').map(s=>JSON.parse(s).event)
const first=entries[0],snap=JSON.parse(f.readFileSync(file(Object.keys(raw).find(n=>n.endsWith(first.snapshotKey+'.snapshot')))))
a.equal(snap.raw,'Gain 777 mg');a.equal(snap.layout,'native3')
const req={previousNoteId:first.note.noteId,previousRevision:first.revision}
module.exports=async({js,open,close,shot,click,button,until,wait,test,events,control,user,save,revoke,copies,send})=>{
 const root=p.join(user,folder)
 const blocked=()=>events.filter(e=>['copy','ask','resolve','rebind','saveNote'].includes(e.op)).length
 const view=()=>js("all('.pr-review pre').map(e=>e.textContent)")
 const row=i=>click("all('.pr-old > button')["+i+"]")
 if(process.env.QA_VERSION==='P4b'){
 await open('visibility');await button('笔记');await wait(250);await click("$('.pr-history summary')")
 const order=await js("all('.pr-old small').map(e=>e.innerText)")
 const i=order.findIndex(s=>s.includes(first.note.noteId.slice(0,10)))
 a.ok(i>=0)
 await row(i);await until("$('.pr-review pre')")
 test('old-fields',await view(),[snap.raw,first.note.body])
 test('warning',await js("['不可见的文字','不可用作引用依据','未核验','第 3 页','重新填写正文'].every(s=>$('.pr-review').innerText.includes(s))"),true)
 test('no-actions',await js("[!!btn('复制'),!!btn('放入 Chat'),!!$('.pr-flash'),btn('使用当前选区重绑').disabled]"),[false,false,false,true])
 await shot('warning')
 control.lagHistory=true;await row(i);await until("$('.pr-review')?.innerText.includes('正在')")
 test('no-stale',await view(),[])
 const start=Date.now();await row(1-i);await until("$('.pr-review pre')")
 const next=await view(),ms=Date.now()-start
 await wait(630)
 test('switch-500ms',[ms<500,next,await view(),await js("all('.pr-old')["+(1-i)+"].contains($('.pr-review'))")],[true,['Visible: 21 mg',entries[1].note.body],next,true])
 save('delay',{ms,order,first:entries[0].note,second:entries[1].note})
 await shot('second')
 for(const [reason,label] of [['CURRENT_REVISION','当前版本'],['UNVERIFIED','限制访问']]){
 control.historyReason=reason;await row(i);await wait(200)
 test('injected-'+reason,await js("[$('.pr-review').innerText.includes('"+label+"'),!!$('.pr-review pre'),!!btn('使用当前选区重绑')]"),[true,false,false])
 await shot(reason)
 }
 await row(i);await until("$('.pr-review pre')");revoke();await row(i);await wait(280)
 test('actual-expiry',[events.filter(e=>e.op==='readHistory').at(-1).status,await view(),await js("!!btn('使用当前选区重绑')")],['EXPIRED',[],false])
 await shot('expired')
 test('no-write',[blocked(),copies,stamp(root)],[0,[],raw])
 await close()
 }
 const {connect}=require('./ipc4.cjs').api(js),c=await connect('visibility')
 const current=await c('readHistory',{...req,previousRevision:c.doc.revision})
 test('actual-current',current.result,{status:'restricted',reason:'CURRENT_REVISION'})
 const read=(await c('readHistory',req)).result
 test('untrusted',[read.status,read.trusted,read.excerpt,read.body,read.pages0,read.snapshotId,read.fragments],['available',false,snap.raw,first.note.body,[2],undefined,undefined])
 const snapshotId=snap.snapshotId
 for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,x:1,y:1,button:'left',clickCount:1})
 const bind={...req,expectedNoteRev:0,noteId:id(),opId:id(),body:'新核对',confirmed:true,snapshotId}
 for(const [op,data] of [['copy',{snapshotId,opId:id(),format:'raw',userAction:true}],['resolve',{snapshotId}],['ask',{mode:'lookup',source:[snapshotId],question:''}],['rebind',bind]]){
 test('old-'+op,(await c(op,data)).error?.code,'NOT_READY')
 }
 test('old-not-saved',[(await c('listNotes',{history:true})).result.notes.length,copies,stamp(root)],[0,[],raw])
 test('baseline',stamp(baseline),raw)
 save('archive',{raw,first,snap,read})
}
module.exports.setup=user=>f.cpSync(baseline,p.join(user,folder),{recursive:true})