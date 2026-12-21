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
 for(const k of ['index.html','host.js','host.css'])assert(report.assets[k])
 wc.debugger.attach('1.3')
 await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})

 const kind=process.env.QA_KIND
 report.kind=kind
 const pic=async name=>{hidden();const b=(await wc.capturePage(undefined,{stayHidden:true})).toPNG();report.shots[name]=sha(b);fs.writeFileSync(p.join(root,name+'.png'),b)}

 const ev=js,result=report,cmd=(name,args)=>wc.debugger.sendCommand(name,args),delay=sleep
 const snap=async name=>{await delay(130);const row=await ev('h.snapshot()');result[name]=row;await pic(name);save('partial',report);return row}
 const reset=async(lock='')=>{
   await wc.loadFile(p.join(ui,'index.html'));await cmd('Emulation.setFocusEmulationEnabled',{enabled:true})
   const data=fs.readFileSync(p.join(root,(lock||'normal')+'.docx')).toString('base64')
   await ev("h.start('"+data+"')");await delay(650);return snap(lock||'opened')
 }
 const type=text=>cmd('Input.insertText',{text})
 const run=async s=>{await ev(s+';true');await delay(220)}
 const comment=async (a,b,text)=>{
   await run('ed.commands.setTextSelection({from:'+a+',to:'+b+'});h.rb().onNewComment()')
   await run('h.cp().onSubmitNew("'+text+'")')
 }
 let row=await reset()
 assert.equal(row.revisions.length,2)
 await run("h.rb().onToggleRevisionAuthor('乙')")
 await run("h.rb().onToggleRevisionAuthor('甲')")
 await run("h.rb().onRevisionScope('accept','shown');h.rb().onRevisionScope('reject','shown')")
 row=await snap('hidden');assert.deepEqual(row.filter,[]);assert.equal(row.revisions.length,2)
 await run("h.rb().onToggleRevisionAuthor('甲')")
 await run("h.rb().onRevisionScope('accept','shown')")
 row=await snap('shown');assert.deepEqual(row.revisions.map(r=>r.author),['乙'])
 await comment(4,16,'第一处');await comment(19,31,'第二处')
 await run("h.rb().onCommentsView('list')")
 row=await snap('list');assert.equal(row.threads,2)
 await run("h.cp().onReply(h.cp().comments[0].id,'子回复')")
 await run("h.cp().onResolve(h.cp().comments[0].id,true)")
 row=await snap('resolved');assert.equal(row.resolved,1);assert.equal(row.active,1);assert.equal(row.comments.length,3)
 await run('h.rb().onDeleteResolvedComments()')
 row=await snap('retained');assert.equal(row.comments.length,1);assert.equal(row.comments[0].text,'第二处');assert.deepEqual(row.anchors.map(a=>[a.from,a.to]),[[19,31]])
 await run("h.rb().onCommentsView('contextual')");row=await snap('contextual');assert.equal(row.threads,0);assert.equal(row.mode,'contextual')
 row=await reset('trackedChanges');assert(row.forced)
 await run("h.rb().onTrackChanges(false);h.rb().onRevisionScope('reject','all')")
 row=await snap('forced');assert(row.tracked);assert.equal(row.revisions.length,2)
 row=await reset('comments');assert(row.commentsAllowed);assert(!row.editable)
 const before=row.text
 await run('ed.view.focus()');await type('X');await comment(19,31,'保护批注')
 row=await snap('commentOnly');assert.equal(row.comments.length,1);assert.equal(row.text,before)
 await run('h.rb().onReadMode(true)');await run('h.rb().onDeleteAllComments()')
 row=await snap('view');assert(row.view);assert.equal(row.active,1)

 report.ok=true

 report.events=await js('h.events')
 hidden();save('result',report);clearTimeout(timer)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
