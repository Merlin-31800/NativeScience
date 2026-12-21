'use strict'
const {app,BrowserWindow,session,dialog,shell,clipboard,ipcMain,utilityProcess,net}=require('electron')
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict'),hash=x=>require('node:crypto').createHash('sha256').update(x).digest('hex')
const root=process.env.PR_ROOT
let log=(event,data)=>fs.appendFileSync(p.join(root,'fatal.jsonl'),JSON.stringify({event,...data})+'\n')
const fail=e=>{try{log('fail',{error:String(e.stack||e).replaceAll(root,'<run>').slice(0,1100)})}finally{app.exit(2)}}
process.on('uncaughtException',fail)
process.on('unhandledRejection',fail)
function block(obj,k){
 if(typeof obj[k]!=='function')return
 const fn=()=>{log('blocked',{what:k});throw Error('blocked '+k)}
 Object.defineProperty(obj,k,{value:fn,configurable:false})
 assert.equal(obj[k],fn)
}
try{
 for(const k of ['showErrorBox','showMessageBoxSync','showOpenDialogSync','showSaveDialogSync','showCertificateTrustDialog'])block(dialog,k)
 for(const k of ['openExternal','openPath','showItemInFolder','trashItem','beep'])block(shell,k)
 for(const k of ['read','readText','readImage','write','writeText','writeImage','clear'])block(clipboard,k)
 for(const k of ['fetch','request','resolveHost'])block(net,k)
 for(const k of ['focus','show','relaunch'])block(app,k)
 let first=fs.readFileSync(p.join(root,'variant.txt'),'utf8')==='multi'
 dialog.showOpenDialog=async(w,opts)=>{
  if(opts?.properties?.includes('openDirectory')){log('workspacePicker');return {canceled:false,filePaths:[p.join(root,'workspace')]}}
  assert.equal(w,BrowserWindow.getAllWindows()[0]);assert.equal(opts.filters[0].extensions[0],'docx')
  const filePath=p.join(root,'workspace',process.env.QA_DOC);first=false
  log('picker',{file:p.basename(filePath)});return {canceled:false,filePaths:[filePath]}
 }
 dialog.showMessageBox=async(w,o)=>{
  assert.equal(w,BrowserWindow.getAllWindows()[0])
  assert.equal(o.message,'文档尚未保存');assert.equal(o.cancelId,1);assert.equal(o.buttons[1],'返回编辑')
  log('unsaved',{cancel:true});return {response:1,checkboxChecked:false}
 }
 ipcMain.on('docs:close-check-result',(_,v)=>log('dirtyCheck',{dirty:v?.dirty}))
 block(dialog,'showSaveDialog')
 log=require('./guard.cjs').log
 assert(!app.isReady())
 assert(!process.env.NEXUS_CONTROL_ORIGIN&&!process.env.ELECTRON_RENDERER_URL)
 app.disableHardwareAcceleration()
 require('electron').nativeTheme.themeSource='light'
 ipcMain.on('docs:mcp-result',(_,x)=>log('mcp-result',{transport:x.requestId,ok:x.ok,mutated:x.result?.mutated,error:x.error,output:x.result?.output,ms:performance.now()}))
 for(const [k,s] of Object.entries({appData:'roaming',userData:'profile',sessionData:'session',home:'home',temp:'tmp',crashDumps:'dumps',desktop:'home',documents:'home',downloads:'home',pictures:'home',videos:'home',music:'home'})){
  app.setPath(k,p.join(root,s));assert.equal(app.getPath(k),p.join(root,s))
 }
 app.setAppLogsPath(p.join(root,'logs'))
 log('boot',{electron:process.versions.electron,node:process.versions.node,chrome:process.versions.chrome,paths:Object.fromEntries(['userData','sessionData','home','temp','crashDumps','logs'].map(k=>[k,p.relative(root,app.getPath(k))]))})
 const fork=utilityProcess.fork.bind(utilityProcess)
 utilityProcess.fork=(file,...args)=>{
  assert.equal(file,p.join(__dirname,'main','agent-host.js'))
  const child=fork(file,...args)
  child.on('spawn',()=>log('utility',{pidChild:child.pid}))
  child.on('exit',code=>log('utilityExit',{code}))
  return child
 }
 const trace=[],out=(kind,data)=>{trace.push({kind,...data});log(kind,data)}
 const handle=ipcMain.handle.bind(ipcMain)
 let win,count=0
 ipcMain.handle=(channel,fn)=>handle(channel,async(event,...args)=>{
  const a=args[0]||{},row={channel,main:!!win&&event.sender===win.webContents&&event.senderFrame===event.sender.mainFrame}
  if(channel.startsWith('docs:')){
   assert(row.main)
   row.file=typeof a==='string'?p.basename(a):undefined
   row.auto=args[2]===true
   row.bytes=args[1] instanceof ArrayBuffer?args[1].byteLength:undefined
   log('invoke',row)
  }
  if(channel==='agent:send-message')log('sent',{argc:args.length,sid:args[2],anchor:[args[6]?.anchor?.from,args[6]?.anchor?.to]})
  if(channel.startsWith('docs:'))Object.assign(row,{action:a.action,requestId:a.requestId,toolCallId:a.toolCallId,runId:a.runId,sessionId:a.sessionId})
  try{
   const ret=await fn(event,...args),x=ret?.result
   row.ok=ret?.ok!==false
   if(channel.startsWith('docs:')){row.code=ret?.code;row.disk=ret?.hash;row.result=!!ret}
   out('ipc',row);return ret
  }catch(e){out('ipc',{...row,ok:false,error:String(e).replaceAll(root,'<run>').slice(0,180)});throw e}
 })
 const guarded=new WeakSet()
 function protect(ses){
  if(guarded.has(ses))return
  guarded.add(ses)
  ses.setPermissionRequestHandler((w,t,cb)=>cb(false))
  ses.setPermissionCheckHandler(()=>false)
  ses.on('will-download',e=>e.preventDefault())
  ses.webRequest.onBeforeRequest((d,cb)=>{
   const url=new URL(d.url)
   const local=url.protocol==='file:'&&!url.host&&require('node:url').fileURLToPath(url).startsWith(p.join(__dirname,'renderer')+p.sep)
   const allow=local||['blob:','data:','about:'].includes(url.protocol)
   out('request',{scheme:url.protocol,allow,asset:local?p.basename(url.pathname):undefined})
   cb({cancel:!allow})
  })
  log('session')
 }
 app.on('session-created',protect)
 app.whenReady().then(()=>protect(session.defaultSession))
 app.on('web-contents-created',(_,wc)=>{
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-attach-webview',e=>e.preventDefault())
  wc.on('will-navigate',e=>e.preventDefault())
  wc.on('preload-error',(_,f,e)=>fail(e))
  wc.on('render-process-gone',(_,d)=>fail(Error('renderer '+d.reason)))
  wc.on('console-message',(_,level,msg)=>{if(level>=2)log('renderer',{level,length:msg.length})})
 })
 app.on('browser-window-focus',()=>fail(Error('focus')))
 app.on('browser-window-created',(_,w)=>{
  win=w;assert.equal(++count,1);assert(guarded.has(w.webContents.session))
  for(const k of ['show','showInactive','focus','restore','maximize','moveTop','setFullScreen','setFocusable'])block(w,k)
  for(const k of ['show','focus','restore','maximize'])w.on(k,()=>fail(Error(k)))
  const wc=w.webContents
  let checks=0
  const check=()=>{
   assert(!w.isVisible()&&!w.isFocused()&&!w.isFocusable()&&wc.isOffscreen()&&!BrowserWindow.getFocusedWindow())
   checks++
  }
  check()
  const poll=setInterval(check,50)
  w.once('closed',()=>{clearInterval(poll);log('closed',{checks})})
  const send=wc.send.bind(wc)
  wc.send=(k,...args)=>{if(k==='docs:mcp-command')log('mcp',{command:args[0].command,dry:args[0].payload?.args?.dryRun,runId:args[0].payload?.runId,toolCallId:args[0].payload?.requestId,transport:args[0].requestId,sessionId:args[0].payload?.sessionId});return send(k,...args)}
  wc.on('paint',()=>{})
  wc.once('did-finish-load',async()=>{
   try{
    const prefs=wc.getLastWebPreferences()
    const preload=prefs.preloadPath||prefs.preload
    log('preferences',{keys:Object.keys(prefs).filter(x=>x.includes('preload')),preload:typeof preload==='string'?p.relative(__dirname,preload):typeof preload})
    if(preload)assert.equal(preload,p.join(__dirname,'preload','index.mjs'))
    assert(await wc.executeJavaScript('!!(window.electronAPI?.libraryList)'))
    assert.equal(wc.getURL(),require('node:url').pathToFileURL(p.join(__dirname,'renderer','index.html')).href)
    log('loaded',{api:true,url:'renderer/index.html',offscreen:wc.isOffscreen(),focus:w.isFocused(),visible:w.isVisible(),focusable:w.isFocusable()})
    const result=await require('./p7ui.cjs')({wc,trace,out,root,check,hash})
    check()
    assert(!trace.some(t=>t.kind==='request'&&!t.allow))
    fs.writeFileSync(p.join(root,'pass.json'),JSON.stringify({checks,...result},null,2))
    log('qaExit');app.exit(0)
   }catch(e){fail(e)}
  })
 })
 app.on('will-quit',()=>log('willQuit'))
 setTimeout(()=>fail(Error('deadline')),42000).unref()
 if(process.env.QA_DIAG==='1'){ 
  const dbg=new (require('node:inspector').Session)()
  dbg.connect();setTimeout(()=>dbg.disconnect(),15000).unref()
  dbg.on('Debugger.paused',({params:t})=>{
   const frames=t.callFrames.slice(0,6).map(f=>[f.functionName,f.location.lineNumber+1])
   if(frames.some(([f,n])=>n>=5020&&n<=5388))log('caught',{cause:t.data?.className,dirnameMissing:/__dirname is not defined/.test(t.data?.description||''),frames})
   dbg.post('Debugger.resume')
  })
  dbg.post('Debugger.enable')
  dbg.post('Debugger.setPauseOnExceptions',{state:'all'})
 }
 import('./main/index.js').catch(fail)
}catch(e){fail(e)}
