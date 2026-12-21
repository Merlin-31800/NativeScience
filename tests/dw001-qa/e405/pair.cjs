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
app.whenReady().then(async()=>{
 const win=new BrowserWindow({width,height,frame:false,show:false,useContentSize:true,focusable:false,skipTaskbar:true,webPreferences:{preload:p.join(__dirname,'probe.cjs'),offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,spellcheck:false,disableDialogs:true,backgroundThrottling:false}})
 const wc=win.webContents,js=x=>wc.executeJavaScript(x)
 const work=p.join(root,'cases-'+wc.id);fs.mkdirSync(work)
 const hidden=()=>assert(!win.isVisible()&&!win.isFocused()&&!win.isFocusable()&&!BrowserWindow.getFocusedWindow()&&wc.isOffscreen())
 wc.setWindowOpenHandler(()=>({action:'deny'}));wc.on('will-navigate',e=>e.preventDefault())
 wc.on('console-message',(_,level,msg)=>{if(level>=3)report.errors.push(msg.slice(0,300))})
 hidden()
 await win.loadFile(p.join(ui,'index.html'),{query:{mode:'tab'}})
 for(const k of ['index.html','entry.js'])assert(report.assets[k])
 wc.debugger.attach('1.3')
 await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})


 const api=require('./core.cjs'),id=()=>require('node:crypto').randomUUID()
 const mode=report.mode=process.env.QA_CASE,doc=report.doc=process.env.QA_DOC
 report.prev=process.env.QA_PREV;report.core=sha(fs.readFileSync(p.join(__dirname,'core.cjs')))
 report.io=[];report.landed={};report.results={};report.keys=[]
 const file=n=>p.join(work,n+'.docx'),bytes=n=>fs.readFileSync(file(n))
 const source=n=>fs.readFileSync(p.join(root,n+'.docx'))
 const land=(key,b)=>{fs.writeFileSync(p.join(root,key+'.out.docx'),b,{flag:'wx'});report.landed[key]=sha(b)}
 const scope=()=>({workspaceId:'qa',root:work})
 const storage=new api.DocxStorage({scope,library:work,recovery:p.join(work,'recovery'),owns:n=>n===wc.id,pick:async()=>file('copy'),saved:f=>report.io.push({op:'commit',file:p.basename(f),hash:sha(fs.readFileSync(f))})})
 require('electron').ipcMain.handle('qa',async(ev,k,q)=>{
  assert(ev.sender===wc&&ev.senderFrame===wc.mainFrame&&['open','activate','save','zip','recovery','status'].includes(k))
  if(k==='open')assert.equal(p.dirname(q.path),work)
  const row={op:k,mode:q.mode,t:Date.now()};report.io.push(row)
  const r=k==='zip'?await api.zipSavePayload(q):await storage[k](wc.id,q)
  Object.assign(row,{ok:r.ok,code:r.code,status:r.status,err:r.error})
  log('call',row);return r
 })
 const open=async n=>{const r=await js('qa.open('+JSON.stringify(file(n))+')');log('open',r);assert(r.ok,JSON.stringify(r));await sleep(130)}
 const note=async(name,png=true)=>{
  hidden();const s=await js('qa.state()')
  const f=p.join(work,s.file)
  const row=report.shots[name]={s,hash:sha(fs.readFileSync(f)),mtime_ns:String(fs.statSync(f,{bigint:true}).mtimeNs),writes:writes.length,io:report.io.length}
  if(png){const b=(await wc.capturePage(undefined,{stayHidden:true})).toPNG();row.png=sha(b);fs.writeFileSync(p.join(root,name+'.png'),b)}
  report.keys=await js('qa.events');save('partial',report)
  return s
 }
 const focus=()=>js('qa.e.view.focus()')
 function send(code,mods=[],char=false){for(const type of char?['keyDown','char','keyUp']:['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:code,modifiers:mods})}
 async function key(code,mods=['control']){await focus();send(code,mods);await sleep(130)}
 async function clickSave(){
  const xy=await js('(()=>{const e=document.querySelector("#save"),r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?[x,y]:null})()')
  assert(xy)
  for(const type of ['mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:xy[0],y:xy[1],button:'left',clickCount:1})
  await sleep(80)
 }
 async function commit(how){
  if(how==='button')await clickSave()
  else if(how==='ctrl')await key('S')
  else if(how==='blur')await js('qa.e.view.dom.blur();qa.save(false,true)')
  else if(how==='timer')await js('new Promise(r=>setTimeout(()=>r(qa.save(false,true)),80))')
  else if(how==='as')await js('qa.save(true)')
  else await js('qa.save()')
  const ok=await js('qa.wait()');await sleep(180);return ok
 }
 const trial=async(n,fn)=>{try{report.results[n]=await fn()}catch(e){report.results[n]={failure:String(e.stack||e).slice(0,700)}}save('partial',report)}
 const chart=d=>d.editor.getJSON().content.findIndex(n=>n.attrs?.chartDisplay)
 async function head(n,cold=false){
  const name=cold?n+'.cold':n
  const b=source(name),path=file(n)
  fs.writeFileSync(path,b,{flag:'wx'})
  const payload={workspaceRoot:work,sessionId:'qa',requestId:id(),mode:'write'}
  const ticket=await storage.tool('storage.begin',path,payload)
  assert.equal(sha(ticket.data),sha(b))
  const d=await api.openDocument(ticket.data)
  const result={source:sha(b),requestId:payload.requestId,blocks:d.editor.state.doc.childCount,chart:chart(d),text:d.editor.getText().slice(0,90)}
  try{
   if(result.chart>=0)result.values=d.editor.getJSON().content[result.chart].attrs.chartDisplay.series[0].values
   if(!cold&&result.chart>=0){
    const r=await api.runTool(d,'edit_chart',{blockIndex:result.chart,series:[{index:0,values:n==='rate'?[1.9,null]:[1.9]}]})
    assert(r.mutated,r.output)
   }
   for(let step=1;step<=(cold||result.chart>=0?1:2);step++){
    if(!cold&&result.chart<0){
     const first=d.editor.state.doc.firstChild
     d.editor.view.dispatch(d.editor.state.tr.insertText(step===1?'核一 Report':'核二 Report',1,1+first.content.size))
    }
    const data=await api.saveDocument(d)
    if(step===2){payload.requestId=id();Object.assign(ticket,await storage.tool('storage.begin',path,payload))}
    const ack=await storage.tool('storage.commit',path,{sessionId:'qa',requestId:payload.requestId,token:ticket.token,data:new Uint8Array(data)})
    result['step'+step]={status:ack?.ok,sha:sha(bytes(n)),requestId:payload.requestId}
    land(n+'-'+step,bytes(n))
   }
   return result
  }finally{api.closeDocument(d)}
 }
 if(mode==='head'||mode==='cold'){
  const list=mode==='cold'?fs.readdirSync(root).filter(n=>n.endsWith('.cold.docx')).map(n=>n.slice(0,-10)):['rich','tail','rate','branches']
  for(const n of list)await trial(n,()=>head(n,mode==='cold'))
 }else if(mode==='rec'){
  for(const n of ['bad-crc','missing-rel','truncated'])await trial(n,async()=>{
   const b=source(n),path=file(n)
   fs.writeFileSync(path,b)
   const r=await storage.open(wc.id,{requestId:id(),workspaceId:'qa',sessionId:'qa',mode:'path',path})
   const q={requestId:id(),workspaceRoot:work,sessionId:'qa',mode:'create'}
   const dst=file('target-'+n),t=await storage.tool('storage.begin',dst,q)
   let code
   try{await storage.tool('storage.commit',dst,{sessionId:q.sessionId,requestId:q.requestId,token:t.token,data:new Uint8Array(b)})}catch(e){code=e.code||e.message}
   return {open:r.code,commit:code,same:sha(bytes(n))===sha(b),exists:fs.existsSync(dst)}
  })
 }else{
  const notes=report.results
  const src=['nav','typed'].includes(doc)?'rich':doc
  fs.writeFileSync(file(doc),source(src))
  if(doc==='base')fs.utimesSync(file(doc),1735689600,1735689600)
  await open(doc);await note('opened')
  if(mode==='save'){
   await key('Home')
   await js('qa.e.commands.setTextSelection(1)')
   for(let i=0;i<18;i++)send('Right')
   for(let i=0;i<12;i++)send('Right',['shift'])
   await sleep(150);assert.deepEqual((await note('selected')).pm,[19,31])
   await wc.insertText('耗时 24 ms。');await sleep(630);await key('Home')
   await js('qa.e.commands.setTextSelection(1)')
   for(let i=0;i<18;i++)send('Right')
   for(let i=0;i<2;i++)send('Right',['shift'])
   await sleep(150);await key('B');assert.deepEqual((await note('beforeSave')).bold,[[19,'耗时']])
   notes.saved=await commit(width===1440?'button':'ctrl');await note('saved')
   for(const k of ['Z','Y'])for(let i=1;i<=2;i++){await key(k);await note('post'+k+i)}
   await sleep(500);await note('final')
   land('repeat',bytes(doc));fs.writeFileSync(file('cross'),source('cross'))
   await open('cross');await note('next')
  }else if(mode==='active'){
   if(['branches','rate'].includes(doc)){
    notes.cell=await js('(()=>{const cell=document.querySelector(".doc-chart-val[data-val=\"0\"][data-ser=\"0\"]");if(!cell)return false;cell.textContent="1.9";window.dispatchEvent(new Event("ai-docs-commit-tables"));return true})()'.replace('val="0"','val=\\"0\\"').replace('ser="0"','ser=\\"0\\"'))
    await note('edited');notes.saved=await commit('ctrl');await note('saved');land(doc,bytes(doc))
   }else{
    if(['typed','nav'].includes(doc)){
     await js('(()=>{const e=qa.e;let pos=1;e.state.doc.descendants((n,p)=>{if(n.isText)pos=p+n.text.length});e.commands.setTextSelection(pos);e.view.focus()})()')
     await note('inTable');await key('Right',[]);await note('right')
     if(await js('qa.e.state.selection.$from.depth>1'))await key('Down',[])
     await note('exit')
     if(doc==='typed'){send('X',[],true);await sleep(130);await note('typed')}
    }
    for(let i=1;i<=2;i++){
     await key('Home')
     await js('qa.e.commands.setTextSelection({from:1,to:1+qa.e.state.doc.firstChild.content.size})')
     await wc.insertText(i===1?'核一 Report':'核二 Report');await sleep(180)
     await note('edit'+i);notes['save'+i]=await commit('ctrl');await note('saved'+i);land(doc+'-'+i,bytes(doc))
    }
   }
  }else{
   await key('Home');await wc.insertText('Local A ');await sleep(120);await note('local')
   const change=()=>{
    const f=file(doc),b=source('external')
    assert.equal(sha(fs.readFileSync(f)),sha(source('base')))
    fs.writeFileSync(f,b);fs.utimesSync(f,1735689600,1735689600)
    const s=fs.statSync(f,{bigint:true});notes.external={sha:sha(fs.readFileSync(f)),ns:String(s.mtimeNs),size:Number(s.size)}
   }
   if(mode.endsWith('Late'))swap=change
   else change()
   notes.attempt=await commit(['autoLate','timer'].includes(mode)?'timer':mode.startsWith('blur')?'blur':'button')
   await note('conflict');await key('End');await wc.insertText('Z');await sleep(150);await note('returned')
   notes.copy=await commit('as');await note('copy')
   if(notes.copy){await key('End');await wc.insertText('K');await sleep(150);notes.continue=await commit('ctrl');await note('continued');land('copy',bytes('copy'))}
   land('base',bytes('base'))
  }
 }
 hidden();save('result',report);clearTimeout(timer);storage.forget(wc.id)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
