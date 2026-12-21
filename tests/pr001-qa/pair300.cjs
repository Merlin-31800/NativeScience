'use strict'
// One authorized ordinary hidden run only. No main entry, no screenshot, no short fixture.
const {app,BrowserWindow,ipcMain,session,clipboard,dialog,shell}=require('electron')
const fs=require('fs'),path=require('path'),crypto=require('crypto'),assert=require('assert/strict'),cp=require('child_process')
const dir=path.resolve(process.argv[2]||''), out=s=>path.join(dir,s), build=out('paired'), arm=path.basename(dir)
const D=path.resolve('.tmp/pr001-single-buffer'),gold=path.resolve('.tmp/pr001-long-load')
const manifest=JSON.parse(fs.readFileSync(path.join(D,'build.json'),'utf8'))
const roots=['1b94b8dbbba4546d01bd9f10babe7c94c5cec7c8dd0b07fe47c32330d0be094d','10b2a9b6943900430ceb34f848ff68b781a4873282566e160dab4e60dc9dbcb8']
const pdfHash='f40985fd9aada811f6a3c1599ef790c554e99a95b508dac8b1e70cc2ee28ecba'
if(!['A','B'].includes(arm)||!/^pair300-[a-f0-9]{10}$/.test(path.basename(path.dirname(dir)))||path.dirname(path.dirname(dir))!==path.resolve('.tmp/pr001-qa')||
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
setTimeout(()=>fail(Error('window deadline')),265000).unref()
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
assert.equal(hash(seal),roots[arm==='A'?0:1])
assert.equal(hash(path.join(D,'build.json')),'3d46f2940f4bc8469525c8a4766773b31aa72942375c87ee5e61df2a8342b0b6')
assert.equal(hash(seal),manifest[arm])
assert.equal(hash(path.join(D,arm,'seal.json')),hash(seal))
const entries=Object.entries(JSON.parse(fs.readFileSync(seal,'utf8')))
assert.equal(entries.length,80)
for(const [name,digest] of entries)assert.equal(hash(bin(name)),digest)
const pdf=path.join(lib,'interference.pdf')
assert.equal(fs.statSync(pdf).size,104707108)
const {expected,images,ink}=require('./pair300-ink.cjs')
assert.equal(expected.pages.length,300)
assert.equal(images.length,300)
let scope,summary,cancelOK=false,firstCancelled=false
const replies=[],workers=[]
const worker=bin('main/paper-worker.js'),layout=bin('main/chunks/layout-DaZFi_XB.js')
const preload=bin('preload/index.mjs'),ipc=bin('probe/ipc.cjs')
const fork=cp.fork
cp.fork=function(file,...args){
 assert.equal(file,worker)
 const wh=hash(file),lh=hash(layout)
 assert.equal(wh,manifest['worker'+arm]);assert.equal(lh,manifest.chunk)
 assert.equal(args[1].env.ELECTRON_RUN_AS_NODE,'1')
 args[1].env={...args[1].env,TEMP:out('app-temp'),TMP:out('app-temp'),TMPDIR:out('app-temp'),USERPROFILE:user,APPDATA:out('app-appData'),LOCALAPPDATA:out('app-appData')}
 const child=fork.call(cp,file,...args),pid=child.pid
 assert(pid&&!active.has(pid));active.add(pid);started++
 workers.push(pid)
 log('fork',{arm,file,pid,worker:wh,layout:lh})
 child.once('message',msg=>{
  const v=msg?.value
  log('reply',{pid,code:msg?.code,pages:v?.pages,sha:v?.sha256,layout:v?.layout,extract:v?.extract})
  assert.deepEqual([v?.pages,v?.sha256,v?.layout,v?.extract],[300,pdfHash,'native7',true])
  replies.push(pid)
 })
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
 assert.equal(hash(ipc),manifest.ipc)
 const Module=require('node:module'),original=Module.prototype._compile
 const port=out('observed.cjs')
 const observed=replace(fs.readFileSync(ipc,'utf8'),'const service = new PaperService({','const service = global.qaService = new PaperService({')
 fs.writeFileSync(port,observed)
 // Scope one read-only observation to the sealed IPC module, restore loader before any dependencies.
 let runtime
 assert(!require.cache[ipc])
 Module.prototype._compile=function(source,name,...args){
   if(name!==ipc)return original.call(this,source,name,...args)
   Module.prototype._compile=original
   assert.equal(sha(source),manifest.ipc)
   runtime=name
   return original.call(this,observed,name,...args)
 }
 let handlers
 try{handlers=require(ipc)}finally{Module.prototype._compile=original}
 const {registerPaperIPC,registerLibraryIpc,LibraryService}=handlers
 assert.equal(runtime,ipc);assert.equal(require.cache[ipc]?.exports,handlers)
 log('binding',{arm,ipc,runtime,loaded:require.cache[ipc].filename,disk:hash(ipc),observed:hash(port),worker,layout,preload,html,asset})
 log('loaded',{dir,pid:process.pid,env:process.versions,sha:pdfHash,prev,after:[hash(main),hash(asset),hash(port)],seal:hash(seal),preload:hash(preload),worker:hash(worker),layout:hash(layout)})
 const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,width:1280,height:860,useContentSize:true,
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
   if(op){rev++;inflight++;log('begin',{op,id:r.requestId,target:r.target,mode:r.mode,page:r.page0})}
   try{
    const a=await fn(e,r)
    if(op){
     const status=a.ok?'ok':a.error?.code
     calls.push({op,status,scale:r.scale})
     if(op==='open'&&a.ok){
       const {handle,generation,revision}=a.result
       assert.equal(a.result.layout,'native7');assert.equal(a.result.pages,300);assert.equal(a.result.sha256,pdfHash);opened++;scope={handle,generation,revision}
     }
     if(op==='ask'&&status==='CANCELLED')firstCancelled=true
     if(op==='ask'&&a.ok)summary=a.result
     if(op==='cancel'){cancelOK=!!a.result?.cancelled;log('cancelResult',{cancelOK,target:r.target})}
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
 const entry='[data-testid="library-entry-interference.pdf"]'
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
  assert(s.clear,'document active at idle anchor')
  mark('idle'+round,anchor.utc);log('anchor',{anchor,s,roles:roles()})
  for(const ms of [26000,27000,28000,29000,30000]){
    await pause(anchor.utc+ms)
    const check=await state()
    log('check',{target:anchor.utc+ms,check,roles:roles()});assert(check.clear&&check.rev===s.rev,'residual activity')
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
 assert.deepEqual(screen,[1280,860,1])
 assert.equal(app.getGPUFeatureStatus().gpu_compositing,'enabled')
 assert(await js("!!window.electronAPI?.paperReader"))
 const save=(name,value)=>fs.writeFileSync(out(name+'.json'),JSON.stringify(value,null,2))
 const browser=(fn,...args)=>js('('+fn.toString()+')(...'+JSON.stringify(args)+')')
 const poll=async(fn,ms,tag)=>{
   const begin=mono()
   for(;;){if(await fn())return;if(mono()-begin>ms)throw Error('timeout:'+tag);await delay(20)}
 }
 const quiet=()=>poll(()=>!inflight&&!global.qaService.tasks.size,6000,'pending')
 const invoke=(op,d)=>js('window.electronAPI.paperReader.invoke('+JSON.stringify({...scope,op,...d,requestId:crypto.randomUUID(),version:1})+')')
 const loaded=n=>poll(()=>browser(n=>!!$('[data-page="'+n+'"] img')?.naturalWidth,n),24000,'page '+n)
 const show=async n=>{
   await loaded(n)
   await delay(650);await quiet()
   const v=await browser(n=>{
    const img=$('[data-page="'+n+'"] img'),rect=img.getBoundingClientRect()
    const cv=document.createElement('canvas')
    const w=cv.width=img.naturalWidth,h=cv.height=img.naturalHeight,c=cv.getContext('2d')
    c.drawImage(img,0,0)
    const pix=c.getImageData(0,0,w,h).data;let ink=0,color=0
    for(let j=0;j<pix.length;j+=4){if(pix[j]<150)ink++;if(Math.abs(pix[j]-pix[j+2])>30)color++}
    cv.width=cv.height=0
    return {w,h,ink,color,visible:rect.top<innerHeight&&rect.bottom>90}
   },n)
   log('visible',{n,v})
   assert(v.visible&&v.ink>1000&&v.color>5000,'image '+n)
   return v
 }
 log('prepare',{seconds:60})
 await delay(60000)
 await idle()
 round=1
 safety()
 assert(await js("!!$('"+entry+"') && !$('.pr-root')"))
 log('activate')
 await js("window.timings=[];window.tick=(...x)=>timings.push([performance.now(),...x]);$('"+entry+"').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));true")
 await loaded(0)
 log('firstImage')
 assert(await js("$('.pr-bar').innerText.includes('/ 300')"))
 const pages=[]
 for(const n of [0,149,299]){
   if(n)await browser(n=>$('nav button[aria-label="第 '+(n+1)+' 页"]').click(),n)
   const view=await show(n)
   const r=await invoke('getPage',{page0:n,scale:1,rotation:0})
   assert(r.ok,JSON.stringify(r.error))
   const pg=r.result, pixels=ink(Buffer.from(pg.png),n+1)
   const page={n,view,pixels,hits:[]}
   pages.push(page);save('pages',pages)
   assert(pixels.same&&pixels.image===images[n]&&pixels.counts.every(x=>x>3)&&pixels.grid.every(x=>x>0),'pixels '+n)
   const target=expected.pages[n]
   for(const t of [...target.lines,...target.cells]){
     const h=await invoke('hit',{page0:n,u:(t.x+4)/600,v:(t.y+4)/800})
     const b=pg.blocks.find(b=>b.blockId===h.result?.blockId)
     const val={text:t.text,got:b?.text,box:!!t.box,row:b?.cell?.row,col:b?.cell?.col,x:t.x+4,y:t.y+4}
     page.hits.push(val)
     assert.deepEqual(t.box?[val.got,val.row,val.col]:val.got,t.box?[t.text,t.row,t.col]:t.text)
   }
   assert.equal(page.hits.length,26)
   save('pages',pages)
   if(!n){
    await js("$('.pr-scroll').scrollBy(0,870);true")
    await loaded(1);await delay(650);await quiet()
    assert(await js("(()=>{const r=$('[data-page=\"1\"] img').getBoundingClientRect();return r.top<innerHeight&&r.bottom>90})()"))
    log('scroll')
   }
 }
 safety()
 await quiet()
 const read=()=>js("btn('整篇速读').click();true")
 log('firstRead',{started})
 const sourcePID=workers.at(-1)
 await read()
 let progress
 await poll(async()=>{
  progress=await js("Number($('.pr-root').innerText.match(/已读\\s+(\\d+)\\s*\\/\\s*300/)?.[1]||0)")
  return progress>=12
 },16000,'progress')
 assert(progress<300)
 log('cancelClick',{progress,sourcePID})
 await js("btn('取消').click();true")
 await wait("$('.pr-toast')?.innerText.includes('已取消')")
 log('feedback')
 await poll(()=>firstCancelled&&cancelOK&&!active.size,4000,'cancel or worker exit')
 assert(!summary)
 await delay(250)
 await quiet()
 const beforeRetry=started
 log('retry',{beforeRetry,active:[...active]})
 await read()
 await poll(()=>!!summary,65000,'summary')
 log('answer',{started})
 save('summary',summary)
 assert.equal(started,beforeRetry+1)
 assert.notEqual(workers.at(-1),sourcePID)
 assert.deepEqual(workers,replies)
 assert.equal(summary.complete,false)
 assert.equal(summary.coverage.length,300)
 summary.coverage.forEach((c,i)=>{
  assert.equal(c.page0,i);assert.equal(c.read.length,26);assert.equal(new Set(c.read).size,26)
  assert.equal(c.pending.length,1);assert.equal(c.reason,'visual')
 })
 assert.equal(summary.facts.length,8);assert.equal(summary.citations.length,8)
 summary.facts.forEach((f,i)=>{
  const {number,snapshot:v}=summary.citations[i]
  assert.deepEqual(f.references,[i+1]);assert.equal(number,i+1);assert.equal(f.text,expected.pages[i].marker)
  assert.equal(v.raw,f.text);assert.equal(v.joined,f.text);assert.equal(v.layout,'native7');assert.equal(v.sha256,pdfHash)
  assert.equal(v.parts.length,1);assert.equal(v.parts[0].page0,i)
  assert(summary.coverage[i].read.includes(v.parts[0].blockId))
 })
 await wait("document.querySelectorAll('.pr-ref').length===8")
 const nums=await js("Array.from(document.querySelectorAll('.pr-ref'),x=>x.textContent)")
 assert.equal(nums.join(','),'1,2,3,4,5,6,7,8')
 log('validated',{nums,revision:scope.revision})
 await delay(300)
 log('closeClick')
 const removal=await js("new Promise(resolve=>{const obs=new MutationObserver(()=>{if(!$('.pr-root')){const t=Date.now();obs.disconnect();resolve(t)}});obs.observe(document.body,{childList:true,subtree:true});$('.pr-root header button').click()})")
 mark('root1',removal)
 log('root',{removal})
 await idle()
 safety()
 assert.equal(opened,1);assert.equal(closed,1);assert.equal(started,exited)
 const errors=calls.filter(x=>x.status!=='ok')
 assert.equal(errors.filter(x=>x.op==='ask'&&x.status==='CANCELLED').length,1)
 assert(errors.every(x=>['getPage','ask'].includes(x.op)&&x.status==='CANCELLED'))
 log('done',{opened,closed,started,exited,denied,workers,errors,arm})
 app.exit(0)
}
app.whenReady().then(run).catch(fail)
