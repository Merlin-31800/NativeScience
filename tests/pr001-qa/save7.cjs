const f=require('fs'),p=require('path'),a=require('assert/strict'),{q}=require('./seal7b.cjs'),{stamp}=require('./repeat4.cjs')
const resume=process.env.QA_RESUME,folder='private-paper-v1',excerpt='North〔中间内容已省略〕South'
const trace=[],trials=['mouse','keys','mixed','inflight','list-fail','busy','timeout','lost-ack','slow-write']
const delay=ms=>new Promise(res=>setTimeout(res,ms))
const src=()=>p.join(q,resume,'user',folder)
function disk(user){
 const root=p.join(user,folder)
 if(!f.existsSync(root))return []
 const rows=[]
 for(const name of f.readdirSync(root,{recursive:true}).filter(n=>n.endsWith('.jsonl'))){
 const dir=p.dirname(p.join(root,name))
 for(const line of f.readFileSync(p.join(root,name),'utf8').split('\n').filter(Boolean)){
 const e=JSON.parse(line).event,s=JSON.parse(f.readFileSync(p.join(dir,e.snapshotKey+'.snapshot'),'utf8'))
 rows.push({body:e.note.body,id:e.note.noteId,rev:e.note.noteRev,op:e.opId,raw:s.raw,parts:s.fragments.map(x=>x.text),layout:s.layout})
 }}
 return rows
}
module.exports=async({open,close,js,button,click,send,wait,until,events,save,shot,drag,test,preview,control,loadedPage,user})=>{
 const rows=[],expect=trials.map(tag=>['QA '+tag,excerpt])
 const notes=()=>js("all('.pr-history article').map(a=>[a.querySelector('p').textContent,a.querySelector('pre').textContent])")
 if(resume){
 await open('contrast');await button('笔记');await wait(680)
 test('restart',await notes(),expect);await shot('restart');await close()
 await open('normal');await button('笔记');await wait(460);test('other',await notes(),[]);await close()
 test('unchanged',stamp(p.join(user,folder)),stamp(src()))
 save('disk',disk(user));return
 }
 const key=async key=>{for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{key,code:key,type,windowsVirtualKeyCode:key==='Tab'?9:13,text:key==='Enter'&&type==='keyDown'?'\r':''})}
 const point=async s=>js("(()=>{const b="+s+";b.scrollIntoView({block:'nearest'});const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(!b.contains(document.elementFromPoint(x,y)))throw Error('covered');return {x,y}})()")
 const fire=async (pt,count=1)=>{for(let i=1;i<=count;i++)for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,...pt,button:'left',buttons:type==='mousePressed'?1:0,clickCount:i})}
 const state=()=>js("({draft:$('.pr-compose textarea')?.value,err:$('.pr-compose [role=alert]')?.innerText,notice:$('.pr-toast')?.innerText,saving:!!btn('保存中…'),disabled:$('.pr-compose textarea')?.disabled})")
 for(const [index,tag] of trials.entries()){
 await open('contrast');await click("$('nav button[aria-label=\"第 7 页\"]')");await loadedPage(6);await wait(310)
 await drag([6,61,505],[6,183,505],false,600,800);test(tag+'/quote',await preview(),excerpt)
 const body='QA '+tag
 control.scenario=tag;control.list=0;control.write=0
 const item={tag};rows.push(item);save('quick',rows)
 await fire(await point("btn('添加笔记')"));await until("$('.pr-compose textarea')")
 await send('Input.insertText',{text:body})
 await until("btn('保存')&&!btn('保存').disabled")
 const pt=await point("btn('保存')")
 if(['keys','mixed','inflight'].includes(tag)){
 await key('Tab');await key('Tab')
 item.focus=await js("document.activeElement.innerText?.trim()");test(tag+'/focus',item.focus,'保存')
 }
 item.fire=performance.now()
 if(tag==='keys'){await key('Enter');await key('Enter')}
 else if(['mixed','inflight'].includes(tag)){await key('Enter');await fire(pt,2)}
 else await fire(pt,tag==='mouse'||tag==='slow-write'?3:1)
 await wait(80);item.early=await state();save('quick',rows)
 if(['inflight','slow-write'].includes(tag)){
 test(tag+'/disabled',[item.early.saving,item.early.disabled,item.early.draft,item.early.notice==='已保存到本机'],[true,true,body,false])
 await send('Input.insertText',{text:'禁止污染'})
 }
 if(['busy','timeout','lost-ack'].includes(tag)){
 await until("btn('重试')");item.failure=await state();item.beforeRetry=disk(user).filter(x=>x.body===body)
 test(tag+'/retry',[item.failure.draft,item.failure.disabled,!!item.failure.err,item.failure.notice==='已保存到本机',item.beforeRetry.length],[body,false,true,false,tag==='lost-ack'?1:0])
 await shot(tag+'-error');await button('重试')
 }
 await until("all('.pr-history article p').some(x=>x.textContent==='"+body+"')")
 await wait(180);item.final=await state();item.disk=disk(user);item.trace=trace.filter(x=>x.tag===tag)
 const reads=item.trace.filter(x=>x.op==='listNotes'),writes=item.trace.filter(x=>x.op==='saveNote'),retry=['busy','timeout','lost-ack'].includes(tag)
 test(tag+'/order',[reads.length,writes.length,writes[0]?.begin>=reads[0]?.end,writes.at(-1)?.end<=reads.at(-1)?.begin,new Set(writes.map(w=>w.opId)).size,new Set(writes.map(w=>w.noteId)).size],[2,retry?2:1,true,true,1,1])
 test(tag+'/commit',[item.final.draft??null,item.final.notice,item.disk.filter(x=>x.body===body).map(x=>[x.raw,x.parts,x.rev,x.op,x.id])],[null,'已保存到本机',[[excerpt,['North','South'],1,writes.at(-1).opId,writes.at(-1).noteId]]])
 test(tag+'/list',await notes(),expect.slice(0,index+1))
 save('quick',rows);await close()
 }
 await open('contrast');control.scenario='late';control.list=0
 await button('笔记');await wait(80);await close()
 await open('normal');control.scenario='other';await button('笔记');await wait(2200)
 const first=trace.find(x=>x.tag==='late'),next=trace.find(x=>x.tag==='other')
 test('late-switch',[first?.ok,first?.end>next?.end,first?.count,await notes(),await js("$('.pr-history').innerText.includes('QA ')")],[true,true,trials.length,[],false])
 await shot('late');await close();save('disk',disk(user))
}
module.exports.setup=user=>{if(resume){a.match(resume,/^ui-\w+$/);f.cpSync(src(),p.join(user,folder),{recursive:true})}}
module.exports.through=async(control,r,real,save)=>{
 const op=r?.op
 if(!['listNotes','saveNote'].includes(op))return real()
 const tag=control.scenario||'restart',list=op==='listNotes',i=list?++control.list:++control.write
 const row={op,tag,i,begin:performance.now(),id:r.requestId,opId:r.opId,noteId:r.noteId,body:r.body}
 trace.push(row)
 const error=code=>({version:1,generation:r.generation,revision:r.revision,requestId:r.requestId,ok:false,error:{code,message:'QA '+code}})
 let ans
 if(i===1&&list&&tag==='list-fail')ans=error('IO')
 else if(i===1&&!list&&['busy','timeout'].includes(tag))ans=error(tag==='busy'?'BUSY':'TIMEOUT')
 else{
 ans=await real();row.real=ans.ok;row.received=performance.now();row.count=ans.result?.notes?.length
 if(i===1&&list&&['inflight','late'].includes(tag))await delay(tag==='late'?2200:1050)
 if(i===1&&!list&&tag==='slow-write')await delay(800)
 if(i===1&&!list&&tag==='lost-ack'&&ans.ok)ans=error('TIMEOUT')
 }
 Object.assign(row,{ok:ans.ok,code:ans.error?.code,end:performance.now()})
 save('order',trace);return ans
}