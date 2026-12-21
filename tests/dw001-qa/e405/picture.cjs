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
 const fence=async()=>js(`(()=>{Object.defineProperty(navigator,'clipboard',{value:undefined});window.qaEvents=[];for(const t of ['copy','cut','paste','keydown','keypress','focusin','click'])document.addEventListener(t,e=>{if(e.isTrusted&&['copy','cut','paste'].includes(t)){e.preventDefault();e.stopImmediatePropagation()}qaEvents.push([t,e.key,e.isTrusted,e.target.className?.toString()?.slice(0,80)])},true)})()`)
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
 const row=await js("({...q.snap(),requests:q.calls,pmJSON:q.e.getJSON(),hasTrigger:!!document.querySelector('.ai-ask-trigger'),pop:!!document.querySelector('.ai-ask-pop'),items:[...document.querySelectorAll('.reviewing-item,.dw-revision')].map(e=>e.innerText),storyNow:q.rc?.storyRevisions?.(),allChanges:q.n,log:qaEvents.splice(0)})")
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

 await pick();await click('.ai-entry')
 await ev(`(async()=>{
 const dt=new DataTransfer(),c=document.createElement('canvas'),ctx=c.getContext('2d')
 c.width=c.height=56
 for(const name of ['navy','orange']){
   ctx.fillStyle=name;ctx.fillRect(0,0,56,56)
   dt.items.add(new File([await new Promise(r=>c.toBlob(r))],name+'-qa.png',{type:'image/png'}))
 }
 dt.setData('text/plain','PRIVATE-QA-BLOCKED')
 document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}))
 })()`)
 const inspect=async label=>{
 await delay(185)
 const images=await ev(`Array.from(document.querySelectorAll('.ai-attachment-thumb img')).map(i=>{const c=document.createElement('canvas'),ctx=c.getContext('2d');ctx.drawImage(i,0,0);return [i.alt,...ctx.getImageData(0,0,1,1).data]})`)
 const info=await ev("(()=>{const e=document.querySelector('.dw-writing-start'),r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,disabled:e.disabled}})()")
 report.timeline.push([label,images,info])
 if(images.length){
  assert(info.disabled)
  for(const type of ['mousePressed','mouseReleased'])await cmd('Input.dispatchMouseEvent',{type,x:info.x,y:info.y,button:'left',clickCount:1})
  await ev("document.querySelector('textarea').focus()")
  await key('Enter')
  await cmd('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,modifiers:2})
  await cmd('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,modifiers:2})
 }
 const row=await snap(label,true);assert(!row.calls.length);assert(!await ev("!!document.querySelector('dialog[open]')"));return images
 }
 assert.deepEqual(await inspect('two'),[['navy-qa.png',0,0,128,255],['orange-qa.png',255,165,0,255]])
 await click('.ai-attachment-thumb-remove');assert.deepEqual(await inspect('one'),[['orange-qa.png',255,165,0,255]])
 await click('.ai-attachment-thumb-remove');assert.deepEqual(await inspect('clear'),[])
 await click('.dw-writing-start');assert.equal((await snap('confirm',true)).calls.length,0);await send()
 const done=await snap('sent',true)
 assert.deepEqual(done.calls,['authorize','generate']);assert.equal(done.queue.length,0)
 for(const [,v] of done.requests){assert.equal(v.instruction.trim(),'润色');assert(!/\.png|PRIVATE-QA|image|attachment|blob:|media|file:|path/i.test(JSON.stringify(v)))}
 report.ok=true
 }
 await run()

 report.events=await js('qaEvents')
 hidden();save('result',report);clearTimeout(timer)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
