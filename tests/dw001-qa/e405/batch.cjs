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
if(kind==='wr6'){
 const src=fs.readFileSync(p.join(root,'story.docx')).toString('base64')
 report.parsed=await ev("q.story('"+src+"')")
 await snap('before-all',true)
 report.rows=await ev("document.querySelectorAll('.reviewing-item').length")
 assert.equal(report.rows,2)
 report.stories=await ev("q.rc.storyRevisions()")
 assert.equal(report.stories.length,1)
 assert.equal(report.stories[0].story.record.id,'2')
 report.duplicate=await ev("q.duplicate()")
 assert.deepEqual(report.duplicate,report.stories)
 assert(await ev("document.querySelector('.dw-revision-summary').innerText.includes('正文 1 · 其他区域 1')"))
 assert.equal(await ev("document.querySelectorAll('.dw-revision').length"),2)
 await click('.dw-revision + .dw-revision button:last-child')
 report.first=await ev("q.batches[0]")
 assert.equal(report.first.targets.stories.length,1)
 assert.equal(report.first.targets.body.length,0)
 assert.equal(report.first.targets.stories[0].story.record.id,'2')
 await click('.ai-revision-bar .ai-queue-send')
 report.second=await ev("q.batches[1]")
 assert.equal(report.second.targets.stories.length,1)
 assert.equal(report.second.targets.body.length,1)
 assert(report.second.targets.all)
 assert(report.second.turnId)
 assert.equal(await ev("q.e.state.doc.textContent"),'正文插入')

 const all='.ai-revision-bar .ai-queue-send'
 report.interleave=[]
 for(const reason of ['ref','revoke','list','side','locked']){
  await reset();await ev("q.story('"+src+"')");await sleep(210)
  await ev("q.count=0;q.e.on('transaction',({transaction:t})=>{if(t.docChanged)q.count++});true")
  const point=await js("(()=>{const a=document.querySelector('.ai-revision-bar .ai-queue-send'),r=a.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,ok:!a.disabled&&a.contains(document.elementFromPoint(x,y))}})()")
  assert(point.ok)
  const mouse=type=>cmd('Input.dispatchMouseEvent',{type,x:point.x,y:point.y,button:'left',clickCount:1,buttons:type==='mousePressed'?1:0})
  const before=await ev("JSON.stringify(q.e.getJSON())")
  await mouse('mousePressed')
  await ev(({ref:"q.ctx.ref={...q.ctx.ref,docId:'other'}",revoke:"q.ctx.grantId='withdrawn'",list:"q.rc.storyRevisions=()=>[]",side:"q.ctx.ref.sideRevision++",locked:"q.ctx.locked=true"})[reason]+";true")
  await mouse('mouseReleased');await sleep(130)
  const row=await snap(reason)
  report.interleave.push([reason,await ev("q.batches.length"),await ev("q.count"),before===await ev("JSON.stringify(q.e.getJSON())"),row.log.filter(e=>e[0]==='click')])
 }
 await reset();await ev("q.story('"+src+"')");await sleep(200)
 await ev('q.ctx.applyRevisionBatch=undefined;q.refresh();true')
 await snap('readonly',true)
 assert(await ev("document.querySelector('.ai-revision-bar .ai-queue-send').disabled"))
 await reset();await ev("q.story('"+src+"')");await sleep(200)
 await click('.dw-revision button:last-child')
 report.body=await ev('q.batches')
 await snap('body',true)
 report.ok=true
 }
 }
 await run()

 report.events=await js('qaEvents')
 hidden();save('result',report);clearTimeout(timer)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
