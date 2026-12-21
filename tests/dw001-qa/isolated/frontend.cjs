'use strict'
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
 const open=(name,ms=0)=>{
  const b=fs.readFileSync(p.join(root,name+'.docx'))
  report.loads.push({name,sha:sha(b),ms,time:Date.now()})
  return js('fixture.open(...'+JSON.stringify([name+'.docx',b.toString('base64'),sha(b),ms])+')')
 }
 const state=()=>js('('+function(){
  const a=window.__aidocs,e=a.editor,s=e.state.selection,anchors=[...document.querySelectorAll('.ai-queue-anchor')]
  const pos=(n,o)=>e.view.posAtDOM(n,o)
  return {file:a.getFilePath()?.split('/').at(-1),text:e.getText(),dirty:fixture.dirty(),editable:e.isEditable,blocks:e.state.doc.childCount,selection:[s.anchor,s.head],selected:e.state.doc.textBetween(s.from,s.to),anchors:anchors.map(n=>[pos(n,0),pos(n,n.childNodes.length),n.textContent]),focus:document.activeElement.className,ready:a.isReady(),mode:document.querySelector('.ribbon-mode-text')?.innerText,status:a.getStatus?.(),paper:document.querySelector('.doc-page')?.getBoundingClientRect().toJSON(),view:[innerWidth,innerHeight,devicePixelRatio,navigator.language,matchMedia('(prefers-color-scheme: dark)').matches],time:Date.now()}
 }+')()')
 async function shot(name){
  hidden()
  const s=await state(),buf=(await wc.capturePage(undefined,{stayHidden:true})).toPNG(),after=await state()
  assert.deepEqual(s.view,[width,height,1,'zh-CN',false])
  fs.writeFileSync(p.join(root,name+'.png'),buf)
  report.shots[name]={s,sha:sha(buf),stable:s.blocks===after.blocks&&s.dirty===after.dirty&&s.text===after.text}
  save('partial',report)
  return s
 }
 async function click(sel){
  const detail=await js('('+function(sel){
   const b=document.querySelector(sel)
   if(!b||b.disabled)return null
   const r=b.getBoundingClientRect(),center=b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
   const text=b.innerText;b.click();return {text,center,rect:r.toJSON()}
  }+')('+JSON.stringify(sel)+')')
  log('click',{sel,detail});assert(detail,sel);await sleep(180)
 }
 const mode='.ribbon-mode-cluster > .mode-menu-wrap'
 async function switchMode(n){await click(mode+' > button');await click(mode+' .mode-menu button:nth-child('+n+')')}
 assert.equal(await open('repeat'),'ready')
 await js('document.fonts.ready.then(()=>true)');await sleep(400);await shot('R')
 await switchMode(3);await shot('view')
 await js('__aidocs.editor.view.focus()');await wc.insertText('VIEW_BLOCK');await sleep(200);await shot('attempt')
 await click('.read-exit');await switchMode(1)
 for(const [label,from,to] of [['forward',19,31],['reverse',31,19]]){
  if(label==='reverse'){
   report.clear=await open('cross');await sleep(180);await shot('clear')
   assert.equal(await open('repeat'),'ready');await sleep(280)
  }
  await js('__aidocs.editor.view.focus();__aidocs.editor.commands.setTextSelection({from:'+from+',to:'+to+'})')
  await sleep(300);await shot(label)
  await click('.ai-ask-trigger');await click('.ai-ask-chip');await shot(label+'Ask')
  await click('.ai-ask-confirm');await shot(label+'Queue')
 }
 report.h=await open('blocks-192');await sleep(450);await shot('H')
 report.j=await open('blocks-193')
 const begin=Date.now()
 let first=true
 while(Date.now()-begin<9000){
  const s=await state()
  report.timeline.push([s.time,s.blocks,s.editable,s.dirty,s.ready])
  if(first){first=false;await shot('Jfirst')}
  if(s.blocks===193&&s.editable)break
  await sleep(55)
 }
 await sleep(900);await shot('Jend')
 report.returnR=await open('repeat')
 if(report.returnR==='ready'){
  await sleep(350)
  const late=open('cross',850);await sleep(120)
  await js('__aidocs.editor.view.focus()');await wc.insertText('合成迟到')
  await sleep(120);await shot('pending');report.late=await late
  await sleep(350);await shot('retained')
 }
 report.fixture=await js('({errors:fixture.errors,calls:fixture.calls})')
 hidden();save('result',report);clearTimeout(timer)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
