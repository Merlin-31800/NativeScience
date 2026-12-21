const f=require('fs'),p=require('path'),id=require('crypto').randomUUID,a=require('assert/strict'),{sha}=require('./gold.cjs'),{stamp}=require('./repeat4.cjs')
const base=p.resolve('.tmp/pr001-qa/run-GsqtH3'),origin=p.join(base,'notes'),raw=stamp(origin)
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
 await open(name);await button('笔记');await wait(250);await click("$('.pr-history summary')");await button('核对旧笔记')
 await until("$('.pr-review pre')")
 test(name+'/old',await js("[...all('.pr-review pre').map(x=>x.textContent),$('.pr-review').innerText.includes('不可见的文字'),btn('使用当前选区重绑').disabled,!!$('.pr-flash'),!!btn('复制'),!!btn('放入 Chat')]"),[snapshot.raw,req.body,true,true,false,false,false])
 await shot(name+'-old');await button('取消核对')
 test(name+'/auto',events.slice(start).filter(x=>['resolve','copy','ask','saveNote','rebind'].includes(x.op)).length,0)
 await close()
 const c=await connect(name),hist=(await c('readHistory',request)).result
 test(name+'/archive',[hist.layout,hist.trusted,hist.excerpt,hist.body,hist.pages0,hist.snapshotId],['native4',false,snapshot.raw,req.body,[page0],undefined])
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