const f=require('fs'),p=require('path'),id=require('crypto').randomUUID,a=require('assert/strict'),{sha}=require('./gold.cjs'),{stamp}=require('./repeat4.cjs')
const base=p.resolve('.tmp/pr001-qa/run-GsqtH3'),origin=p.resolve('.tmp/pr001-qa/ui-TkAuJp/user/private-paper-v1'),raw=stamp(origin)
a.equal(sha(f.readFileSync(p.join(base,'seeds.json'))),'5373a87921236745dfce60bb3d5ad13d392670b521d56f85c1997213f750bbcc')
const seeds=require(p.join(base,'seeds.json'))
module.exports=async({open,close,button,click,wait,js,send,until,events,shot,test,user,lib,copies,control,revoke,save})=>{
 const root=p.join(user,'private-paper-v1')
 const {connect}=require('./ipc4.cjs').api(js)
 for(const {name,doc,snapshot,req,page0} of seeds){
 a.equal(doc.layout,'native4');a.equal(snapshot.raw,'Gain 777 mg')
 a.equal(sha(f.readFileSync(p.join(lib,name+'.pdf'))),doc.sha256)
 const request={previousRevision:doc.revision,previousNoteId:req.noteId}
 const start=events.length
 await open(name);await button('笔记');await wait(250);await click("$('.pr-history summary')");const selector="all('.pr-old').find(v=>v.innerText.includes('"+req.noteId.slice(0,10)+"')).querySelector('button')"
 const other="all('.pr-old').find(v=>!v.innerText.includes('"+req.noteId.slice(0,10)+"')).querySelector('button')"
 const read=async()=>js("[...all('.pr-review pre').map(e=>e.textContent),!!btn('使用当前选区重绑'),!!$('.pr-flash'),!!btn('复制'),!!btn('放入 Chat')]")
 await click(other);await until("$('.pr-review pre')")
 test(name+'/verified',await read(),['Visible: 21 mg','校核 '+name+' 第 2 页',true,false,false,false])
 for(const lag of [false,true]){
 if(lag){control.lagHistory=true;await click(other);await until("$('.pr-review')?.innerText.includes('正在本机核对')")}
 await click(selector);await until("$('.pr-review')?.innerText.includes('已限制访问')")
 const prompt=await js("$('.pr-review').innerText")
 if(lag)await wait(770)
 test(name+'/old/'+lag,await read(),[false,false,false,false])
 const state=await js("$('.pr-history').textContent")
 test(name+'/clean/'+lag,[state.includes(snapshot.raw),state.includes(req.body),state.includes('校核 '+name),state.includes('Visible: 21 mg'),await js("$('.pr-review').innerText")],[false,false,false,false,prompt])
 await shot(name+'-blocked-'+lag)
 }
 test(name+'/delay',events.slice(start).filter(e=>e.injected==='history wait 500').length,1)
 await button('取消核对')
 test(name+'/auto',events.slice(start).filter(x=>['resolve','copy','ask','saveNote','rebind'].includes(x.op)).length,0)
 await close()
 const c=await connect(name),hist=(await c('readHistory',request)).result
 test(name+'/archive',hist,{status:'restricted',reason:'UNVERIFIED'})
 const snapshotId=snapshot.snapshotId
 for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,x:1,y:1,button:'left',clickCount:1})
 for(const [op,data] of [['copy',{snapshotId,userAction:true,format:'raw',opId:id()}],['resolve',{snapshotId}],['ask',{source:[snapshotId],mode:'lookup',question:'777'}],['rebind',{...request,snapshotId,expectedNoteRev:0,noteId:id(),opId:id(),body:'current',confirmed:true}]]){
 test(name+'/'+op,(await c(op,data)).error?.code,'NOT_READY')
 }
 test(name+'/notes',(await c('listNotes',{history:true})).result.notes.length,0)
 control.workspace='foreign';test(name+'/workspace',(await c('readHistory',request)).error?.code,'DENIED')
 control.workspace='qa-shell';revoke();test(name+'/revoked',(await c('readHistory',request)).error?.code,'EXPIRED')
 const denied=await connect('denied','qa-reader')
 test(name+'/denied',(await denied('readHistory',request)).error?.code,'DENIED');await denied('close',{})
 test(name+'/sink',copies,[])
 }
 save('stamps',{raw,after:stamp(root)});test('preserved',[stamp(origin),stamp(root)],[raw,raw])
}
module.exports.setup=user=>f.cpSync(origin,p.join(user,'private-paper-v1'),{recursive:true})