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
 const fence=async()=>js(`(()=>{if(!Object.hasOwn(navigator,'clipboard')) Object.defineProperty(navigator,'clipboard',{value:undefined});window.qaEvents=[];for(const t of ['copy','cut','paste','keydown','keypress','focusin','click'])document.addEventListener(t,e=>{if(e.isTrusted&&['copy','cut','paste'].includes(t)){e.preventDefault();e.stopImmediatePropagation()}qaEvents.push([t,e.key,e.isTrusted,e.target.className?.toString()?.slice(0,80)])},true)})()`)
 await fence()

 assert(await js("Object.hasOwn(navigator,'clipboard') && document.execCommand.toString().includes('OS clipboard blocked') && !navigator.clipboard.write"))
 const r=report,pause=sleep,dir=root,hash=sha,savePartial=()=>save('partial',report),check=(cond,label)=>{if(!cond)report.errors.push(label)}
 r.steps={};r.events=[]
 r.ready=await js('ready')
 if(r.ready!=='ready')throw Error('boot '+r.ready)
 await pause(350)
 const snap=async(name,pic=true)=>{
  await pause(85)
  if(pic){await wc.capturePage(undefined,{stayHidden:true});await pause(100)}
  const info=await js(`(()=>{
   const box=e=>e&&['x','y','width','height'].map(k=>Math.round(e.getBoundingClientRect()[k]*10)/10)
   const body=q('.ribbon-body'),tabs=q('.ribbon-tabs'),f=document.activeElement
   const menu=q('.file-menu,.ai-ask-pop,.style-gallery-menu,.ctx-submenu,.ctx-menu,.table-picker,.paste-menu,.modal')
   const buttons=all('.ribbon button,.ctx-item,.ai-ask-trigger').filter(e=>e.offsetWidth>0).map(e=>{
    const b=e.getBoundingClientRect()
    return [e.getAttribute('aria-label')||e.dataset.tip||e.innerText,e.disabled,e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)),box(e)]})
   return {size:[innerWidth,innerHeight,devicePixelRatio],band:[body.clientWidth,body.scrollWidth,body.scrollLeft,body.className],
   tabs:[tabs.clientWidth,tabs.scrollWidth],mode:q('.ribbon-mode-cluster>.mode-menu-wrap .ribbon-mode-text')?.textContent,
   active:q('[data-tab].active')?.dataset.tab,focus:[f.className,f.innerText?.slice(0,24)],editable:ed.isEditable,text:ed.state.doc.textContent,
   sel:[ed.state.selection.anchor,ed.state.selection.head],menu:box(menu),title:menu?.innerText,buttons,changes:changes.length,picks,clicks:clicks.length,
   find:q('.find-count')?.textContent,qa:all('.qa-btn').map(b=>b.disabled),tables:all('.ProseMirror table').length}
  })()`)
  if(info.menu){const [x,y,w,h]=info.menu; check(x>=0&&y>=0&&x+w<=width+.2&&y+h<=height+.2,name+' bounds')}
  if(pic){
   if(win.isVisible())throw Error('visible')
   const png=(await wc.capturePage(undefined,{stayHidden:true})).toPNG()
   fs.writeFileSync(p.join(dir,name+'.png'),png);r.shots[name]=hash(png)}
  info.model=await js('ed.getJSON()');r.steps[name]=info;savePartial();return info
 }
 const hit=async(sel,i=0,right=false)=>{
  const pos=await js(`(()=>{const e=all(${JSON.stringify(sel)})[${i}];if(!e)return null;const b=e.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;return {x,y,ok:e.contains(document.elementFromPoint(x,y))&&!e.disabled}})()`)
  r.events.push([sel,i,pos]);if(!pos?.ok){check(false,'hit '+sel);return}
  for(const type of ['mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:pos.x,y:pos.y,button:right?'right':'left',buttons:type==='mousePressed'?(right?2:1):0,clickCount:1})
  await pause(100)
 }
 const key=async(k,mods=[],char=false)=>{
  r.events.push([k,mods,char])
  for(const type of char?['keyDown','char','keyUp']:['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:k,modifiers:mods})
  await pause(92)
 }
 const mode='.ribbon-mode-cluster>.mode-menu-wrap>button',file='.ribbon-tab-file'
 await js("ed.chain().focus().setTextSelection(1).run()")
 const ctrl=['control']

 if(kind==='review'){
 const select=async(a=7,b=7)=>{await js('ed.view.focus();ed.commands.setTextSelection({from:'+a+',to:'+b+'})');await pause(150)}
 const inspect=()=>js(`(()=>{const marks=[];ed.state.doc.descendants((n,p)=>{if(n.isText)marks.push([p,n.text,n.marks.map(m=>[m.type.name,m.attrs.author,m.attrs.id])])});return {marks,changes:changes.length,clicks:clicks.length,body:ed.state.doc.textContent,panel:q('.comments-pane,.comments-panel')?.innerText}})()`)
 const click=async(label,selector='.ribbon-body .rb-big')=>{
  const idx=await js("all('"+selector+"').findIndex(e=>e.textContent.trim().includes('"+label+"'))")
  if(idx<0){check(false,'missing '+label);return}
  await js("all('"+selector+"')["+idx+"].scrollIntoView({block:'nearest',inline:'nearest'})")
  await pause(110);await hit(selector,idx)
 }
 await hit('[data-tab="review"]')
 r.review={initial:await inspect()}
 await snap('home')
 const checkChange=async(name,label,index,expected,removed)=>{
  r.review[name+'Before']=await inspect();await click(label)
  const open=await snap(name+'menu')
  const n=await js('changes.length')
  await hit('.layout-menu button',index)
  await pause(300)
  const result=r.review[name]=await inspect()
  await snap(name)
  check(result.changes===n+1&&result.clicks===open.clicks+1,'one '+name)
  const left=result.marks.filter(x=>x[2].some(m=>m[0]==='ins')).map(x=>x[1])
  check(left.join()===expected,name+' targets')
  check(result.body===removed+'thread1thread2',name+' body')
  await js('ed.view.focus()');await key('Z',ctrl)
  const undone=r.review[name+'Undo']=await inspect()
  check(JSON.stringify(undone.marks)===JSON.stringify(r.review.initial.marks),name+' undo')
 }
 await select(10,12);await checkChange('selection','拒绝',3,'AX,AY','prefixAX..AY.')
 await select();await checkChange('author','接受',4,'BX','prefixAX.BX.AY.')
 await select();await click('显示标记')
 await snap('filters')
 await click('Bob','.layout-menu button')
 await key('Escape')
 await select();await checkChange('shown','拒绝',1,'BX','prefix.BX..')
 await select();await checkChange('all','接受',2,'','prefixAX.BX.AY.')
 await hit('.ribbon-mode-split button[aria-haspopup]');await hit('.mode-menu button',1)
 await snap('comments')
 r.review.comments=await inspect()
 await click('删除批注');await snap('deleteMenu')
 await hit('.layout-menu button',0);await pause(220)
 r.review.resolved=await inspect();await snap('resolved')
 await click('删除批注');await snap('deleteMenu2')
 check(await js("q('.layout-menu button')?.disabled===true"),'no resolved')
 await hit('.layout-menu button',1);await pause(200)
 r.review.deleted=await inspect();await snap('deleted')
 check(await js("all('.ribbon-body .rb-big').find(b=>b.textContent.trim()==='删除批注')?.disabled===true"),'zero')
 r.errors.push(...await js('errors'))
 r.clicks=await js('clicks')

 }else{
 const select=async(a=7,b=11)=>{await js('ed.view.focus();ed.commands.setTextSelection({from:'+a+',to:'+b+'})');await pause(180)}
 const content=()=>js("({text:ed.state.doc.textContent,marks:ed.state.doc.nodeAt(7)?.marks.map(m=>[m.type.name,m.attrs.color,m.attrs.sizeHalfPoints]),n:changes.length,images:all('.ProseMirror img').length,selected:ed.state.selection.toJSON(),focus:document.activeElement.className})")
 r.ops={}
 const button='.rb-split-wrap > .rb-caret[aria-haspopup=menu]',options='.paste-menu button'
 const choose=async i=>{
  await select();await hit(button);await snap('choices'+i);await hit(options,i);await pause(280)
 }
 const undo=async()=>{
  await js('ed.view.focus()');await key('Z',ctrl);await pause(120)
  check((await content()).text==='alpha beta alpha','undo')
 }
 await js("clip='color'")
 await snap('home')
 for(let i=0;i<4;i++){
  await choose(i);const x=r.ops[i]=await content()
  await snap('format'+i)
  if(i<3){
   check(x.text==='alpha X alpha','single '+i)
   check(x.marks.some(m=>m[0]==='bold')===(i!==2),'bold '+i)
   check(x.marks.some(m=>/ff0000/i.test(m[1]))===(i===0),'color '+i)
   check(x.marks.some(m=>m[2]===48)===(i===0),'size '+i)
  }else check(x.images===1&&!x.text.includes('X'),'picture')
  await undo()
 }
 await choose(4)
 const special=await snap('special')
 check(special.text==='alpha beta alpha'&&await js("all('[data-paste-special] input').length===4"),'special options')
 await key('Escape');r.ops.canceled=await content();check((await content()).text==='alpha beta alpha','cancel')
 await choose(4);await hit('[data-paste-special] input',2);await hit('[data-paste-special] .btn-primary')
 const picked=r.ops.special=await content()
 check(picked.text==='alpha X alpha'&&!picked.marks.some(m=>m[0]==='bold'),'plain')
 await undo()
 for(const i of [2,0]){
  await choose(5);await hit('[data-paste-special] input',i);await hit('[data-paste-special] .btn-primary')
  await select();await hit('.ribbon-group-ai + .ribbon-sep + .ribbon-group button.rb-big')
  const v=r.ops['default'+i]=await content()
  check(v.text==='alpha X alpha'&&v.marks.some(m=>m[0]==='bold')===(i===0),'default '+i)
  await undo()
 }
 const context=async(at,real)=>{
  const point=await js("(()=>{const r=ed.view.coordsAtPos("+at+");return{x:r.left,y:(r.top+r.bottom)/2}})()")
  r.events.push(['context',point,real])
  if(real){
   for(const type of ['mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,...point,button:'right',buttons:type==='mousePressed'?2:0,clickCount:1})
  }else await js("ed.view.dom.dispatchEvent(new MouseEvent('contextmenu',{clientX:innerWidth-2,clientY:innerHeight-2,bubbles:true,cancelable:true,button:2}))")
  await pause(200)
 }
 await select(12,17);await context(14,width>400)
 const first=await snap('context')
 check(!!first.menu&&await js("!!q('.ctx-menu [data-submenu=translate]')"),'context')
 await key('Home');await key('Down');await key('Enter',[],true)
 r.ctxCopy=await js('copies');check(r.ctxCopy[0]?.[1]==='alpha','context copy')
 await select(12,17);await context(14,width>400)
 await key('Home');await key('Down');await key('Down');await key('Down');await key('Enter')
 await snap('ctxSpecial')
 check(await js("!!q('[data-paste-special]')"),'ctx special')
 await key('Escape')
 await select(12,17);await context(14,width>400)
 await js("q('.ctx-menu [data-submenu=translate]')?.focus()");await key('Right')
 await wc.capturePage(undefined,{stayHidden:true});await pause(100)
 await snap('submenu')
 r.sub=await js("(()=>{const r=q('.ctx-submenu')?.getBoundingClientRect();return [r?.left,r?.top,r?.right,r?.bottom,!!document.activeElement.closest('.ctx-submenu')]})()")
 check(r.sub[0]>=0&&r.sub[1]>=0&&r.sub[2]<=width&&r.sub[3]<=height&&r.sub[4],'translate bounds')
 await key('Left');check(await js("document.activeElement.dataset.submenu==='translate'&&!q('.ctx-submenu')"),'return')
 await key('Escape');check(await js("ed.view.hasFocus()&&!q('.ctx-menu')"),'dismiss')
 await select(1,1);await context(1,width>400);await snap('empty')
 check(await js("all('.ctx-item').slice(0,2).every(b=>b.disabled)&&all('.ctx-item').length>2"),'empty')
 await key('Escape')
 r.errors.push(...await js('errors'))
 r.clicks=await js('clicks')

 }
 report.timeline=report.events

 report.events=await js('qaEvents')
 hidden();save('result',report);clearTimeout(timer)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
