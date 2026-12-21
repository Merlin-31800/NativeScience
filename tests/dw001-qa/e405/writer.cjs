'use strict'
const {log,root}=require('./guard.cjs')
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict'),url=require('node:url')
const {app,session,BrowserWindow,nativeTheme,net,shell,dialog,clipboard,utilityProcess}=require('electron')
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex')
const sleep=n=>new Promise(r=>setTimeout(r,n))
const width=Number(process.env.QA_WIDTH),height=width===1440?900:width===390?780:850
const ui=p.join(__dirname,'ui')
const report={width,height,versions:process.versions,assets:{},loads:[],shots:{},errors:[],timeline:[]}
const save=(name,x)=>fs.writeFileSync(p.join(root,name+'.json'),JSON.stringify(x,null,2))
let failed=false
function fail(err){if(failed)return;failed=true;report.errors.push(String(err.stack||err));log('fail',{msg:String(err)});save('failure',report);app.exit(1)}
process.on('uncaughtException',fail);process.on('unhandledRejection',fail)
function deny(what){return ()=>{log('blocked',{what});throw Error('blocked '+what)}}
for(const [obj,keys] of [[net,['fetch','request']],[utilityProcess,['fork']],[shell,Object.keys(shell)],[clipboard,Object.keys(clipboard)],[dialog,Object.keys(dialog)]]){
 for(const k of keys)if(typeof obj[k]==='function')obj[k]=deny(k)
}
for(const [k,d] of Object.entries({appData:'roaming',userData:'data',sessionData:'session',logs:'logs',temp:'tmp',crashDumps:'dumps'}))app.setPath(k,p.join(root,d))
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-sync')
nativeTheme.themeSource='light'
let count=0
app.on('browser-window-created',(_,w)=>{assert(++count===1);w.on('show',()=>fail('show'));w.on('focus',()=>fail('focus'))})
app.on('session-created',s=>{
 s.setPermissionRequestHandler((wc,perm,cb)=>cb(false));s.setPermissionCheckHandler(()=>false)
 s.on('will-download',e=>{e.preventDefault();fail('download')})
 s.webRequest.onBeforeRequest((req,cb)=>{
  let allow=/^(data|blob):/.test(req.url)
  if(req.url.startsWith('file:')){
   const f=url.fileURLToPath(req.url)
   allow=p.dirname(f)===ui&&fs.existsSync(f)
   if(allow)report.assets[p.basename(f)]=sha(fs.readFileSync(f))
  }
  cb({cancel:!allow});if(!allow)fail('network')
 })
})
const timer=setTimeout(()=>fail('deadline'),44000)
app.whenReady().then(async()=>{
 const win=new BrowserWindow({width,height,frame:false,show:false,useContentSize:true,focusable:false,skipTaskbar:true,webPreferences:{offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,spellcheck:false,disableDialogs:true,backgroundThrottling:false}})
 const wc=win.webContents,js=x=>wc.executeJavaScript(x)
 const hidden=()=>assert(!win.isVisible()&&!win.isFocused()&&!win.isFocusable()&&!BrowserWindow.getFocusedWindow()&&wc.isOffscreen())
 wc.setWindowOpenHandler(()=>({action:'deny'}));wc.on('will-navigate',e=>e.preventDefault())
 wc.on('console-message',(_,level,msg)=>{if(level>=3)report.errors.push(msg.slice(0,300))})
 hidden()
 await win.loadFile(p.join(ui,'index.html'),{query:{mode:'tab'}})
 for(const k of ['index.html','entry.js','entry.css'])assert(report.assets[k])
 wc.debugger.attach('1.3')
 await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})

 const kind=process.env.QA_KIND
 report.kind=kind
 const pic=async name=>{hidden();const b=(await wc.capturePage(undefined,{stayHidden:true})).toPNG();report.shots[name]=sha(b);fs.writeFileSync(p.join(root,name+'.png'),b)}
 const fence=async()=>js(`(()=>{Object.defineProperty(navigator,'clipboard',{value:undefined});window.qaEvents=[];for(const t of ['copy','cut','paste','keydown','keypress','focusin','click'])document.addEventListener(t,e=>{if(['copy','cut','paste'].includes(t)){e.preventDefault();e.stopImmediatePropagation()}qaEvents.push([t,e.key,e.isTrusted,e.target.className?.toString()?.slice(0,80)])},true)})()`)
 await fence()
 const hit=async sel=>{
 const pos=await js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;return {x,y,ok:e.contains(document.elementFromPoint(x,y))&&!e.disabled}})()`)
 report.timeline.push([sel,pos]);if(!pos?.ok)throw Error('miss '+sel)
 for(const type of ['mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:pos.x,y:pos.y,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1})
 await sleep(115)
 }

 const w=win,ev=js,delay=sleep,click=hit,cmd=(name,p)=>wc.debugger.sendCommand(name,p)
 const progress=event=>report.timeline.push(event)
 const key=async k=>{for(const type of ['keyDown','keyUp'])await cmd('Input.dispatchKeyEvent',{type,key:k,code:k,windowsVirtualKeyCode:k==='Escape'?27:13});await delay(90)}
 report.results=[];report.aux=[]
 const snap=async(name,shot=false)=>{
 await delay(90)
 const row=await js("({...q.snap(),requests:q.calls,pmJSON:q.e.getJSON(),hasTrigger:!!document.querySelector('.ai-ask-trigger'),pop:!!document.querySelector('.ai-ask-pop'),items:[...document.querySelectorAll('.reviewing-item,.dw-revision')].map(e=>e.innerText),log:qaEvents.splice(0)})")
 report.results.push({name,...row});if(shot)await pic(name)
 hidden();save('partial',report);return row
 }
 const reset=async()=>{await wc.loadFile(p.join(ui,'index.html'));await fence();await cmd('Emulation.setFocusEmulationEnabled',{enabled:true});await delay(265);assert(await ev('!!window.q?.ready'))}
 const run=async()=>{
const pick=async(a=19,b=31)=>{await ev('q.pick('+a+','+b+');true');await delay(55)}
const start=async(mode='suggest',a=19,b=31)=>{await pick(a,b);await click('.ai-entry');await ev('(()=>{const e=document.querySelector("select");e.value="'+mode+'";e.dispatchEvent(new Event("change",{bubbles:true}))})()');await delay(40);await click('.dw-writing-start');assert(await ev("!!document.querySelector('dialog[open]')"))}
const send=()=>click('dialog .ai-ask-confirm')
const assertRange=(row,a,b)=>{assert.deepEqual(row.pm,[a,b]);assert.deepEqual(row.dom,[a,b]);assert.equal(row.range,'反应时间为 24 ms。');if(!row.ui.includes('确认发送'))assert.equal(row.selected,row.range)}
const original='甲组：反应时间为 24 ms。乙组：反应时间为 24 ms。',after='甲组：反应时间为 24 ms。乙组：耗时 24 ms。'
await reset()
if([kind].includes('story')){
 const src=fs.readFileSync(p.join(root,'story.docx')).toString('base64')
 report.parsed=await ev("q.story('"+src+"')")
 await snap('before-all',true)
 report.rows=await ev("document.querySelectorAll('.reviewing-item').length")
 await ev("q.handle('accept','all')")
 const end=await snap('after-all',true)
 report.reproduced=report.rows===1&&end.revs.length===0
 return
}
if([kind].includes('size')){
 const size=()=>ev("(()=>{const p=document.querySelector('.ai-panel-resizer'),r=p.getBoundingClientRect();return {w:Math.round(p.parentElement.getBoundingClientRect().width),x:r.x+2,y:r.y+40,saved:Number(localStorage.getItem('docs-ai-panel-width'))}})()")
 const drag=async x=>{
   const pos=await size()
   await cmd('Input.dispatchMouseEvent',{type:'mousePressed',x:pos.x,y:pos.y,button:'left',clickCount:1})
   await cmd('Input.dispatchMouseEvent',{type:'mouseMoved',x,y:pos.y,button:'left',buttons:1})
   await delay(80)
   await cmd('Input.dispatchMouseEvent',{type:'mouseReleased',x,y:pos.y,button:'left',clickCount:1})
   await delay(260)
   const info=await size()
   report.aux.push({pos,x,info})
   return info
 }
 for(const side of ['left','right']){
   const left=side==='left'
   await ev('document.documentElement.dataset.aiPanelSide="'+side+'";q.refresh()')
   w.setContentSize(700,850);await delay(400)
   assert.equal((await drag(left?100:600)).w,280)
   assert.equal((await drag(left?660:40)).w,420)
   await snap('narrow-'+side,true)
   await click('.ai-panel-header button');await delay(230);await click('.ai-rail');await delay(230)
   assert.equal((await size()).w,420)
   w.setContentSize(1280,850);await delay(400)
   assert.equal((await drag(left?900:380)).w,720)
   await reset();await delay(300)
   assert.equal((await size()).w,720)
 }
 await pick()
 const good=await ev('q.capture()')
 assert(good)
 const bad=await ev("(()=>{const a=q.e.view.domAtPos(15),b=q.e.view.domAtPos(24);getSelection().setBaseAndExtent(a.node,a.offset,b.node,b.offset);return [q.e.state.selection.anchor,q.e.state.selection.head,q.capture()]})()")
 report.aux.push({good,bad});assert.deepEqual(bad,[19,31,false])
 report.ok=true;return
}
if([kind].includes('wr4')){
 const type=text=>cmd('Input.insertText',{text})
 const mode=async value=>{await ev("q.mode('"+value+"');true");await delay(35)}
 await pick(4,4);await mode('reviewing');await type('A')
 let row=await snap('mode-review',true)
 assert.equal(row.revs[0].kind,'ins');assert(row.revs[0].author)
 const reviewText=row.doc
 await mode('viewing');await type('B');row=await snap('mode-view',true);assert.equal(row.doc,reviewText);assert(await ev('q.ctx.trackChanges'))
 await mode('editing');await pick(9,9);await type('C');row=await snap('mode-edit',true)
 assert.equal(row.revs.length,1);assert(row.doc.includes('C'));assert(!await ev('q.ctx.trackChanges'))
 await mode('reviewing');await ev("q.mode('editing',true)");assert(await ev('q.ctx.trackChanges'))
 for(const action of ['accept','reject']){
   await reset()
   await ev("q.seed();q.rc.revisionFilter.hiddenAuthors=['甲','乙'];q.handle('"+action+"','shown')")
   row=await snap('none-'+action)
   assert.equal(row.revs.length,4);assert.equal(row.doc,original);assert.equal(row.undo,0);assert(!await ev('q.rc.dirtyRef.current'))
   await ev("q.rc.revisionsLocked=true;q.handle('"+action+"','all');q.rc.revisionsLocked=false")
   assert.equal((await snap('locked-'+action)).revs.length,4)
   await ev("q.rc.revisionFilter={format:false,insDel:true,hiddenAuthors:['乙']};q.pane=true;q.refresh()")
   await snap('filter-'+action,true)
   assert.equal(await ev("document.querySelectorAll('.reviewing-item').length"),1)
   await ev("q.handle('"+action+"','shown')")
   row=await snap('shown-'+action);assert.deepEqual(row.revs.map(r=>r.kind),['del','ins','rPrChange']);assert.equal(row.undo,1)
   await ev("q.undo();q.handle('"+action+"',{author:'乙'})")
   row=await snap('author-'+action);assert.deepEqual(row.revs.map(r=>r.author),['甲','甲'])
   await ev("q.handle('"+action+"','all')")
   assert.equal((await snap('all-'+action)).revs.length,0)
   await reset();await ev("q.seed();q.pick(1,8);q.handle('"+action+"','selection')")
   row=await snap('selection-'+action);assert.deepEqual(row.revs.map(r=>r.kind),['ins','rPrChange'])
   assert.equal(row.doc,action==='accept'?original.slice(0,4)+original.slice(7):original.slice(2))
   await ev("q.undo()");row=await snap('undo-'+action);assert.equal(row.doc,original);assert.equal(row.revs.length,4)
   await ev("q.pick(5,5);q.handle('"+action+"','selection')");assert.equal((await snap('caret-'+action)).revs.length,4)
   await ev("q.pick(6,7);q.handle('"+action+"','selection')")
   row=await snap('partial-selection-'+action);assert.equal(row.revs.filter(r=>r.kind==='del').reduce((n,r)=>n+r.to-r.from,0),2)
   await reset();await ev("q.seed();q.pick(1,1);q.handle('"+action+"','next')")
   row=await snap('next-'+action);assert.equal(row.revs.length,3);assert.deepEqual(row.pm,action==='accept'?[5,8]:[3,6])
 }
 await reset();await ev("q.pick(19,31);q.review.startNewComment(q.rc);q.pick(4,16);q.review.submitNewComment(q.rc,'乙批注')")
 assert.deepEqual((await ev("q.anchors()")).map(a=>[a.from,a.to]),[[19,31]])
 await ev("q.review.startNewComment(q.rc);q.review.cancelNewComment(q.rc);q.review.submitNewComment(q.rc,'已取消');true")
 assert.equal(await ev('q.rc.comments.length'),1)
 await ev("q.a=q.review.addCommentAt(q.rc,{from:4,to:10},'甲批注','甲');q.b=q.review.addCommentAt(q.rc,{from:12,to:15},'中批注','乙');q.review.replyToComment(q.rc,q.b,'子回复');q.review.resolveComment(q.rc,q.b,true);q.pick(19,31);q.goto(-1)")
 row=await snap('threads',true);assert.deepEqual(row.pm,[4,10]);assert.equal(await ev("document.querySelectorAll('.comment-thread:not(.resolved)').length"),2)
 await ev("q.goto(1)");assert.deepEqual((await snap('nextComment')).pm,[19,31])
 await ev("q.goto(1)");assert.deepEqual((await snap('wrapComment')).pm,[4,10])
 assert.equal(await ev("q.review.deleteAllComments(q.rc,true)"),2)
 assert.deepEqual((await ev('q.anchors()')).map(a=>[a.from,a.to]),[[4,10],[19,31]])
 assert.equal(await ev('q.rc.comments.length'),2)
 assert.equal(await ev('q.review.deleteAllComments(q.rc,true)'),0)
 assert.equal(await ev('q.review.deleteAllComments(q.rc)'),2)
 assert.equal(await ev('q.anchors().length'),0)
 assert.equal((await snap('deleted')).doc,original)
 await reset();await ev("q.pick(4,16);q.e.setEditable(false,false);q.rc.commentsAllowed=true;q.review.startNewComment(q.rc);q.review.submitNewComment(q.rc,'仅批注');q.e.view.focus();true")
 await type('X');row=await snap('commentsOnly',true);assert.equal(row.doc,original);assert.equal(await ev("q.rc.comments.length"),1)
 for(const reason of ['readOnly','loading']){
   await ev("q.ctx."+reason+"=true;q.rc.commentsAllowed=false;q.review.startNewComment(q.rc);q.review.submitNewComment(q.rc,'不能提交');q.review.deleteAllComments(q.rc);q.review.resolveComment(q.rc,q.rc.comments[0].id,true)")
   assert(await ev('q.rc.comments.length===1&&!q.rc.comments[0].done&&q.anchors().length===1'))
   assert.equal((await snap(reason)).doc,original)
 }
 report.ok=true;return
}
if([kind].includes('wr3')){
 await ev("q.trace=[];document.addEventListener('focusin',e=>q.trace.push(e.target.className),true);true")
 for(const [a,b] of [[12,17],[17,12],[19,31],[31,19]]){
   await pick(a,b)
   for(let i=0;i<2;i++){
     await click('.ai-ask-trigger')
     const opened=await snap('open'+a+'-'+i,i===0)
     report.aux.push(await ev('q.trace.splice(0)'))
     await key('Escape')
     const closed=await snap('back'+a+'-'+i,i===0)
     assert.equal(opened.focus,'ai-ask-pop-input')
     assert.equal(report.aux.at(-1).filter(s=>s==='ai-ask-pop-input').length,1)
     assert.deepEqual(closed.pm,[a,b]);assert.deepEqual(closed.dom,closed.pm)
     assert(await ev("!!document.querySelector('.ai-ask-trigger')&&!document.querySelector('.ai-ask-pop')"))
   }
 }
 await pick(12,17);await click('.ai-ask-trigger');await ev("document.querySelector('.ai-ask-chip').focus();dispatchEvent(new Event('resize'));true")
 assert.equal((await snap('resize')).focus,'ai-ask-chip')
 report.ok=true;return
}
if(kind==='wr1'){
for(const [a,b] of [[19,31],[31,19]]){
await pick(a,b)
progress('selected')
assertRange(await snap('pick'+a),a,b)
await click('.ai-ask-trigger');progress('clicked');await click('.ai-ask-chip');await key('Escape');progress('esc')
assertRange(await snap('esc'+a),a,b)
await click('.ai-ask-trigger');assert.equal(await ev("document.querySelector('.ai-ask-pop-input').value"),'')
await click('.ai-ask-chip')
await click('.ai-ask-pop .ai-ask-cancel')
const row=await snap('modal'+a,true)
progress('modal')
assert(row.ui.includes('确认发送'));assertRange(row,a,b)
await click('dialog .ai-ask-cancel');assertRange(await snap('cancel'+a),a,b)
await start('ask',a,b);await send()
const ask=await snap('ask'+a,true);assertRange(ask,a,b);assert.equal(ask.doc,original);assert.equal(ask.undo,0);assert.equal(ask.calls.length,2);assert(ask.ui.includes('收到选区'))
assert(await ev("q.calls.every(c=>c[1].text==='反应时间为 24 ms。'&&c[1].mode==='ask'&&c[1].command==='ask')"))
await reset()
}
await start();await send();let row=await snap('proposal',true);assertRange(row,19,31);assert.equal(row.undo,0);assert.equal(row.doc,original)
await click('.dw-proposal .ai-queue-discard');row=await snap('reject');assert.equal(row.undo,0);assert.equal(row.doc,original);assert(!await ev("!!document.querySelector('.dw-proposal')"))
await start('suggest',31,19);await send();assertRange(await snap('reverse'),31,19)
await click('.dw-proposal .ai-queue-send');row=await snap('accept',true);assert.equal(row.doc,after);assert.equal(row.undo,1);assert.deepEqual(row.dom,row.pm)
await ev('q.undo()');row=await snap('undo');assert.equal(row.doc,original);assertRange(row,31,19)
for(const flag of ['delay','deny','wrong','rebind','stale','unit','switch','grant']){
 await reset();await ev('q.flag="'+(['rebind','stale'].includes(flag)?'delay':flag)+'"');await start(flag==='unit'?'suggest':'execute')
 if(flag==='switch')await ev('q.ctx.ref.generation++')
 if(flag==='grant')await ev('q.ctx.grantId="rotated"')
 await send()
 if(flag==='delay'){await click('.ai-panel button.ai-queue-discard');await ev('q.finish()')}
 if(flag==='stale')await ev('q.ctx.ref.revision++;q.finish()')
 if(flag==='rebind')await ev('q.release();q.ctx.ref.generation++;q.release=q.bind();q.finish()')
 row=await snap(flag,flag==='delay');assert.equal(row.doc,original);assert.equal(row.undo,0)
 if(flag==='delay'||flag==='rebind')assert.deepEqual(row.calls,['authorize','generate','cancel'])
 if(flag==='switch'||flag==='grant')assert.equal(row.calls.length,0)
 if(flag==='unit')assert(await ev("document.querySelector('.dw-proposal .ai-queue-send').disabled"))
 if(flag==='delay'){await ev("q.flag=''");await start('execute');await send();assert.equal((await snap('resume')).doc,after)}
}
await reset();await ev('q.ctx.ref.sessionId=null;q.refresh()');await pick();await click('.ai-entry');await click('.dw-writing-start');row=await snap('no-session',true);assert(row.ui.includes('绑定会话'));assert.equal(row.calls.length,0)
await reset();await start('execute');await send();await start('execute',4,16);await send();const twice=after.replace('反应时间为','耗时');assert.equal((await snap('twice')).doc,twice)
await click('.dw-writing-turn button');row=await snap('rollback',true);assert.equal(row.doc,original);assert.equal(row.ui.match(/已回滚/g)?.length,2)
await click('.dw-undo-turn');assert.equal((await snap('undone')).doc,twice)
await click('.dw-writing-turn button');await ev("q.e.view.dispatch(q.e.state.tr.insertText('X',1))");await click('.dw-undo-turn');assert.equal((await snap('retain-manual')).doc,'X'+original)
await reset();await start('execute');await send();await ev("q.ctx.ref.sideRevision++");await click('.dw-writing-turn button');assert.equal((await snap('side')).doc,after)
await reset();await click('.ai-track-btn');await start('execute');await send();row=await snap('tracked',true);assert.equal(row.revs.length,2)
await click('.dw-revision button');assert.equal((await snap('review-one')).revs.length,1)
await click('.ai-revision-bar .ai-queue-send');assert.equal((await snap('review-all')).revs.length,0)
await reset()
for(const [a,b] of [[4,16],[19,31]]){await pick(a,b);await click('.ai-ask-trigger');await click('.ai-ask-chip');await click('.ai-ask-pop .ai-ask-confirm')}
await ev("q.e.view.dispatch(q.e.state.tr.insertText('X',1))")
await click('.ai-queue-row:nth-child(2)');row=await snap('queue',true);assert.deepEqual(row.pm,[20,32])
await click('.ai-queue-row:nth-child(2) button');await ev("document.querySelector('.ai-queue-edit-input').select()");await cmd('Input.insertText',{text:'改第二处'});await key('Enter')
row=await snap('edited');assert.equal(row.queue[1][0],'改第二处');assert.notEqual(row.queue[0][0],'改第二处')
await ev("q.e.view.dispatch(q.e.state.tr.delete(5,17))")
await click('.ai-queue-foot .ai-queue-send');await ev("document.querySelector('.ai-queue-foot .ai-queue-send').focus()");await key('Enter')
row=await snap('staleQueue',true);assert.equal(row.queue[0][1],null);assert.equal(row.queue.length,2);assert.equal(row.calls.length,0)
await click('.ai-queue-row:nth-child(2) button:last-child');row=await snap('removed');assert.equal(row.queue.length,1);assert.equal(row.calls.length,0)
}else{
for(const choice of ['keep','discard','expire','cancel','switch']){
 await reset()
 if(['cancel','switch'].includes(choice))await ev("q.flag='delay'")
 await ev("q.e.commands.setTextSelection({from:4,to:16});q.e.commands.toggleMark('bold');q.before=JSON.stringify(q.e.getJSON());true")
 await start('append')
 const m=await snap('append-'+choice,choice==='keep')
 assert(m.ui.includes('仅发送指令'))
 await send()
 assert(await ev("q.calls.length===2&&q.calls.every(c=>c[1].command==='write_document'&&c[1].text===''&&c[1].instruction==='润色')"))
 if(choice==='cancel'||choice==='switch'){
   if(choice==='cancel')await click('.ai-panel button.ai-queue-discard')
   else await ev("q.release();q.ctx.ref.generation++;q.release=q.bind();true")
   await ev("q.finish()")
   assert(await ev("q.calls[2][0]==='cancel'&&q.calls.every(c=>c[1].requestId===q.calls[0][1].requestId)"))
 }else{
   const p=await snap('partial-'+choice,choice==='keep')
   assert(p.ui.includes('内容只生成了一部分')&&p.ui.includes('第二段')&&!p.ui.includes('未完成'))
   assert(await ev("q.before===JSON.stringify(q.e.getJSON())"))
   if(choice==='expire')await ev("const oldNow=Date.now;Date.now=()=>oldNow()+125000;true")
   await click(choice==='discard'?'.dw-proposal .ai-queue-discard':'.dw-proposal .ai-queue-send')
 }
 const end=await snap('long-'+choice,choice==='keep')
 if(choice==='keep'){
   assert.equal(end.doc,original+'第一段第二段');assert(end.ui.includes('回复因长度限制'))
   await ev('q.undo()')
 }
 await snap('final-'+choice);assert(await ev("q.before===JSON.stringify(q.e.getJSON())"))
 assert(!await ev("!!document.querySelector('.dw-proposal')"))
}
}
report.ok=true
 }
 await run()

 report.events=await js('qaEvents')
 hidden();save('result',report);clearTimeout(timer)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
