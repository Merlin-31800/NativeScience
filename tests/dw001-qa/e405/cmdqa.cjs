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

 const {Menu}=require('electron')
 const path=p,dir=p.join(root,'cases');fs.mkdirSync(dir)
 const apiPath=p.join(__dirname,'menu.mjs'),pre=p.join(__dirname,'preload.cjs')
 const hash=f=>sha(fs.readFileSync(f))
 report.loaded=[hash(apiPath),hash(pre)]
 const mod=await import(url.pathToFileURL(apiPath).href)
 const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,frame:false,width,height,webPreferences:{preload:pre,sandbox:true,offscreen:true,webviewTag:false,nodeIntegration:false,disableDialogs:true,spellcheck:false,backgroundThrottling:false,contextIsolation:true}})
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault())
 win.webContents.on('preload-error',(_,f,e)=>fail(e))
 const snapshots=report.menus=[]
    let menu
    Menu.prototype.popup=function(o){assert.equal(o.window,win);menu=this;snapshots.push(menu.items.map(i=>[i.label,i.enabled,i.checked]))}
    const state={sessionWorkspaces:{s:'w',other:'b'},workspaces:[{id:'w',path:dir,projectId:'p'}],projects:[{id:'p'}]}
    const api=mod.install(win,dir,{ensureStarted:async()=>{},call:async method=>{assert.equal(method,'workspace.catalog');return state}})
    assert.equal(await api.hasWritingSession('s'),true)
    for(const id of ['other','constructor','','missing'])assert.equal(await api.hasWritingSession(id),false)
    state.projects[0].archivedAt=1
    assert.equal(await api.hasWritingSession('s'),false)
    delete state.projects[0].archivedAt
    const pending=api.hasWritingSession('s')
    api.switch()
    assert.equal(await pending,false)
    const file=path.join(dir,'case.docx')
    fs.copyFileSync(p.join(root,'repeat.docx'),file)
    const before=hash(file)

 await win.loadURL('data:text/html,<title>QA</title>')
    const js=s=>win.webContents.executeJavaScript(s)
    await js(`
      window.trace=[]
      window.w=desktop.docxWriting
      desktop.onMenuCommand(()=>trace.push('removed'))()
      desktop.onTeardown(()=>trace.push('removed'))()
      desktop.onMenuCommand((cmd,arg)=>trace.push(arg ? [cmd,arg] : cmd))
      desktop.onTeardown(()=>trace.push('teardown'))
      desktop.onCloseCheck(()=>desktop.reportCloseCheck({dirty:false,autoSave:false}))
      window.pop=(section,doc,dirty=false,canSelectData=true)=>w.menu({section,doc,dirty,canSelectData})
      void 0`)
    const enabled=()=>menu.items.map(i=>i.enabled)
    assert.equal((await js("pop('file',null)")).ok,true)
    assert.deepEqual(enabled().slice(5),Array(8).fill(false))
    assert.equal(menu.items[3].submenu.items[0].enabled,false)
    const recent=()=>menu.items[3].submenu.items
    const popup=()=>js("pop('file',doc)")
    const ready=await js(`(async()=>{
      const opened=await w.open({mode:'path',path:${JSON.stringify(file)},requestId:'open',workspaceId:'w',sessionId:'s'})
      if(!opened.ok)return opened
      window.doc={requestId:'r',ref:opened.ref,grantId:opened.grantId}
      return w.activate({...doc,action:'activate'})
    })()`)
    assert.equal(ready.ok,true,ready.code)
    assert.equal((await js("pop('file',null)")).ok,false)
    assert.equal((await js("pop('file',{...doc,grantId:'bad'})")).ok,false)
    assert.equal((await js("pop('file',doc,true)")).ok,true)
    assert.deepEqual(enabled().slice(5),[true,true,true,false,false,true,true,true])
    assert.equal(menu.items[10].checked,false)
    assert.equal((await js("w.menu({section:'file',doc,dirty:false,canSelectData:false,readOnlyRecommended:'yes'})")).ok,false)
    assert.equal((await js("w.menu({section:'file',doc,dirty:false,canSelectData:false,readOnlyRecommended:true})")).ok,true)
    assert.equal(menu.items[10].checked,true)
    const first=path.join(dir,'one','same.docx'),second=path.join(dir,'two','same.docx')
    mod.recordRecentFile(second)
    mod.recordRecentFile(first)
    mod.recordRecentFile(path.resolve(dir,'..','outside.docx'))
    await popup()
    assert.deepEqual(recent().slice(0,2).map(i=>i.label),['same.docx','same.docx'])
    assert.deepEqual(await js('desktop.getRecentFiles()'),[first,second,file])
    const observe=async name=>{await sleep(80);report.timeline.push([name,await js('trace'),hash(file)])}
    const stale=recent()[0]
    await popup()
    stale.click();await observe('stale')
    recent()[1].click();await observe('second');recent()[1].click();await observe('double')
    await popup()
    const expired=recent()[1]
    for(let i=0;i<12;i++)mod.recordRecentFile(path.join(dir,i+'.docx'))
    expired.click();await observe('expired')
    await popup()
    assert.equal(recent().length,12) // 10 files, separator, More
    recent().at(-1).click()
    await popup()
    const lateSave=menu.items[6]
    assert.equal((await js("w.activate({...doc,action:'view'})")).ok,true)
    lateSave.click();await observe('view')
    await popup()
    assert.deepEqual(enabled().slice(5),[true,false,false,false,false,false,false,true])
    assert.equal((await js("w.activate({...doc,action:'edit'})")).ok,true)
    for(const n of [0,1,2,5,6,7,8,9,10,11,12]){
      await popup()
      assert.equal(menu.items[n].enabled,true)
      menu.items[n].click();await observe('cmd'+n);menu.items[n].click();await observe('dup'+n)
    }
    await js("pop('edit',doc,false,false)")
    assert.deepEqual(enabled(),[false])
    await js("pop('edit',doc)")
    assert.deepEqual(enabled(),[true])
    menu.items[0].click()
    await js("pop('edit',doc)")
    api.switch()
    menu.items[0].click()
    assert.equal(await mod.guardDocxTransition(win),true)
    const trace=report.trace=await js('trace');save('partial',report)
    assert.deepEqual(trace,[['open-path',second],'open','new','file-new-from-template','open','file-close','save','save-as','file-move','file-rename','file-always-read-only','file-reduce-size','file-properties','edit-select-data','teardown'])
    assert.equal(hash(file),before)
    assert.equal(win.isVisible(),false)

 report.ok=true;clearTimeout(timer);save('result',report);win.destroy();app.exit(0)
}).catch(fail)
