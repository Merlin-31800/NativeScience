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

const timer=setTimeout(()=>fail('deadline'),44000)

const {ipcMain}=require('electron'),here=__dirname,dir=root,path=p
const shotLog=()=>save('partial',report)
report.runs=[]
let active,scope,rec,request
dialog.showMessageBox=async(...args)=>{rec.prompts.push([args.at(-1).buttons,rec.choice]);return {response:rec.choice??1}}
const handle=ipcMain.handle.bind(ipcMain)
ipcMain.handle=(channel,fn)=>handle(channel,async(e,q,...rest)=>{
 const op={channel,time:Date.now(),doc:q?.ref?.docId,mode:q?.mode,action:q?.action,id:q?.requestId,session:q?.sessionId??q?.ref?.sessionId,generation:q?.ref?.generation}
 rec.io.push(op);if(q?.ref)request=q
 if(channel==='docs:writing:save'&&rec.delay)await sleep(440)
 if(channel==='docs:writing:open'&&rec.slow)await sleep(380)
 const result=await fn(e,q,...rest)
 Object.assign(op,{finish:Date.now(),docOut:result?.ref?.docId,ok:result?.ok,code:result?.code,status:result?.status,rev:result?.ref?.revision})
 return result
})
let menuItems
const {basename}=require('node:path')
const {writingRecentFiles,writingMenuState}=require('./storage.cjs')
const Menu={buildFromTemplate:items=>({popup:()=>{menuItems=items}})}
const DOCX_WRITING_CHANNELS={menu:'docs:writing:menu'}
let activationRevision=1,mainWindow,transitionPending=false,quitting=false
function registerWritingMenu() {
  let lastPopup = 0;
  ipcMain.handle(DOCX_WRITING_CHANNELS.menu, (event, input) => {
    const win = mainWindow;
    const frame = event.senderFrame;
    const revision = activationRevision;
    const denied = { ok: false, code: "GRANT_DENIED" };
    if (!win || !frame || !input || !["file", "edit"].includes(input.section) || typeof input.dirty !== "boolean" || typeof input.canSelectData !== "boolean" || input.readOnlyRecommended !== void 0 && typeof input.readOnlyRecommended !== "boolean" || !(input.doc === null || input.doc && typeof input.doc === "object")) return denied;
    const current = () => {
      if (quitting || transitionPending || revision !== activationRevision || win !== mainWindow || win.isDestroyed() || event.sender !== win.webContents || frame !== win.webContents.mainFrame) return null;
      return writingMenuState(win.webContents.id, input.doc);
    };
    const state = current();
    if (!state) return denied;
    const popup = ++lastPopup;
    function item(command, label, available, path) {
      return {
        label,
        enabled: available,
        click() {
          if (!available || popup !== lastPopup) return;
          ++lastPopup;
          const next = current();
          if (!next || next.onDisk !== state?.onDisk || next.readOnly !== state?.readOnly) return;
          if (command === "open-path") {
            if (path && writingRecentFiles(event.sender.id).includes(path)) {
              event.sender.send("menu:command", command, path);
            }
          } else event.sender.send("menu:command", command);
        }
      };
    }
    const editable = input.doc !== null && !state.readOnly;
    const movable = editable && state.onDisk && !input.dirty;
    const recent = input.section === "file" ? writingRecentFiles(event.sender.id).slice(0, 10) : [];
    const entries = input.section === "file" ? [
      item("new", "新建", true),
      item("file-new-from-template", "根据模板新建…", true),
      item("open", "打开…", true),
      { label: "打开最近使用的文档", submenu: [
        ...recent.length ? recent.map((path) => ({
          ...item("open-path", basename(path).replaceAll("&", "&&"), true, path),
          sublabel: path,
          toolTip: path
        })) : [{ label: "没有最近使用的文档", enabled: false }],
        { type: "separator" },
        item("open", "更多…", true)
      ] },
      { type: "separator" },
      item("file-close", "关闭", input.doc !== null),
      item("save", "保存", editable),
      item("save-as", "另存为…", editable),
      item("file-move", "移动…", movable),
      item("file-rename", "重命名…", movable),
      {
        ...item("file-always-read-only", "始终以只读方式打开", editable),
        type: "checkbox",
        checked: input.doc !== null && input.readOnlyRecommended === true
      },
      item("file-reduce-size", "减小文件大小…", editable),
      item("file-properties", "属性…", input.doc !== null)
    ] : [item("edit-select-data", "选择数据…", editable && input.canSelectData)];
    Menu.buildFromTemplate(entries).popup({ window: win });
    return { ok: true };
  });
}
async function run(width,height){
 const root=path.join(dir,'cases-'+width)
 fs.mkdirSync(root)
 const file=n=>path.join(root,n+'.docx')
 for(const n of ['repeat','truncated','base','external','rich','blocks-192','blocks-193']){
  const sub=n.startsWith('blocks')?'boundary':'shared'
  const bytes=fs.readFileSync(path.join(here,sub,n+'.docx'))
  if(sha(bytes)!==require('./'+sub+'/files.json')[n+'.docx'].sha256)throw Error(n)
  fs.writeFileSync(file(n),bytes,{flag:'wx'})
 }
 scope={root,workspaceId:'synthetic'}
 rec={prompts:[],width,height,io:[],images:{},steps:[],assets:{}}
 report.runs.push(rec)
 const win=active=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,frame:false,useContentSize:true,width,height,webPreferences:{offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,disableDialogs:true,spellcheck:false,backgroundThrottling:false,preload:path.join(here,'probe.cjs')}})
 if(!report.host){
   const bridge=require('./storage.cjs')
   mainWindow=win;bridge.registerDocxIpc(()=>active,()=>scope);registerWritingMenu()
   report.host=sha(fs.readFileSync(require.resolve('./storage.cjs')))
 }
 const wc=win.webContents
 const js=s=>wc.executeJavaScript(s)
 const key=async(k,ctrl=true)=>{
  for(const type of ctrl?['keyDown','keyUp']:['keyDown','char','keyUp'])wc.sendInputEvent({type,keyCode:k,modifiers:ctrl?['control']:[]})
  await sleep(100)
 }
 const click=async(sel,i=0)=>{
   const xy=await js('(()=>{const e=document.querySelectorAll('+JSON.stringify(sel)+')['+i+'];const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,ok:!e.disabled&&e.contains(document.elementFromPoint(x,y))}})()')
   if(!xy.ok)return false
   for(const type of ['mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:xy.x,y:xy.y,button:'left',clickCount:1})
   await sleep(150)
   return true
 }
 const open=n=>js('fixture.open('+JSON.stringify(file(n))+')')
 const state=()=>js('(()=>{const e=__aidocs.editor,d=e.state.doc;return {first:d.firstChild.textContent,blocks:d.childCount,last:d.lastChild.type.name,marker:d.lastChild.attrs.tableExitPlaceholder,dirty:fixture.dirty(),undo:e.can().undo(),redo:e.can().redo(),editable:e.isEditable,bold:d.firstChild.content.content.filter(n=>n.marks.some(m=>m.type.name==="bold")).map(n=>n.text),status:document.querySelector(".status-msg")?.innerText,buttons:[...document.querySelectorAll(".qa-btn")].map(el=>!el.disabled),session:__aidocs.boundSession?.(),file:__aidocs.getFilePath()?.split(/[\\\\/]/).at(-1)}})()')
 const note=async step=>{
   const s=await state()
   const p=file('repeat'),target=fs.statSync(p,{bigint:true})
   rec.steps.push({step,menu:require('./storage.cjs').writingMenuState(wc.id,null),bound:require('./storage.cjs').writingMenuState(wc.id,request),audit:writes.length,io:rec.io.length,baseHash:sha(fs.readFileSync(file("base"))),...s,writes:rec.io.filter(i=>i.channel==='docs:writing:save').length,hash:sha(fs.readFileSync(p)),mtime:String(target.mtimeNs)})
   shotLog()
 }
 const shot=async n=>{
   if(win.isVisible()||win.isFocused())throw Error('window')
   await sleep(280)
   const image=await wc.capturePage(undefined,{stayHidden:true})
   const data=image.toPNG()
   fs.writeFileSync(path.join(dir,width+'-'+n+'.png'),data)
   rec.images[n]={...image.getSize(),hash:sha(data)}
   shotLog()
 }
 const focus=()=>js('__aidocs.editor.view.focus()')
 const settle=async()=>{for(let i=0;i<70;i++){await sleep(90);if(rec.io.filter(v=>v.channel==='docs:writing:save').every(v=>v.status))break}await sleep(250)}
 wc.on('console-message',(_,level,msg)=>{if(level>=3)report.errors.push(msg.slice(0,260))})
 wc.on('preload-error',(_,p,e)=>report.errors.push('preload '+e.message))
 wc.setWindowOpenHandler(()=>({action:'deny'}))
 wc.on('will-navigate',e=>e.preventDefault())
 wc.session.webRequest.onCompleted(info=>{
  if(!info.url.startsWith('file:'))return
  const f=require('url').fileURLToPath(info.url)
  if(path.dirname(f)===ui && fs.existsSync(f))rec.assets[path.basename(f)]=sha(fs.readFileSync(f))
 })
 try{
  await win.loadFile(path.join(ui,'index.html'),{query:{mode:'tab'}})
  wc.debugger.attach('1.3')
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})
  rec.preload=await js('({bridge:!!window.desktop?.docxWriting?.open,same:!!window.docsApi?.docxWriting?.save,lang:navigator.language,viewport:[innerWidth,innerHeight,devicePixelRatio]})')
  await js("Object.defineProperty(navigator,'clipboard',{value:undefined});for(const k of ['copy','cut','paste'])document.addEventListener(k,e=>{e.stopImmediatePropagation();e.preventDefault()},true)");fs.copyFileSync(path.join(here,'wrap.docx'),file('wrap'))
  rec.open=await open('wrap')
  assert.equal(rec.open,'ready')
  await sleep(700)
  rec.cold=process.env.QA_COLD==='1'
  const imageSel='.ProseMirror img'
  const inspect=async label=>{
   await sleep(250)
   const x=await js(`(()=>{
    const rect=r=>[r.x,r.y,r.width,r.height], row=e=>rect(e.getBoundingClientRect())
    const root=document.querySelector('.ProseMirror')
    const images=[...root.querySelectorAll('img')].map(e=>[row(e),e.naturalWidth,e.naturalHeight,e.parentElement.className])
    const lines=[]
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
    let n;while(n=walker.nextNode()){if(n.data.includes('图旁观察')){const r=new Range;r.selectNodeContents(n);lines.push(...[...r.getClientRects()].map(rect))}}
    const nodes=[];__aidocs.editor.state.doc.forEach(n=>{const a=n.attrs;nodes.push([n.type.name,a.imageWidthPx,a.imageHeightPx,a.imageWrap,a.imageAlign])})
    return {images,lines,nodes,selected:__aidocs.editor.state.selection.from,
    menu:[...document.querySelectorAll('.ctx-item, [role=tab], .ribbon-tab, input[type=number]')].filter(e=>e.getClientRects().length).map(e=>[e.tagName,e.innerText||e.parentElement.innerText,row(e)]),box:row(root)}
   })()`)
   Object.assign(x,await state(),{label,hash:sha(fs.readFileSync(file('wrap')))})
   rec.steps.push(x);await shot(label);return x
  }
  const start=await inspect('start')
  const deselect=async()=>{await mouse('document.querySelector(".ProseMirror p")');await sleep(850);return await inspect('plain')}

  const mouse=async (expr,button='left',hover=false)=>{
   const xy=await js('(()=>{const e='+expr+';if(!e)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,ok:e.contains(document.elementFromPoint(x,y))}})()')
   if(!xy?.ok){await inspect('blocked');throw Error('unavailable '+expr+' '+JSON.stringify(xy))}
   for(const type of hover?['mouseMoved']:['mouseMoved','mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:xy.x,y:xy.y,button:type==='mouseMoved'?'none':button,clickCount:type==='mouseMoved'?0:1})
   await sleep(190)
  }
  if(rec.cold){assert(!start.dirty&&!start.undo&&start.images.length===2);await deselect();return}
  const marker='document.querySelector(".ProseMirror img")'
  const item=s=>'[...document.querySelectorAll(".ctx-item")].find(e=>e.innerText.includes('+JSON.stringify(s)+'))'
  await mouse(marker)
  await mouse(marker,'right')
  await inspect('context')
  await mouse(item('环绕文字'),'left',true)
  await inspect('options')
  await mouse(item('图片靠右'))
  const wrap=await inspect('square')
  assert.equal(wrap.nodes[1][3],'square-right')
  const number='[...document.querySelectorAll("label input[type=number]")].find(e=>e.parentElement.innerText.includes("宽度")&&e.getClientRects().length)'
  if(!await js('!!('+number+')'))await mouse('[...document.querySelectorAll("button")].find(e=>e.innerText.trim()==="图片格式")')
  await mouse(number)
  await key('A')
  await wc.debugger.sendCommand('Input.insertText',{text:'7'})
  const entered=await js('document.activeElement.value')
  assert.equal(entered,'7')
  for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:'Enter'})
  const w=await inspect('resized')
  assert(Math.abs(w.nodes[1][1]-7*96/2.54)<1e-6 && Math.abs(w.nodes[1][2]-3.5*96/2.54)<1e-6)
  assert.equal(w.nodes[1][3],'square-right')
  assert.deepEqual(w.nodes[4],start.nodes[4])
  assert(await click('.qa-btn'))
  await settle()
  const saved=await inspect('saved')
  assert(!saved.dirty && saved.hash!==start.hash)
  await deselect()
  assert.equal(writes.filter(i=>i.op==='tx-commit').length,1)

 }finally{
   rec.end=await js('({errors:fixture.errors,events:fixture.events})').catch(()=>null)
   shotLog()
   if(wc.debugger.isAttached())wc.debugger.detach()
   win.destroy()
 }
}
app.on('window-all-closed',()=>{})
app.whenReady().then(async()=>{
 await run(width,height)
 clearTimeout(timer);save('result',report);app.exit(0)
}).catch(fail)
