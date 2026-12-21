// Electron IPC loopback. No desktop interaction, visible window or live app data.
const {app,BrowserWindow,session}=require('electron')
const {a,run,main,ports,save,f,p,assert}=require('./base.cjs')
const page=p.join(run,'local.html'),logs=[],blocked=[]
app.setPath('userData',run)
app.setPath('sessionData',run)
app.setPath('logs',run)
app.disableHardwareAcceleration()
delete process.env.ELECTRON_RENDERER_URL
f.writeFileSync(page,'<!doctype html><title>QA</title>')
const opts={show:false,webPreferences:{preload:p.join(a,'candidate/preload/index.mjs'),sandbox:false,contextIsolation:true,nodeIntegration:false}}
function step(name,r,expected){const status=r.ok?'OK':r.error.code;logs.push({name,status,expected,pass:status===expected});return r.result}
async function test(){
 session.defaultSession.webRequest.onBeforeRequest((d,cb)=>{const cancel=!d.url.startsWith('file:');if(cancel)blocked.push(new URL(d.url).protocol);cb({cancel})})
 const w=new BrowserWindow(opts),u=new BrowserWindow(opts)
 const revoke=main('paperReader/ipc').registerPaperIPC(()=>w,()=> 'work',page,{library:ports.library,worker:ports.worker})
 await Promise.all([w.loadFile(page),u.loadFile(page)])
 const invoke=(win,op,data)=>win.webContents.executeJavaScript('window.electronAPI.paperReader.invoke('+JSON.stringify({version:1,generation:0,revision:'',op,requestId:'r'+logs.length,...data})+')')
 const input={entry:'blind.pdf'}
 step('wrong-window',await invoke(u,'authorize',input),'DENIED')
 const grant=step('authorize',await invoke(w,'authorize',input),'OK')
 const {generation,revision,handle}=step('open',await invoke(w,'open',grant),'OK')
 const key={generation,revision,handle}
 const result=step('render',await invoke(w,'getPage',{...key,page0:0,rotation:0,scale:1}),'OK')
 assert.ok(result.png.length&&result.blocks.some(b=>b.text==='WEST0'))
 step('wrong-owner',await invoke(u,'listNotes',key),'DENIED')
 step('untrusted-copy',await invoke(w,'copy',{...key,opId:'c',snapshotId:'missing',format:'raw',userAction:true}),'INVALID')
 await w.loadFile(page)
 step('navigation-revoke',await invoke(w,'listNotes',key),'EXPIRED')
 const again=step('new-grant',await invoke(w,'authorize',input),'OK')
 revoke()
 step('revoke',await invoke(w,'open',again),'EXPIRED')
 assert.equal(blocked.length,0)
 assert.ok(logs.every(l=>l.pass))
}
const end=error=>{save('ipc',{logs,blocked,error:error?.stack});app.exit(error?1:0)}
setTimeout(()=>end(Error('timeout')),30000)
app.whenReady().then(test).then(()=>end(),end)