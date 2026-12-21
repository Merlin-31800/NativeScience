'use strict'
const spawn=require('node:child_process').spawn
const {log,root}=require('./guard.cjs')
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict'),url=require('node:url')
const {app,session,BrowserWindow,nativeTheme,net,shell,dialog,clipboard,utilityProcess}=require('electron')
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex')
const sleep=n=>new Promise(r=>setTimeout(r,n))
const width=Number(process.env.QA_WIDTH),height=width===1440?900:850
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

let inject=false
const writes=report.writes=[]
function record(op,n,extra={}){
 const x={op,n,time:Date.now(),...extra};writes.push(x);log('writeAudit',x)
}
const fsp=require('node:fs/promises'),nativeOpen=fsp.open
fsp.open=async function(file,flags,...args){
 const h=await nativeOpen.call(this,file,flags,...args)
 if(!/w|a|\+/.test(flags))return h
 const n=p.basename(file)
 record('create',n,{flags})
 for(const op of ['writeFile','sync']){
  const fn=h[op].bind(h)
  h[op]=async(...a)=>{
   const result=await fn(...a)
   record(op,n,op==='writeFile'?{sha:sha(a[0]),bytes:a[0].length}:{})
   if(op==='sync'&&inject){inject=false;record('inject',n);throw Object.assign(Error('QA No space'),{code:'ENOSPC'})}
   return result
  }
 }
 return h
}
const unlink=fsp.unlink
fsp.unlink=async function(file){const r=await unlink.call(this,file);record('unlink',p.basename(file));return r}
require('node:child_process').spawn=(exe,args,opts)=>{
 assert.equal(exe,p.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'))
 assert.deepEqual(opts,{windowsHide:true,stdio:'pipe'})
 assert.deepEqual(args.slice(0,4),['-NoLogo','-NoProfile','-NonInteractive','-Command'])
 assert.equal(args.length,5)
 assert.equal(sha(args[4]),'145823d2f1f4ae85396fa01624f571228e1637acd8aa7ca72e0b3fd01b403593')
 const child=spawn(exe,args,opts)
 const write=child.stdin.write.bind(child.stdin)
 let requested=false
 child.stdin.write=(str,...rest)=>{
  assert(!requested)
  requested=true
  const v=JSON.parse(str)
  assert.equal(str,JSON.stringify(v)+'\n')
  assert.equal(p.dirname(v.dir),root)
  assert(/^cases-[0-9]+$/.test(p.basename(v.dir)))
  assert.equal(fs.realpathSync(v.dir),v.dir)
  assert(['repeat.docx','base.docx'].some(name=>p.join(v.dir,name)===v.target))
  assert.equal(p.dirname(v.tmp),v.dir)
  assert(/^\.dw-[0-9a-f-]{36}\.tmp$/.test(p.basename(v.tmp)))
  for(const f of [v.tmp,v.target]){assert.equal(fs.realpathSync(f),f);assert.equal(fs.statSync(f).nlink,1)}
  record('tx-prepare',p.basename(v.target),{tmp:p.basename(v.tmp),sha:v.hash,old:v.oldHash,pid:child.pid})
  return write(str,...rest)
 }
 const end=child.stdin.end.bind(child.stdin)
 child.stdin.end=(s,...rest)=>{assert(requested&&['commit\n','abort\n'].includes(s));record('tx-'+s.trim(),child.pid);return end(s,...rest)}
 child.on('close',code=>record('tx-close',child.pid,{code}))
 return child
}

const timer=setTimeout(()=>fail('deadline'),44000)
app.whenReady().then(async()=>{
 const win=new BrowserWindow({width,height,frame:false,show:false,useContentSize:true,focusable:false,skipTaskbar:true,webPreferences:{preload:p.join(__dirname,'probe.cjs'),offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,spellcheck:false,disableDialogs:true,backgroundThrottling:false}})
 const wc=win.webContents,js=x=>wc.executeJavaScript(x)
 const work=p.join(root,'cases-'+wc.id),control=require('./controlled.cjs')(win,root,report)
 const hidden=()=>assert(!win.isVisible()&&!win.isFocused()&&!win.isFocusable()&&!BrowserWindow.getFocusedWindow()&&wc.isOffscreen())
 wc.setWindowOpenHandler(()=>({action:'deny'}));wc.on('will-navigate',e=>e.preventDefault())
 wc.on('console-message',(_,level,msg)=>{if(level>=3)report.errors.push(msg.slice(0,300))})
 hidden()
 await win.loadFile(p.join(ui,'index.html'),{query:{mode:'tab'}})
 for(const k of ['index.html','entry.js','entry.css'])assert(report.assets[k])
 wc.debugger.attach('1.3')
 await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})

 report.mode=process.env.QA_CASE
 report.work=p.basename(work)
 report.loaded=['storage.cjs','controlled.cjs','probe.cjs'].map(name=>[name,sha(fs.readFileSync(p.join(__dirname,name))),!!require.cache[p.join(__dirname,name)]])
 assert(await js('!!window.probe?.open&&!!window.fixture?.test'))
 const open=(n,ms=0)=>js('fixture.open("'+n+'.docx",null,null,'+ms+')')
 assert.equal(await open('repeat'),'ready')
 await js('document.fonts.ready.then(()=>true)');await sleep(350)
 await js('('+function(){
  window.keys=[]
  const audit=ev=>{
   const e=__aidocs.editor
   keys.push([ev.type,ev.key??ev.data,ev.isTrusted,e.state.doc.childCount,e.isEditable,fixture.dirty(),ev.target.className?.toString(),performance.now()])
  }
  for(const k of ['keydown','keypress','beforeinput','input','click'])document.addEventListener(k,audit,true)
 }+')()')
 const state=()=>js('('+function(){
  const e=__aidocs.editor,s=e.state.selection,g=getSelection(),bold=[]
  e.state.doc.descendants((n,pos)=>{if(n.isText&&n.marks.some(m=>m.type.name==='bold'))bold.push([pos,n.text])})
  return {file:__aidocs.getFilePath().split('/').pop(),text:e.getText(),bold,dirty:fixture.dirty(),undo:e.can().undo(),redo:e.can().redo(),editable:e.isEditable,blocks:e.state.doc.childCount,pm:[s.anchor,s.head],dom:g.toString(),domPos:g.anchorNode&&e.view.dom.contains(g.anchorNode)&&e.view.dom.contains(g.focusNode)?[e.view.posAtDOM(g.anchorNode,g.anchorOffset),e.view.posAtDOM(g.focusNode,g.focusOffset)]:null,anchor:fixture.anchor(),focus:document.activeElement?.className,view:[innerWidth,innerHeight,devicePixelRatio,navigator.language,matchMedia('(prefers-color-scheme: dark)').matches],status:__aidocs.getStatus?.(),time:performance.now(),keyCount:keys.length}
 }+')()')
 const note=async(name,snap=true)=>{
  hidden()
  const s=await state()
  s.file=p.basename(s.file)
  assert.deepEqual(s.view,[width,height,1,'zh-CN',false])
  const st=fs.statSync(p.join(work,s.file),{bigint:true})
  const rec={s,hash:control.disk(s.file),mtime_ns:String(st.mtimeNs),writes:writes.length,io:report.io.length}
  if(snap){const b=(await wc.capturePage(undefined,{stayHidden:true})).toPNG();rec.png=sha(b);fs.writeFileSync(p.join(root,name+'.png'),b)}
  report.shots[name]=rec;report.keys=await js('keys');save('partial',report)
  return s
 }
 async function click(sel,i=0,wait=250){
  const hit=await js('('+function(sel,i){
   const e=document.querySelectorAll(sel)[i],r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2
   return {x,y,rect:r.toJSON(),text:e.innerText,hit:e.contains(document.elementFromPoint(x,y))}
  }+')('+JSON.stringify(sel)+','+i+')')
  log('hit',{sel,i,...hit});assert(hit.hit,sel)
  for(const type of ['mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:hit.x,y:hit.y,button:'left',clickCount:1})
  await sleep(wait)
 }
 const key=(keyCode,modifiers=[],char=false)=>{for(const type of (char?['keyDown','char','keyUp']:['keyDown','keyUp']))wc.sendInputEvent({type,keyCode,modifiers})}
 const ctrl=async code=>{await js('__aidocs.editor.view.focus()');key(code,['control']);await sleep(210)}
 const test=action=>js('fixture.test('+JSON.stringify(action)+')')
 const confirm=async action=>{
  await js('fixture.confirm('+JSON.stringify(action)+')')
  await click('body > button:last-child')
  return js('fixture.confirmed')
 }
 const select=async backward=>{
  await js('__aidocs.editor.view.focus()')
  key('Home',['control'])
  for(let i=0;i<(backward?30:18);i++)key('Right')
  for(let i=0;i<12;i++)key(backward?'Left':'Right',['shift'])
  await sleep(260)
 }
 await note('initial')
 if(report.mode==='reject'){
  await select(width===1280);await click('.ai-entry',1);await note('selected')
  report.suggest=await test('proposal');await note('proposed')
  report.reject=await confirm('reject');await note('rejected')
 }else if(report.mode==='race'){
  await select(true);await click('.ai-entry',1)
  report.park=await test('park')
  report.cross=await open('cross')
  report.wrong=await test('late');report.single=await test('cross')
  await note('wrongDoc')
  report.load=await open('blocks-193')
  report.jumpAt=await js('[__aidocs.editor.state.doc.childCount,__aidocs.editor.isEditable,fixture.dirty()]')
  report.jump=await open('base')
  await sleep(520);await note('jumped')
  assert.equal(report.jump,'ready')
  await js('__aidocs.editor.view.focus()')
  key('A',[],true);await sleep(140);await note('changed')
  inject=true
  await ctrl('S')
  const waitCount=async (op,count)=>{
   for(let i=0;i<150;i++){if(report.io.filter(x=>x.op===op).length>=count)return;await sleep(25)}
   throw Error('timeout '+op)
  }
  await waitCount('outcome',1);await sleep(260);await note('failed')
  await click('.qa-btn',0,0)
  await waitCount('save',2)
  await js('__aidocs.editor.view.focus()');key('B',[],true)
  await sleep(75);await note('racing',false)
  await waitCount('outcome',2);await sleep(250)
  await note('retained')
  fs.copyFileSync(p.join(work,'base.docx'),p.join(root,'first-commit.docx'))
  report.dirtyJump=await open('cross')
  await note('dirtyJump')
  await ctrl('S');await waitCount('outcome',3);await sleep(230)
  await note('retry')
  assert.equal(await open('external'),'ready')
  await sleep(300);await note('external')
  const late=open('cross',850);await sleep(115)
  await js('__aidocs.editor.view.focus()');key('K',[],true);await sleep(150)
  await note('pending')
  report.late=await late;await sleep(290);await note('afterLate')
 }else if(report.mode==='ai'){
  report.missing=await test('missing')
  for(const rev of [width===1440,width!==1440]){
   const n=rev?'reverse':'forward'
   await select(rev)
   const s=await note(n)
   assert.equal(s.dom,'反应时间为 24 ms。')
   await click('.ai-entry',1)
   await note(n+'Ribbon')
   if(rev===(width===1440)){
    report.cancel=await test('cancel')
    await note('cancel')
   }
  }
  report.plan=await confirm('dryRun');await note('plan')
  report.suggest=await test('proposal');await note('proposed')
  report.accepted=await confirm('accept');await note('accepted')
  report.undone=await test('undo');await note('undo')
  await select(true);await click('.ai-entry',1);await note('newAnchor')
  report.stale=await test('stale');await note('stale')
 }else{
  const waitSave=async count=>{
   for(let i=0;i<70&&report.io.filter(x=>x.op==='outcome').length<count;i++)await sleep(100)
   await sleep(410)
  }
  await select(false)
  await js('(()=>{const e=__aidocs.editor;e.commands.insertContent("耗时 24 ms。");e.chain().setTextSelection({from:19,to:21}).toggleMark("bold").run()})()')
  await sleep(190);await note('edit')
  const cycle=async prefix=>{
   let s
   for(let i=1;i<=3;i++){await ctrl('Z');s=await note(prefix+'Z'+i,i===1);if(!s.undo)break}
   for(let i=1;i<=3;i++){await ctrl('Y');s=await note(prefix+'Y'+i,i===1);if(!s.redo)break}
  }
  await cycle('pre')
  await note('beforeSave')
  if(width===1440)await click('.qa-btn');else await ctrl('S')
  await waitSave(1);await note('saved');await cycle('post');await sleep(440);await note('final')
  if(!(await state()).dirty){
   report.h=await open('blocks-192');await sleep(180);await note('H')
   const fast=()=>js('(()=>{const e=__aidocs.editor;if(!e.isEditable)e.view.focus();return [e.state.doc.childCount,e.isEditable,fixture.dirty(),performance.now()]})()')
   const seen=new Set()
   for(let j=1;j<=3;j++){
    const ready=await open('blocks-193')
    const timeline=[],begin=Date.now()
    do{
     const a=await fast();timeline.push(a)
     if(a[0]===193)break
     if(!a[1]&&!seen.has(a[0])){key('X',[],true);seen.add(a[0])}
     await sleep(2)
    }while(Date.now()-begin<3000)
    report.timeline.push({ready,timeline})
    await sleep(410);const done=await note('J'+j)
    if(done.dirty||done.blocks!==193||seen.size===2||j===3)break
    await open('blocks-192')
   }
   if(!(await state()).dirty){
    await js('__aidocs.editor.view.focus()');key('End',['control']);await sleep(100);key('T',[],true);await sleep(140);await note('typedJ')
    await ctrl('Z');await note('undoJ')
   }
  }
 }
 report.fixture=await js('({errors:fixture.errors,calls:fixture.calls})')
 hidden();save('result',report);clearTimeout(timer);control.close()
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
