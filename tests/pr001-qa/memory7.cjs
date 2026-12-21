'use strict'
// One authorized ordinary hidden run only. No main entry, no screenshot, no short fixture.
const {app,BrowserWindow,ipcMain,session,clipboard,dialog,shell}=require('electron')
const fs=require('fs'),path=require('path'),crypto=require('crypto'),assert=require('assert/strict'),cp=require('child_process')
const dir=path.resolve(process.argv[2]||''), out=s=>path.join(dir,s), build=out('paired')
if(!/^mem7-[a-f0-9]{10}$/.test(path.basename(dir))||path.dirname(dir)!==path.resolve('.tmp/pr001-qa')||
 process.argv.length!==3||process.env.QA_MEM7_ROOT!==dir||!fs.existsSync(out('approved.json'))||fs.existsSync(out('user'))||process.env.ELECTRON_RUN_AS_NODE){app.exit(3);return}
const sha=b=>crypto.createHash('sha256').update(b).digest('hex'),hash=f=>sha(fs.readFileSync(f))
const user=out('user'),lib=out('library'),bin=s=>path.join(build,s),mono=()=>performance.now()
const utc=()=>Date.now(),stamp=()=>({utc:utc(),t:mono()})
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
let round=0,rev=0,inflight=0,opened=0,closed=0,started=0,exited=0,denied=0
const active=new Set(), calls=[]
const log=(name,fields={})=>fs.appendFileSync(out('events.jsonl'),JSON.stringify({name,round,...stamp(),...fields})+'\n')
const fail=e=>{try{log('failed',{error:String(e),stack:e?.stack?.split('\n').slice(0,4)})}finally{app.exit(1)}}
process.on('uncaughtException',fail)
process.on('unhandledRejection',fail)
setTimeout(()=>fail(Error('window deadline')),690000).unref()
for(const key of ['userData','sessionData','appData','crashDumps','logs','temp']){
 const folder=key==='userData'?user:out('app-'+key)
 fs.mkdirSync(folder)
 app.setPath(key,folder)
}
for(const flag of ['disable-background-networking','disable-renderer-backgrounding','disable-backgrounding-occluded-windows','disable-component-update','no-first-run','disable-breakpad'])app.commandLine.appendSwitch(flag)
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
app.commandLine.appendSwitch('force-device-scale-factor','1')
const block=()=>{denied++;throw Error('prohibited call')}
for(const key of ['writeText','write','writeHTML','writeImage','read','readText','clear'])clipboard[key]=block
for(const key of ['showOpenDialog','showSaveDialog','showMessageBox','showErrorBox'])dialog[key]=block
for(const key of ['openExternal','openPath','showItemInFolder'])shell[key]=block
require('node:net').Socket.prototype.connect=block
global.fetch=block
app.on('child-process-gone',(_,d)=>log('gone',d))
app.on('web-contents-created',(_,c)=>{
 c.setWindowOpenHandler(()=>({action:'deny'}))
 c.on('will-navigate',e=>e.preventDefault())
 c.on('will-attach-webview',e=>e.preventDefault())
 c.on('render-process-gone',(_,d)=>fail(Error('renderer '+d.reason)))
})
const seal=bin('seal.json')
assert.equal(hash(seal),'1b94b8dbbba4546d01bd9f10babe7c94c5cec7c8dd0b07fe47c32330d0be094d')
const entries=Object.entries(JSON.parse(fs.readFileSync(seal,'utf8')))
assert.equal(entries.length,80)
for(const [name,digest] of entries)assert.equal(hash(bin(name)),digest)
const pdf=path.join(lib,'long.pdf'),pdfHash=hash(pdf)
assert.equal(pdfHash,'c43920698bcb3b2cdf8fbb538f1b3525a9771f2d2fc80c9983a3a5927103d2de')
const worker=bin('main/paper-worker.js'),layout=bin('main/chunks/layout-DaZFi_XB.js')
const preload=bin('preload/index.mjs'),ipc=bin('probe/ipc.cjs')
const fork=cp.fork
cp.fork=function(file,...args){
 assert.equal(file,worker)
 const child=fork.call(cp,file,...args),pid=child.pid
 assert(pid&&!active.has(pid));active.add(pid);started++
 log('fork',{file,pid,worker:hash(file),layout:hash(layout)})
 child.once('exit',(code,signal)=>{active.delete(pid);exited++;log('exit',{pid,code,signal})})
 return child
}
const replace=(code,from,to)=>{assert.equal(code.split(from).length,2,from);return code.replace(from,to)}
const mark=(name,ms)=>{const tmp=out(name+'.tmp');fs.writeFileSync(tmp,String(ms));fs.renameSync(tmp,out(name+'.at'))}
async function run(){
 const sess=session.defaultSession
 sess.setPermissionRequestHandler((wc,p,cb)=>cb(false))
 sess.setPermissionCheckHandler(()=>false)
 sess.webRequest.onBeforeRequest((d,cb)=>{
   const cancel=!/^(file|data|blob|devtools):/.test(d.url)
   if(cancel)denied++
   cb({cancel})
 })
 const renderer=out('instrumented'),html=path.join(renderer,'index.html')
 fs.cpSync(bin('renderer'),renderer,{recursive:true})
 const main=path.join(renderer,fs.readFileSync(html,'utf8').match(/src="([^"]+\.js)"/)[1])
 const asset=path.join(renderer,'assets','Reader-CnC4NuYl.js')
 const prev=[hash(main),hash(asset),hash(ipc)]
 fs.writeFileSync(main,replace(fs.readFileSync(main,'utf8'),'jsxRuntimeExports.jsx(App, {})','jsxRuntimeExports.jsx(LibraryView, {onBackToChat:()=>{}})'))
 let ui=require(out('instrument.cjs'))(fs.readFileSync(asset,'utf8'),()=>false)
 for(const [from,to] of [
 ['this.unsubscribe = api.onProgress','window.mon.clients++;window.mon.refs.push(new WeakRef(this));this.unsubscribe = api.onProgress'],
 ['this.unsubscribe();','window.mon.clients--;this.unsubscribe();'],
 ['this.active.set(requestId,','window.mon.active++;this.active.set(requestId,'],
 ['this.active.delete(requestId);','window.mon.active--;this.active.delete(requestId);'],
 ['const { page, url } = tile;', 'reactExports.useLayoutEffect(()=>{window.paintCount=(window.paintCount||0)+1});const { page, url } = tile;']
 ])ui=replace(ui,from,to)
 assert.equal(ui.split('const { page, url } = tile;').length,2)
 // Parse the isolated ES module without executing it before accepting any observation.
 require('acorn').parse(ui,{sourceType:'module',ecmaVersion:'latest'})
 fs.writeFileSync(asset,ui)
 const port=out('observed.cjs')
 fs.writeFileSync(port,replace(fs.readFileSync(ipc,'utf8'),'const service = new PaperService({','const service = global.qaService = new PaperService({'))
 const {registerPaperIPC,registerLibraryIpc,LibraryService}=require(port)
 log('loaded',{dir,pid:process.pid,env:process.versions,sha:pdfHash,prev,after:[hash(main),hash(asset),hash(port)],seal:hash(seal),preload:hash(preload),worker:hash(worker),layout:hash(layout)})
 const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,width:1440,height:930,useContentSize:true,
    webPreferences:{preload,contextIsolation:true,sandbox:false,offscreen:false,backgroundThrottling:false}})
 win.show=win.showInactive=win.focus=block
 for(const ev of ['show','focus'])win.on(ev,()=>fail(Error(ev)))
 const wc=win.webContents
 wc.on('preload-error',(_,p,e)=>fail(e))
 wc.on('console-message',(_,level,msg)=>{if(level>=3)log('consoleError',{msg:String(msg).slice(0,200)})})
 wc.on('did-fail-load',(_,code)=>log('loadError',{code}))
 const library=new LibraryService({rootDir:lib})
 const handle=ipcMain.handle.bind(ipcMain)
 ipcMain.handle=(channel,fn)=>handle(channel,async(e,r)=>{
   const op=r?.op
   if(op){rev++;inflight++}
   try{
    const a=await fn(e,r)
    if(op){
     const status=a.ok?'ok':a.error?.code
     calls.push({op,status,scale:r.scale})
     if(op==='open'&&a.ok){assert.equal(a.result.layout,'native7');assert.equal(a.result.pages,30);assert.equal(a.result.sha256,pdfHash);opened++}
     if(op==='close'&&a.ok)closed++
     log('ipc',{op,status,scale:r.scale,id:r.requestId,page:r.page0,sha:a.result?.sha256,pages:a.result?.pages,layout:a.result?.layout})
    }
    return a
   }finally{if(op)inflight--}
 })
 registerLibraryIpc(()=>win,library)
 registerPaperIPC(()=>win,()=>'fixture',html,{library,worker})
 const js=s=>wc.executeJavaScript(s)
 const wait=async s=>{for(let i=0;i<180;i++){if(await js('Boolean('+s+')'))return;await delay(40)}
  log('timeout',{selector:s,root:await js("!!$('.pr-root')"),opened,started,inflight});throw Error(s)}
 const safety=()=>{assert(!denied&&!win.isVisible()&&!win.isFocused()&&!wc.isOffscreen()&&BrowserWindow.getAllWindows().length===1)}
 const entry='[data-testid="library-entry-long.pdf"]'
 const state=async()=>{
  safety()
  const res=await js('readCounters()')
  const svc=global.qaService, {active:running,waiting}=svc.queue.stats
  const stats={sessions:svc.sessions.size,tasks:svc.tasks.size,cache:[...svc.sessions.values()].reduce((n,x)=>n+x.cache.size,0),running,waiting,inflight,workers:active.size,clients:res.clients,requests:res.active,sheets:res.sheets}
  return {stats,res,rev,started,exited,clear:Object.values(stats).every(x=>x===0)&&await js('!!$(\''+entry+'\')')}
 }
 const roles=()=>app.getAppMetrics().map(m=>({pid:m.pid,type:m.type,service:m.serviceName,created:m.creationTime}))
 const pause=async until=>{while(utc()<until)await delay(Math.max(1,until-utc()))}
 async function idle(){
  let s=await state()
  for(let i=0;i<40&&!s.clear;i++){await delay(25);s=await state()}
  const anchor=stamp()
  mark('idle'+round,anchor.utc);log('anchor',{anchor,s,roles:roles()})
  for(const ms of [26000,27000,28000,29000,30000]){
    await pause(anchor.utc+ms)
    const check=await state()
    log('check',{target:anchor.utc+ms,check,roles:roles()})
  }
  await pause(anchor.utc+30100)
  log('endIdle',{s:await state(),roles:roles()})
 }
 await win.loadFile(html)
 await js("window.$=s=>document.querySelector(s);window.btn=t=>[...document.querySelectorAll('.pr-root button')].find(e=>e.innerText===t);true")
 await js('('+require(out('observe.cjs')).toString()+')()')
 await wait("$('"+entry+"')")
 const screen=await js('[innerWidth,innerHeight,devicePixelRatio]')
 log('setup',{screen,roles:roles(),gpu:app.getGPUFeatureStatus(),hidden:!win.isVisible(),off:wc.isOffscreen()})
 assert.deepEqual(screen,[1440,930,1])
 await idle()
 for(round=1;round<=20;round++){
  safety();calls.length=0
  assert(await js("!!window.electronAPI?.paperReader && !!$('"+entry+"') && !$('.pr-root')"))
  log('activate')
  await js("window.timings=[];window.tick=(...x)=>timings.push([performance.now(),...x]);$('"+entry+"').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));true")
  await wait("$('.pr-sheet img')?.naturalWidth")
  await delay(150)
  await js("$('.pr-hit').click()")
  await wait("$('.pr-preview')")
  const preview=await js("$('.pr-preview pre')?.textContent")
  await js("btn('放入 Chat').click()")
  await wait("$('.pr-compose pre')")
  const attach=await js("$('.pr-compose pre').textContent")
  await js("btn('发送').click()")
  await wait("$('.pr-ref')")
  const answer=await js("$('.pr-ref').textContent")
  const removal=await js("new Promise(resolve=>{const obs=new MutationObserver(()=>{if(!$('.pr-root')){const t=Date.now();obs.disconnect();resolve(t)}});obs.observe(document.body,{childList:true,subtree:true});$('.pr-root header button').click()})")
  mark('root'+round,removal)
  log('root',{removal,preview,attach,answer})
  await idle()
  log('complete',{calls,opened,closed,started,exited})
 }
 safety()
 log('done',{opened,closed,started,exited,denied})
 app.exit(0)
}
app.whenReady().then(run).catch(fail)
