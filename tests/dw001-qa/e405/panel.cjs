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
 const fence=async()=>js(`(()=>{if(!Object.hasOwn(navigator,'clipboard'))Object.defineProperty(navigator,'clipboard',{value:undefined});window.qaEvents=[];for(const t of ['copy','cut','paste','keydown','keypress','focusin','click'])document.addEventListener(t,e=>{if(e.isTrusted&&['copy','cut','paste'].includes(t)){e.preventDefault();e.stopImmediatePropagation()}qaEvents.push([t,e.key,e.isTrusted,e.target.className?.toString()?.slice(0,80)])},true)})()`)
 await fence()
 const hit=async sel=>{
 const pos=await js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const b=e.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;return {x,y,ok:e.contains(document.elementFromPoint(x,y))&&!e.disabled}})()`)
 report.timeline.push([sel,pos]);if(!pos?.ok)throw Error('miss '+sel)
 for(const type of ['mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:pos.x,y:pos.y,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1})
 await sleep(115)
 }
 const key=async(k,c=false,modifiers=[])=>{
 for(const type of c?['keyDown','char','keyUp']:['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:k,modifiers})
 await sleep(125)
 }

 assert.equal(await js('ready'),'ready');await sleep(470)
 const steps=report.steps={}
 const select=async(a,b)=>{await js('ed.view.focus();ed.commands.setTextSelection({from:'+a+',to:'+b+'})');await sleep(155)}
 const snap=async name=>{
 await sleep(80)
 steps[name]=await js('('+function(){
 const box=e=>{if(!e)return;const {x,y,width:w,height:h}=e.getBoundingClientRect();return [x,y,w,h,e.contains(document.elementFromPoint(x+w/2,y+h/2)),!!e.disabled]}
 const body=q('.ribbon-body'),tabs=q('.ribbon-tabs'),m=q('.file-menu,.mode-menu,.style-gallery-menu,.ribbon-tabs-more-menu')
 return {size:[innerWidth,innerHeight,devicePixelRatio],menu:box(m),mode:q('.ribbon-mode-cluster .ribbon-mode-text')?.textContent,
 focus:document.activeElement.className,active:q('[data-tab].active')?.dataset.tab,
 tabs:all('[data-tab]').map(e=>[e.dataset.tab,...box(e)]),overflow:tabs.scrollWidth-tabs.clientWidth,
 end:body.scrollWidth-body.scrollLeft-body.clientWidth,editable:ed.isEditable,text:ed.state.doc.textContent,
 clicks:clicks.slice(),picks,n:changes.length,sel:[ed.state.selection.anchor,ed.state.selection.head]}
 }+')()')
 await pic(name);save('partial',report)
 }
 await select(1,1)
 if(kind!=='rbk'){
 const file='.ribbon-tab-file',mode='.ribbon-mode-cluster>.mode-menu-wrap>button'
 await snap('home');await hit(file);await key('Down');await snap('file');await key('Escape');await snap('esc')
 for(const full of [false,true]){
 await hit(file);await key('Down');await snap('before'+full);await key('Enter',full);await snap('after'+full)
 }
 await hit(mode);await key('Down');await key('Down');await key('Enter');await snap('review')
 await hit(mode);await key('End');await key('Enter',true);await snap('view');await key('Escape');await snap('back')
 await hit(mode);await key('Home');await key('Enter',true);await snap('edit')
 if(kind==='rb2'){await select(12,17);report.scopes=await js('testReview()');await select(1,1)}
 if(width===390){
 await hit('.ribbon-tabs-more-btn');await key('Home');await snap('more');await key('Enter');await snap('picked')
 if(await js("!!q('[data-tab].active')"))await hit('[data-tab].active')
 if(steps.picked.tabs.find(t=>t[0]==='home'&&t[5]))await hit('[data-tab="home"]')
 await snap('returned')
 if(kind==='rb2'){
 for(let i=0;i<6&&await js("!!q('.dw-ribbon-edge.end')");i++){await hit('.dw-ribbon-edge.end');await sleep(490)}
 await snap('end');await hit('.rb-styles-gallery');await snap('gallery');await key('Escape');await snap('galleryEsc')
 }
 }else{
 await hit('[data-tab="insert"]');await snap('picked');await hit('[data-tab].active');await hit('[data-tab="home"]');await snap('returned')
 }
 }else{
 await js("window.keylog=[];window.addEventListener('keydown',e=>keylog.push([e.key,e.defaultPrevented,e.target.className,e.isComposing,e.isTrusted,e.shiftKey,e.altKey,e.ctrlKey]))")
 const ctrl=['control'],ime=k=>js("ed.view.dom.dispatchEvent(new KeyboardEvent('keydown',{key:'"+k+"',code:'"+(k==='F9'?k:'Key'+k.toUpperCase())+"',ctrlKey:"+ (k!=='F9')+",altKey:"+(k!=='F9')+",isComposing:true,bubbles:true,cancelable:true}))")
 const observe=async n=>{steps[n]=await js('('+function(){
 const field=[];ed.state.doc.descendants(t=>{if(t.isText&&t.marks.some(m=>m.type.name==='instrField'))field.push(t.toJSON())})
 return {field,n:changes.length,text:ed.state.doc.textContent,date:new Date().toLocaleDateString('zh-CN'),zone:Intl.DateTimeFormat().resolvedOptions().timeZone,modal:all('.modal h2').map(e=>e.innerText),comments:all('.comment-compose textarea,.comment-reply-compose textarea,.comments-panel textarea').length,focus:document.activeElement.className}
 }+')()')}
 await select(12,17)
 for(const k of ['M','A']){await key(k,false,['control','alt','shift']);await observe(k+'Shift');await ime(k.toLowerCase());await observe(k+'IME')}
 await key('F',false,ctrl);await observe('find')
 for(const k of ['M','A']){await key(k,false,['control','alt']);await observe(k+'Field')}
 await key('Escape')
 for(const k of ['M','A']){await select(12,17);await key(k,false,['control','alt']);await observe(k);await pic(k);await key('Escape')}
 await select(19,19)
 await js("ed.commands.insertContent([{type:'text',text:'QA 1900-01-01 | '},{type:'text',text:'1900-01-01',marks:[{type:'instrField',attrs:{instr:'DATE'}},{type:'bold'}]},{type:'text',text:' | end'}])")
 await select(1,1);await sleep(620);await observe('initial');await pic('date_before')
 for(const m of ['shift','control','alt']){await key('F9',false,[m]);await observe(m)}
 await ime('F9');await observe('ime')
 await key('F',false,ctrl);await key('F9');await observe('field');await key('Escape');await sleep(200)
 await key('F9');await observe('once');await pic('date_after')
 await key('F9');await observe('twice');await key('Z',false,ctrl);await observe('undo')
 await key('Y',false,ctrl);await observe('redo')
 report.keylog=await js('keylog')
 }
 report.errors.push(...await js('errors'))

 report.events=await js('qaEvents')
 hidden();save('result',report);clearTimeout(timer)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
