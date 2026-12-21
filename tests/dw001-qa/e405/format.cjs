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
 const select=async(a=1,b=6)=>{await js('ed.view.focus();ed.commands.setTextSelection({from:'+a+',to:'+b+'})');await pause(110)}
 const state=()=>js(`(()=>{let runs=[];ed.state.doc.descendants((n,p)=>{if(n.isText)runs.push([n.text,n.marks.map(m=>[m.type.name,m.attrs.color,m.attrs.sizeHalfPoints])])});return {runs,n:changes.length,sel:ed.state.selection.toJSON(),size:ed.state.doc.nodeAt(1)?.marks.find(m=>m.type.name==='docTextStyle')?.attrs.sizeHalfPoints/2||0}})()`)
 await snap('home')
 r.formats=[]
 const menu='[data-tip="更改大小写"]'
 for(const [idx,a,b,output,reverse,keyboard] of [[4,'aB','ßX','AbSSx',true,true],[5,'Ａ１','Ｂｃ','A1Bc',false,false],[6,'A1','Bc','Ａ１Ｂｃ',true,false],[4,'aB','Cd','AbcD',false,false]]){
  await select(1,17)
  const input=[{type:'text',text:'L'},{type:'text',text:a,marks:[{type:'italic'}]},{type:'text',text:b,marks:[{type:'bold'},{type:'docTextStyle',attrs:{color:'FF0000'}}]},{type:'text',text:'R'}]
  await js("ed.commands.insertContent("+JSON.stringify(input)+")")
  await pause(610)
  const end=a.length+b.length+2
  await select(reverse?end:2,reverse?2:end)
  const before=await state()
  await hit(menu)
  await snap('caseMenu'+r.formats.length)
  if(keyboard){await key('Home');for(let i=0;i<idx;i++)await key('Down');await key('Enter',[],true)}
  else await hit('.case-menu button',idx)
  const after=await state()
  await snap('case'+r.formats.length)
  check(after.runs.map(x=>x[0]).join('')==='L'+output+'R'&&after.n===before.n+1,'case '+idx)
  check(after.sel.anchor===2&&after.sel.head===2+output.length&&JSON.stringify(after.runs.map(x=>x[1]))===JSON.stringify(before.runs.map(x=>x[1])),'selection marks '+idx)
  await js('ed.view.focus()');await key('Z',ctrl)
  const undo=await state()
  check(JSON.stringify(undo.runs)===JSON.stringify(before.runs),'undo '+idx)
  r.formats.push({idx,before,after,undo})
  await key('Z',ctrl)
 }
 await select(2,2);const before=await state();await hit(menu);await hit('.case-menu button',4)
 r.empty={before,after:await state()};check(r.empty.after.n===before.n,'empty')
 r.sizes=[]
 for(const [base,grow,next] of [[14,true,16],[16,false,14],[72,true,80],[5,false,4],[1638,true,1638],[1,false,1]]){
  await select();await js('ed.commands.setMark("docTextStyle",{sizeHalfPoints:'+2*base+'})')
  await pause(380)
  const before=await state()
  await hit(grow?'[data-tip="增大字号"]':'[data-tip="减小字号"]')
  await pause(340)
  const after=await state()
  check(before.size===base&&after.size===next&&after.n-before.n===(base===next?0:1),'size '+base)
  r.sizes.push({base,grow,next,before,after})
 }
 await select();await js('ed.commands.setMark("docTextStyle",{sizeHalfPoints:28})');await pause(380)
 const vk=async(code,key,n,modifiers=10)=>{
  for(const type of ['rawKeyDown','keyUp'])await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type,code,key,modifiers,windowsVirtualKeyCode:n,nativeVirtualKeyCode:n})
  await pause(380)
 }
 await js("window.sizeLog=[];window.addEventListener('keydown',e=>sizeLog.push([e.code,e.key,e.keyCode,e.ctrlKey,e.shiftKey,e.target.className,e.isTrusted]),true)")
 await vk('Period','>',190);r.grow=await state()
 await vk('Comma','<',188);r.shrink=await state()
 r.sizeLog=await js('sizeLog')
 check(r.grow.size===16&&r.shrink.size===14,'size keys')
 await key('F1',ctrl);await pause(120)
 r.collapse=[await js("q('.ribbon').className")];await key('F1',ctrl)
 r.collapse.push(await js("q('.ribbon').className"))
 check(r.collapse[0].includes('collapsed')&&!r.collapse[1].includes('collapsed'),'collapse')
 await hit('[data-tab=insert]')
 await js("q('[data-tip=编辑页眉]')?.scrollIntoView({block:'nearest',inline:'center'})");await pause(150)
 await hit('[data-tip="编辑页眉"]');await snap('headerMenu');await hit('.hf-menu-edit')
 await pause(400);await snap('header')
 r.fields=[]
 for(const [label,index,token] of [['页码',1,'{NUMPAGES}'],['日期和时间',1,'{TIME}'],['页码',0,'{PAGE}'],['日期和时间',0,'{DATE}']]){
  if(!await js("!!q('.page-hf-edit-surface')")){check(false,'no surface');break}
  await js("(()=>{const el=q('.page-hf-edit-surface');el.focus();document.execCommand('selectAll');document.execCommand('insertText',false,'AB');window.getSelection().collapse(el.firstChild,1)})()")
  const s='button[data-tip="'+label+'"]'
  await js("q('"+s+"')?.scrollIntoView({block:'nearest',inline:'center'})")
  await pause(120);await hit(s);await snap('hf'+index+label);await hit('.layout-menu button',index)
  const field=await js("q('.page-hf-edit-surface')?.textContent")
  r.fields.push({label,index,field,clock:await js("({local:new Date().toString(),zone:Intl.DateTimeFormat().resolvedOptions().timeZone})")})
  check(field==='A'+token+'B'&&await js("ed.state.doc.textContent==='alpha beta alpha'"),'hf '+token)
 }
 await js("(()=>{const el=q('.page-hf-edit-surface');el.focus();document.execCommand('selectAll');document.execCommand('insertText',false,'QA {PAGE} / {NUMPAGES} / {DATE} / {TIME}');el.blur()})()")
 await pause(450);await key('Escape');await pause(220)
 r.header=await js("all('.page-hf').map(el=>[el.className,el.innerText])");await snap('rendered')
 r.errors.push(...await js('errors'));r.clicks=await js('clicks')

 }
 report.timeline=report.events

 report.events=await js('qaEvents')
 hidden();save('result',report);clearTimeout(timer)
 wc.debugger.detach();win.destroy();app.exit(0)
}).catch(fail)
