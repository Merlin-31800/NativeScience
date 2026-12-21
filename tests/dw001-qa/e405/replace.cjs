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
app.on('browser-window-created',(_,w)=>{assert(++count<=2&&BrowserWindow.getAllWindows().length===1);w.on('show',()=>fail('show'));w.on('focus',()=>fail('focus'))})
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

let swap=null,inject=false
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
   if(op==='sync'&&swap){swap();swap=null}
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
  assert(/^[a-z0-9-]+\.docx$/.test(p.basename(v.target))&&p.dirname(v.target)===v.dir)
  assert.equal(p.dirname(v.tmp),v.dir)
  assert(/^\.dw-[0-9a-f-]{36}\.tmp$/.test(p.basename(v.tmp)))
  for(const f of (v.oldId?[v.tmp,v.target]:[v.tmp])){assert.equal(fs.realpathSync(f),f);assert.equal(fs.statSync(f).nlink,1)}
  record('tx-prepare',p.basename(v.target),{tmp:p.basename(v.tmp),sha:v.hash,old:v.oldHash,pid:child.pid})
  return write(str,...rest)
 }
 const end=child.stdin.end.bind(child.stdin)
 child.stdin.end=(s,...rest)=>{assert(requested&&['commit\n','abort\n'].includes(s));record('tx-'+s.trim(),child.pid);return end(s,...rest)}
 child.on('close',code=>record('tx-close',child.pid,{code}))
 return child
}

const timer=setTimeout(()=>fail('deadline'),44000)

const {ipcMain}=require('electron'),here=__dirname,dir=root,path=p
const shotLog=()=>save('partial',report)
report.runs=[]
let active,scope,rec,request,replay
dialog.showMessageBox=async(...args)=>{rec.prompts.push([args.at(-1).buttons,rec.choice]);return {response:rec.choice??1}}
const handle=ipcMain.handle.bind(ipcMain)
ipcMain.handle=(channel,fn)=>handle(channel,async(e,q,...rest)=>{
 const op={channel,time:Date.now(),doc:q?.ref?.docId,mode:q?.mode,action:q?.action,id:q?.requestId,session:q?.sessionId??q?.ref?.sessionId,generation:q?.ref?.generation}
 if(channel==='docs:writing:save'&&!replay)replay=async()=>{const old=await fn(e,q,...rest);return {code:old.code,ok:old.ok,doc:q.ref.docId,id:q.requestId}}
 rec.io.push(op);if(q?.ref)request=q
 if(channel==='docs:writing:save'&&rec.delay)await sleep(440)
 if(channel==='docs:writing:open'&&rec.slow)await sleep(380)
 const result=await fn(e,q,...rest)
 Object.assign(op,{finish:Date.now(),docOut:result?.ref?.docId,ok:result?.ok,code:result?.code,status:result?.status,rev:result?.ref?.revision})
 return result
})
async function run(width,height){
 const root=path.join(dir,'cases-'+width)
 fs.mkdirSync(root)
 const file=n=>path.join(root,n+'.docx')
 for(const n of ['repeat','base','external','rich','blocks-192','blocks-193']){
  const sub=n.startsWith('blocks')?'boundary':'shared'
  const bytes=fs.readFileSync(path.join(here,sub,n+'.docx'))
  if(sha(bytes)!==require('./'+sub+'/files.json')[n+'.docx'].sha256)throw Error(n)
  fs.writeFileSync(file(n),bytes,{flag:'wx'})
 }
 scope={root,workspaceId:'synthetic'}
 rec={prompts:[],width,height,io:[],images:{},steps:[],assets:{}}
 report.runs.push(rec)
 const create=()=>new BrowserWindow({show:false,focusable:false,skipTaskbar:true,frame:false,useContentSize:true,width,height,webPreferences:{offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,disableDialogs:true,spellcheck:false,backgroundThrottling:false,preload:path.join(here,'probe.cjs')}})
 let win=active=create()
 if(!report.host){
   const bridge=require('./storage.cjs')
   bridge.registerDocxIpc(()=>active,()=>scope)
   report.host=sha(fs.readFileSync(require.resolve('./storage.cjs')))
 }
 let wc=win.webContents
 const js=s=>wc.executeJavaScript(s)
 const key=async(k,ctrl=true)=>{
  for(const type of ctrl?['keyDown','keyUp']:['keyDown','char','keyUp'])wc.sendInputEvent({type,keyCode:k,modifiers:ctrl?['control']:[]})
  await sleep(100)
 }
 const click=async(sel,i=0)=>{
   const xy=await js('(()=>{const e=document.querySelectorAll('+JSON.stringify(sel)+')['+i+'];const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,ok:!e.disabled&&e.contains(document.elementFromPoint(x,y))}})()')
   if(!xy.ok)return false
   for(const type of ['mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:xy.x,y:xy.y,button:'left',clickCount:1})
   await sleep(150)
   return true
 }
 const open=n=>js('fixture.open('+JSON.stringify(file(n))+')')
 const state=()=>js('(()=>{const e=__aidocs.editor,d=e.state.doc;return {first:d.firstChild.textContent,blocks:d.childCount,last:d.lastChild.type.name,marker:d.lastChild.attrs.tableExitPlaceholder,dirty:fixture.dirty(),undo:e.can().undo(),redo:e.can().redo(),editable:e.isEditable,bold:d.firstChild.content.content.filter(n=>n.marks.some(m=>m.type.name==="bold")).map(n=>n.text),status:document.querySelector(".status-msg")?.innerText,buttons:[...document.querySelectorAll(".qa-btn")].map(el=>!el.disabled),session:__aidocs.boundSession?.(),file:__aidocs.getFilePath()?.split(/[\\\\/]/).at(-1)}})()')
 const note=async step=>{
   const s=await state()
   const p=file('repeat'),target=fs.statSync(p,{bigint:true})
   rec.steps.push({step,ns:String(fs.statSync(file('base'),{bigint:true}).mtimeNs),menu:require('./storage.cjs').writingMenuState(wc.id,null),bound:require('./storage.cjs').writingMenuState(wc.id,request),audit:writes.length,io:rec.io.length,baseHash:sha(fs.readFileSync(file("base"))),...s,writes:rec.io.filter(i=>i.channel==='docs:writing:save').length,hash:sha(fs.readFileSync(p)),mtime:String(target.mtimeNs)})
   shotLog()
 }
 const shot=async n=>{
   if(win.isVisible()||win.isFocused())throw Error('window')
   await sleep(280)
   const image=await wc.capturePage(undefined,{stayHidden:true})
   const data=image.toPNG()
   fs.writeFileSync(path.join(dir,width+'-'+n+'.png'),data)
   rec.images[n]={...image.getSize(),hash:sha(data)}
   shotLog()
 }
 const focus=()=>js('__aidocs.editor.view.focus()')
 const settle=async()=>{for(let i=0;i<70;i++){await sleep(90);if(rec.io.filter(v=>v.channel==='docs:writing:save').every(v=>v.status))break}await sleep(250)}
 wc.on('console-message',(_,level,msg)=>{if(level>=3)report.errors.push(msg.slice(0,260))})
 wc.on('preload-error',(_,p,e)=>report.errors.push('preload '+e.message))
 wc.setWindowOpenHandler(()=>({action:'deny'}))
 wc.on('will-navigate',e=>e.preventDefault())
 wc.session.webRequest.onCompleted(info=>{
  if(!info.url.startsWith('file:'))return
  const f=require('url').fileURLToPath(info.url)
  if(path.dirname(f)===ui && fs.existsSync(f))rec.assets[path.basename(f)]=sha(fs.readFileSync(f))
 })
 try{
  await win.loadFile(path.join(ui,'index.html'),{query:{mode:'tab'}})
  wc.debugger.attach('1.3')
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})
  rec.preload=await js('({bridge:!!window.desktop?.docxWriting?.open,same:!!window.docsApi?.docxWriting?.save,lang:navigator.language,viewport:[innerWidth,innerHeight,devicePixelRatio]})')
  await js("Object.defineProperty(navigator,'clipboard',{value:undefined});for(const k of ['copy','cut','paste'])document.addEventListener(k,e=>{e.stopImmediatePropagation();e.preventDefault()},true)");
  const kind=process.env.QA_KIND
  const input=async text=>{await focus();await wc.debugger.sendCommand('Input.insertText',{text});await sleep(160)}
  dialog.showSaveDialog=async(w,o)=>{assert(w===win&&!fs.existsSync(file('fresh')));rec.dest=p.basename(file('fresh'));return {canceled:false,filePath:file('fresh')}}
  if(kind==='cold'){
   fs.copyFileSync(p.join(dir,'fresh.docx'),file('fresh'))
   rec.cold=await open('fresh');await sleep(340);await note('cold');await shot('cold');return
  }
  fs.utimesSync(file('base'),1735689600,1735689600)
  rec.open=await open('base');await sleep(370)
  await note('origin');await input('K');await note('local')
  assert((await state()).dirty)
  fs.copyFileSync(file('external'),file('base'));fs.utimesSync(file('base'),1735689600,1735689600)
  await key('S');await settle();await note('conflict')
  assert(rec.io.some(v=>v.code==='EXTERNAL_MODIFIED'))
  const transition=async choice=>{rec.choice=choice;const ok=await require('./storage.cjs').guardDocxTransition(win);await sleep(230);return ok}
  if(kind==='copy'){
    assert(!await transition(1));await input('Z');await note('returned')
    assert(await click('.ribbon-tab-file'));await shot('file')
    const index=await js("[...document.querySelectorAll('.file-menu button')].findIndex(x=>x.innerText.includes('Ctrl+Shift+S'))")
    assert(index>=0&&await click('.file-menu button',index));await settle();await note('copy')
    fs.copyFileSync(file('fresh'),p.join(dir,'first.docx'))
    await input('Q');await key('S');await settle();await note('continued')
  }else{
    assert(await transition(2));await note('dropped')
    await shot('terminal')
    wc.debugger.detach();win.destroy();assert.equal(BrowserWindow.getAllWindows().length,0)
    await sleep(250);win=active=create();wc=win.webContents
    wc.setWindowOpenHandler(()=>({action:'deny'}));wc.on('will-navigate',e=>e.preventDefault());wc.debugger.attach('1.3')
    await win.loadFile(path.join(ui,'index.html'),{query:{mode:'tab'}})
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})
    await js("Object.defineProperty(navigator,'clipboard',{value:undefined});for(const k of ['copy','cut','paste'])document.addEventListener(k,e=>{e.stopImmediatePropagation();e.preventDefault()},true)")
    rec.reload=kind==='different'?await open('repeat'):await js("fixture.open('')")
    await sleep(410);await note('replacement')
    assert.equal(rec.reload,'ready');try{rec.replay=await replay()}catch(e){rec.replay=String(e)};await sleep(150);await note('afterReplay')
    assert(!(await state()).dirty);await input('N');await note('newInput');await key('S');await settle();await note('newSave')
  }
  await shot('final')
 }finally{
   rec.end=await js('({errors:fixture.errors,events:fixture.events})').catch(()=>null)
   shotLog()
   if(wc.debugger.isAttached())wc.debugger.detach()
   win.destroy()
 }
}
app.on('window-all-closed',()=>{})
app.whenReady().then(async()=>{
 await run(width,height)
 clearTimeout(timer);save('result',report);app.exit(0)
}).catch(fail)
