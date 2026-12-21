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
for(const [obj,keys] of [[net,['fetch','request']],[shell,Object.keys(shell)],[clipboard,Object.keys(clipboard)],[dialog,Object.keys(dialog)]]){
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


const {ipcMain}=require('electron'),kind=process.env.QA_KIND,hash=f=>sha(fs.readFileSync(f))
const hostFile=p.join(__dirname,'host.cjs')
const fork=utilityProcess.fork.bind(utilityProcess)
utilityProcess.fork=(f,args,opts)=>{assert.equal(f,hostFile);assert.deepEqual(args,[]);assert(!report.forked);report.forked=hash(f);return fork(f,args,opts)}
app.on('window-all-closed',()=>{})
const timer=setTimeout(()=>fail('deadline'),43000)
app.whenReady().then(async()=>{
 const bridge=p.join(__dirname,'bridge.mjs')
 report.loaded=hash(bridge);report.kind=kind
 const {AgentHostClient,DocxStorage,installDocsBridge,waitForReady}=await import(url.pathToFileURL(bridge).href)
 const dir=p.join(root,'cases-1');fs.mkdirSync(dir)
 const file=p.join(dir,'case.docx'),closed=p.join(dir,'closed.docx')
 for(const f of [file,closed])fs.copyFileSync(p.join(root,'repeat.docx'),f)
 const before=hash(file),trace=report.trace=[],seen=report.seen=[]
 const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,webPreferences:{additionalArguments:['--qa-file='+file],offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,spellcheck:false,disableDialogs:true,backgroundThrottling:false,preload:p.join(__dirname,'receiver.cjs')}})
 const wc=win.webContents.id
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault())
 const storage=new DocxStorage({scope:()=>({root:dir,workspaceId:'w'}),library:dir,recovery:dir,owns:n=>n===wc})
 for(const k of ['tool','cancelTool']){
 const fn=storage[k].bind(storage)
 storage[k]=(...args)=>{trace.push([Date.now(),k,...(k==='tool'?[args[0],args[2].sessionId,args[2].requestId]:args.slice(1))]);return fn(...args)}
 }
    const opened=await storage.open(wc,{requestId:'open',mode:'path',path:file,workspaceId:'w',sessionId:'s'})
    assert.equal(opened.ok,true,opened.code)
    const active=await storage.activate(wc,{requestId:'active',action:'activate',ref:opened.ref,grantId:opened.grantId})
    assert.equal(active.ok,true,active.code)
    installDocsBridge(()=>win,storage)
    let started
    const ready=new Promise(resolve=>{started=resolve})
    ipcMain.on('mx:seen',(_,command,id)=>{seen.push([command,id]);if(id==='hold')started()})

 await win.loadURL('data:text/html,<title>QA</title>');await waitForReady(wc)
 const host=new AgentHostClient(hostFile,{},()=>{})
 try{
 await host.start()
      const records={}
      const probe=async(transport,id,command,patch={},method='desktop.pathCommand')=>{
        const params={command,sessionId:'s',toolCallId:id,docPath:file,payload:{sessionId:'s',requestId:id},...patch}
        const sample=()=>({t:Date.now(),trace:trace.length,seen:seen.length,writes:writes.length,hash:hash(file),closed:hash(closed),extras:fs.readdirSync(dir).filter(k=>!k.endsWith('.docx'))})
        const op={transport,id,command,session:params.sessionId,call:params.toolCallId,payload:[params.payload?.sessionId,params.payload?.requestId],target:p.basename(params.docPath),method,pre:sample()};report.timeline.push(op)
        const r=await host.call('probe',{method,transport,params})
        assert.equal(r.requestId,transport)
        const v=r.error?.code??r.result;op.result=v?.token?'ticket':typeof v==='string'?v:v?.ok??'other';op.after=sample();save('partial',report);return v
      }
      const denied='GRANT_DENIED'
      if(kind==='mx1'){
      assert.equal(await probe('rpc-1','ok','read_document'),'normal')
      assert.equal(await probe('rpc-2','ok','apply_ops',{sessionId:'other'}),denied)
      assert.equal(await probe('rpc-3','ok','apply_ops',{toolCallId:'other'}),denied)
      assert.equal(await probe('rpc-4','ok','apply_ops',{payload:{}}),denied)
      assert.equal(await probe('rpc-5','ok','apply_ops',{toolCallId:undefined}),denied)
      assert.equal(await probe('rpc-6','ok','apply_ops',{sessionId:undefined}),denied)
      assert.equal(await probe('other','ok','apply_ops',{payload:{sessionId:'wrong',requestId:'ok'}}),denied)
      assert.equal(await probe('wrong','ok','apply_ops',{payload:{sessionId:'s',requestId:'wrong'}}),denied)
      assert.equal(await probe('correct','ok','apply_ops'),'normal')
      const held=probe('rpc-7','hold','apply_ops')
      await ready
      const queued=probe('rpc-8','queue','apply_ops')
      const cancel='cancel_writing'
      assert.equal(await probe('rpc-9','hold',cancel,{sessionId:'other',payload:{sessionId:'other',requestId:'hold'}}),denied)
      assert.equal(await probe('rpc-10','hold',cancel,{docPath:file+'.docx'}),denied)
      assert.equal(await probe('rpc-11','hold',cancel,{toolCallId:'rpc-7'}),denied)
      assert.equal(await probe('rpc-12','hold',cancel,{},'desktop.command'),denied)
      assert.equal(await probe('h-other','queue',cancel,{sessionId:'other',payload:{sessionId:'other',requestId:'queue'}}),denied)
      assert.equal((await probe('rpc-13','queue',cancel)).ok,true)
      assert.equal(await probe('rpc-14','hold',cancel),'cancel')
      assert.equal(await held,'stopped')
      assert.equal(await queued,'CANCELED')
      assert.equal(await probe('rpc-15','hold',cancel),denied)
      assert.equal(await probe('rpc-16','new','read_document'),'normal')

 assert.deepEqual(seen,[['read_document','ok'],['apply_ops','ok'],['apply_ops','hold'],['cancel_writing','hold'],['read_document','new']])
 }else{
 const cancel='cancel_writing'
      const begin=await probe('rpc-17','lease','storage.begin',{docPath:closed,payload:{
        sessionId:'s',requestId:'lease',mode:'write',workspaceRoot:dir}})
      assert.ok(begin.token)
      records['rpc-17']='ticket'
      assert.equal(await probe('rpc-18','lease',cancel,{docPath:closed,sessionId:'other',payload:{sessionId:'other',requestId:'lease'}}),denied)
      assert.equal(await probe('wrong-ticket','lease',cancel,{docPath:closed,toolCallId:'different'}),denied)
      assert.equal((await probe('rpc-19','lease',cancel,{docPath:closed})).ok,true)
      const commit=await probe('rpc-20','lease','storage.commit',{docPath:closed,payload:{
        sessionId:'s',requestId:'lease',token:begin.token,data:new Uint8Array(fs.readFileSync(p.join(root,'after.docx')))}})
      assert.ok(['CANCELED','GRANT_DENIED'].includes(commit))
      assert.equal(hash(closed),before)
      const next=await probe('rpc-21','retry','storage.begin',{docPath:closed,payload:{
        sessionId:'s',requestId:'retry',mode:'write',workspaceRoot:dir}})
      assert.ok(next.token)
      records['rpc-21']='ticket'
      const replacement=fs.readFileSync(p.join(root,'after.docx'))
      const payload={sessionId:'s',requestId:'retry',token:next.token,data:new Uint8Array(replacement)}
      assert.equal(await probe('rpc-22','retry','storage.commit',{docPath:closed,payload:{...payload,requestId:'lease'}}),denied)
      assert.equal(hash(closed),before)
      const saved=await probe('rpc-23','retry','storage.commit',{docPath:closed,payload})
      assert.equal(saved.ok,true,JSON.stringify(saved))
      records['rpc-23']='committed'
      assert.equal(hash(closed),hash(p.join(root,'after.docx')))
      assert.equal(await probe('rpc-24','retry','storage.commit',{docPath:closed,payload}),denied)

 assert(!seen.length)
 }
 assert.equal(hash(file),before);assert(!win.isVisible()&&!win.isFocused())
 report.ok=true
 }finally{await host.shutdown();win.destroy()}
 await sleep(330);save('result',report);clearTimeout(timer);app.exit(0)
}).catch(fail)
