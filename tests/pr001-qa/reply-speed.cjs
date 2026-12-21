'use strict'
const {app,BrowserWindow,ipcMain,session,clipboard,dialog,shell}=require('electron')
const fs=require('fs'),path=require('path'),crypto=require('crypto'),assert=require('assert/strict'),cp=require('child_process')
const dir=path.resolve(process.argv[2]||''),out=s=>path.join(dir,s),build=out('paired'),mode=process.argv[3]
const origin=path.resolve('.tmp/pr001-pair2-d58019a7/paired')
const rootHash='1b94b8dbbba4546d01bd9f10babe7c94c5cec7c8dd0b07fe47c32330d0be094d'
if(!/^reply7-[a-z0-9]{10}$/.test(path.basename(dir))||path.dirname(dir)!==path.resolve('.tmp/pr001-qa')||process.env.QA_REPLY_ROOT!==dir||process.argv.length!==4||process.env.ELECTRON_RUN_AS_NODE||!['smoke','sample'].includes(mode)||fs.existsSync(out('user'))||Date.now()<Date.parse('2026-12-19T17:18:00+08:00')||Date.now()>Date.parse('2026-12-19T17:42:00+08:00')){app.exit(3);return}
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
setTimeout(()=>fail(Error('window deadline')),960000).unref()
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
require('node:net').Server.prototype.listen=block
for(const k of ['connect','createSession'])if(require('node:http2')[k])require('node:http2')[k]=block
app.on('child-process-gone',(_,d)=>log('gone',d))
app.on('web-contents-created',(_,c)=>{
 c.setWindowOpenHandler(()=>({action:'deny'}))
 c.on('will-navigate',e=>e.preventDefault())
 c.on('will-attach-webview',e=>e.preventDefault())
 c.on('render-process-gone',(_,d)=>fail(Error('renderer '+d.reason)))
})

const manifest=JSON.parse(fs.readFileSync(bin('seal.json'),'utf8'))
function verify(){
 for(const folder of [build,origin]){
  assert.equal(hash(path.join(folder,'seal.json')),rootHash)
  assert.equal(Object.keys(manifest).length,80)
  for(const [key,h] of Object.entries(manifest))assert.equal(hash(path.join(folder,key)),h,key)
 }
}
verify()
const {fixture,line}=require('./reply-fixture.cjs')
let input,doc,trial,asks=[],ops=[]
const replies=[],workers=[]
const worker=bin('main/paper-worker.js'),layout=bin('main/chunks/layout-DaZFi_XB.js')
const preload=bin('preload/index.mjs'),ipc=bin('probe/ipc.cjs')
const fork=cp.fork
cp.fork=function(file,...args){
 assert.equal(file,worker)
 const wh=hash(file),lh=hash(layout)
 assert.equal(wh,manifest['main\\paper-worker.js']);assert.equal(lh,manifest['main\\chunks\\layout-DaZFi_XB.js'])
 assert.equal(args[1].env.ELECTRON_RUN_AS_NODE,'1')
 args[1].env={...args[1].env,TEMP:out('app-temp'),TMP:out('app-temp'),TMPDIR:out('app-temp'),USERPROFILE:user,APPDATA:out('app-appData'),LOCALAPPDATA:out('app-appData')}
 const child=fork.call(cp,file,...args),pid=child.pid
 assert(pid&&!active.has(pid));active.add(pid);started++
 workers.push(pid)
 log('fork',{file,pid,worker:wh,layout:lh})
 child.once('message',msg=>{
  const v=msg?.value
  log('reply',{pid,code:msg?.code,pages:v?.pages,sha:v?.sha256,layout:v?.layout,extract:v?.extract})
  assert.deepEqual([v?.pages,v?.sha256,v?.layout,v?.extract],[1,input.sha,'native7',true])
  replies.push(pid)
 })
 child.once('exit',(code,signal)=>{active.delete(pid);exited++;log('exit',{pid,code,signal})})
 return child
}
const replace=(code,from,to)=>{assert.equal(code.split(from).length,2,from);return code.replace(from,to)}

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

 const {registerPaperIPC,registerLibraryIpc,LibraryService}=require(ipc)
 assert.equal(require.cache[ipc].filename,ipc)
 assert.equal(hash(asset),hash(bin('renderer/assets/Reader-CnC4NuYl.js')))
 fs.mkdirSync(lib)
 const samples={}
 for(const name of ['plain','partial']){
   const {pdf,...geometry}=await fixture(name==='partial')
   const file=path.join(lib,name+'.pdf')
   fs.writeFileSync(file,pdf)
   samples[name]={file,sha:hash(file),bytes:pdf.length,...geometry}
 }
 log('loaded',{mode,pid:process.pid,env:process.versions,ipc:require.cache[ipc].filename,prev,entry:hash(main),worker:hash(worker),layout:hash(layout),reader:hash(asset),preload:hash(preload),html,asset,seal:rootHash,samples})
 const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,width:1440,height:1150,enableLargerThanScreen:true,useContentSize:true,
    webPreferences:{preload,contextIsolation:true,sandbox:false,offscreen:true,backgroundThrottling:false}})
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
   if(!op)return fn(e,r)
   const at=mono()
   inflight++
   try{
    const a=await fn(e,r),end=mono()
    const meta={op,at,end,channel,handle:r.handle,id:r.requestId,status:a.ok?'ok':a.error?.code}
    ops.push(meta)
    if(op==='ask')asks.push({...meta,question:r.question,mode:r.mode,source:r.source,result:a.result})
    if(op==='open'&&a.ok){
     doc=a.result;opened++
     assert.deepEqual([doc.sha256,doc.pages,doc.layout],[input.sha,1,'native7'])
     log('open',{doc,at,end})
    }
    if(op==='close'&&a.ok)closed++
    if(op==='resolve'||op==='freeze')meta.raw=a.result?.raw
    if(op==='resolve')meta.snapshot=a.result?.snapshotId
    if(op==='getPage'&&a.ok&&r.scale>.2)log('paper',{blocks:a.result.blocks.map(b=>({text:b.text,quad:b.quad})),state:a.result.state})
    return a
   }finally{inflight--}
 })
 registerLibraryIpc(()=>win,library)
 registerPaperIPC(()=>win,()=>'qa-reply',html,{library,worker})
 const js=s=>wc.executeJavaScript(s)
 const safe=()=>assert(!denied&&!win.isVisible()&&!win.isFocused()&&wc.isOffscreen()&&BrowserWindow.getAllWindows().length===1&&utc()<Date.parse('2026-12-19T17:44:30+08:00'),'guard')
 wc.setFrameRate(60)
 await win.loadFile(html)
 wc.debugger.attach('1.3')
 const send=(m,d)=>wc.debugger.sendCommand(m,d)
 const evalFn=(fn,...args)=>js('('+fn.toString()+')(...'+JSON.stringify(args)+')')
 await js("window.$=s=>document.querySelector(s);window.all=s=>Array.from(document.querySelectorAll(s));window.btn=t=>all('.pr-root button').find(b=>b.innerText.trim()===t&&b.offsetWidth);true")
 log('ready',{screen:await js('[innerWidth,innerHeight,devicePixelRatio]'),hidden:!win.isVisible(),off:wc.isOffscreen(),hz:wc.getFrameRate(),gpu:app.getGPUFeatureStatus()})
 assert.deepEqual(await js('[innerWidth,innerHeight,devicePixelRatio]'),[1440,1150,1])
 const until=async(s,n=4000)=>{const a=mono();while(!await js('Boolean('+s+')')){if(mono()-a>n)throw Error(s);await delay(12)}}
 const move=(type,x,y,c=0)=>send('Input.dispatchMouseEvent',{type,x,y,button:c?'left':'none',buttons:c&&type!=='mouseReleased'?1:0,clickCount:c})
 const coords=async expr=>{
  await until('('+expr+')?.offsetWidth')
  return js("(()=>{const b="+expr+";b.scrollIntoView({block:'nearest'});const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(b.disabled||!b.contains(document.elementFromPoint(x,y)))throw Error('covered '+b.innerText);return [x,y]})()")
 }
 const press=async([x,y],n=1)=>{for(let i=1;i<=n;i++){await move('mousePressed',x,y,i);await move('mouseReleased',x,y,i)}}
 const click=async(e,n=1)=>{await press(await coords(e),n);await delay(55)}
 const pointSelect=async()=>{
  const [x,y,u]=await evalFn(({from,to,y})=>{
   const r=$('[data-page="0"]').getBoundingClientRect()
   return [r.left+from*r.width/600,r.top+(500-y)*r.height/500,r.left+to*r.width/600]
  },input)
  await move('mouseMoved',x,y);await move('mousePressed',x,y,1)
  for(let i=1;i<=8;i++)await move('mouseMoved',x+(u-x)*i/8,y,1)
  await move('mouseReleased',u,y,1)
  await until("$('.pr-preview pre')")
  assert.equal(await js("$('.pr-preview pre').textContent"),line)
  await click("$('.pr-preview .pr-primary')")
  await until("$('.pr-compose pre')")
  assert.equal(await js("$('.pr-compose pre').textContent"),line)
 }
 const questions={
 short:'第8周A组数值是多少？只答数值和单位。',
 long:'分别列出两组数值、差值和显著性，逐项标明依据。',
 negative:'第4周A组数值是多少？',
 find:'查找第8周A组',quote:'',partial:''
 }
 const armUI=(full)=>{
  const old=new Set(all('.pr-history article')),send=btn(full?'整篇速读':'发送')
  const h=$('.pr-history'),rect=o=>{const r=o.getBoundingClientRect(),x=Math.floor(r.left),y=Math.floor(r.top);return {x,y,width:Math.ceil(r.right)-x,height:Math.ceil(r.bottom)-y}}
  const info=window.sampleInfo={gesture:[],states:[],raf:[],n:old.size}
  for(const k of ['pointerdown','click'])send.addEventListener(k,e=>info.gesture.push({k,trusted:e.isTrusted,x:e.clientX,y:e.clientY,t:performance.now()}),{once:true,capture:true})
  const snap=()=>{
    const arts=all('.pr-history article').filter(a=>!old.has(a))
    if(arts.length!==1)return null
    const el=arts[0],p=el.querySelector('p:not(.pr-question)'),node=p?.firstChild
    if(!node?.data)return null
    const ref=p.querySelector('.pr-ref')
    const visible=r=>{const x=r.x+r.width/2,y=r.y+r.height/2;return document.elementFromPoint(x,y)}
    const glyph=i=>{const a=new Range();a.setStart(node,i);a.setEnd(node,i+1);return rect(a)}
    const first=glyph(0),last=glyph(node.length-1),link=ref?rect(ref):null
    const style=getComputedStyle(p)
    return {body:node.data,q:el.querySelector('.pr-question').textContent,label:el.querySelector('b').textContent,article:rect(el),first,last,link,bodyRect:rect(p),
     visible:style.visibility==='visible'&&+style.opacity>0&&p.contains(visible(first))&&p.contains(visible(last)),
     enabled:!$('.pr-compose [role=status]')&&!btn(full?'整篇速读':'发送')?.disabled&&!!btn(full?'整篇速读':'发送'),
     clickable:!!ref&&!ref.disabled&&ref.contains(visible(link)),refs:el.querySelectorAll('.pr-ref').length}
  }
  const record=()=>{
   const row=snap()
   if(!row)return
   const prev=info.states.at(-1)
   if(!prev||JSON.stringify(prev.row)!==JSON.stringify(row))info.states.push({at:performance.now(),row})
  }
  const ob=new MutationObserver(record);ob.observe($('.pr-root aside'),{subtree:true,childList:true,characterData:true,attributes:true})
  let frame
  const loop=t=>{const row=snap();info.raf.push({t,body:row?.body,visible:row?.visible,enabled:row?.enabled,clickable:row?.clickable});if(info.raf.length<50)frame=requestAnimationFrame(loop)}
  frame=requestAnimationFrame(loop)
  window.finalRead=()=>{ob.disconnect();cancelAnimationFrame(frame);record();return {...info,final:snap()}}
  return rect(h)
 }
 let watch
 wc.on('paint',(_,dirty,image)=>{
  const at=mono(),z=watch
  if(!z)return
  if(z.frames.length>=20){z.over=true;return}
  z.frames.push({at,dirty,img:image.crop(z.area),cost:mono()-at})
 })
 const runAsk=async(key,slot)=>{
   safe()
   const full=key==='partial',q=questions[key],index=asks.length,op0=ops.length
   const tag=String(round).padStart(3,'0')+'-'+slot+'-'+key
   if(!full){
    assert.equal(await js("$('.pr-compose pre').textContent"),line)
    await click("$('.pr-compose textarea')")
    await js("$('.pr-compose textarea').select();true")
    if(q)await send('Input.insertText',{text:q})
    else if(await js("$('.pr-compose textarea').value"))for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8})
    await until("$('.pr-compose textarea').value==="+JSON.stringify(q))
   }
   const xy=await coords("btn('"+(full?'整篇速读':'发送')+"')")
   await move('mouseMoved',...xy);await delay(80)
   const area=await evalFn(armUI,full)
   const pre=(await wc.capturePage()).crop(area)
   const z={area,frames:[]};watch=z
   const t0=mono()
   await move('mousePressed',...xy,1)
   const up=mono()
   await move('mouseReleased',...xy,1)
   const sent=mono()
   await until("window.sampleInfo.raf.some(r=>r.body&&r.visible&&r.enabled)")
   await delay(110)
   watch=null
   const ui=await js('finalRead()'),f=ui.final
   const end=(await wc.capturePage()).crop(area)
   const ask=asks[index]
   assert(ask&&ask.status==='ok'&&asks.length===index+1&&ask.at>=t0&&ask.question===q,'ask isolation')
   const a=ask.result
   assert.equal(ui.n,slot-1)
   assert.equal(ui.gesture.length,2)
   assert(ui.gesture.every(g=>g.trusted)&&f.visible&&f.enabled)
   assert.equal(f.q,full?'整篇速读':'第 1 页 · '+(q||'摘录原文'))
   assert.equal(f.body,a.refusal||a.facts[0].text)
   const crop=(img,r)=>img.crop({...r,x:r.x-area.x,y:r.y-area.y})
   const regions={first:f.first,last:f.last,body:f.bodyRect,complete:f.article,...(f.link?{cite:f.link}:{})}
   const diff=(p,b)=>{
    assert.equal(p.length,b.length)
    let count=0,dark=0
    for(let i=0;i<p.length;i+=4){if(p[i]!==b[i]||p[i+1]!==b[i+1]||p[i+2]!==b[i+2])count++;if(p[i+2]<155)dark++}
    return {count,dark}
   }
   const target={},control={},timing={},frames=[]
   for(const [name,r] of Object.entries(regions)){
    target[name]=crop(end,r).toBitmap()
    control[name]=diff(target[name],crop(pre,r).toBitmap())
   }
   const emit=(label,img)=>fs.writeFileSync(out('frames/'+tag+'-'+label+'.png'),crop(img,f.article).toPNG())
   emit('pre',pre);emit('final',end)
   for(const [i,row] of z.frames.entries()){
    const matches={}
    for(const [name,r] of Object.entries(regions)){
     const rem=diff(target[name],crop(row.img,r).toBitmap()).count
     matches[name]=rem
     if(!rem&&row.at>=ask.end&&control[name].count&&control[name].dark&&timing[name]===undefined)timing[name]=row.at-t0
    }
    emit(i,row.img)
    frames.push({at:row.at,dt:row.at-t0,cost:row.cost,dirty:row.dirty,matches})
   }
   const result={key,slot,tag,q,xy,t0,up,sent,doc:doc.handle,worker:workers.at(-1),ui,area,ask,control,frames,timing,over:!!z.over,chars:[...f.body].length,distinct:[...new Set(ui.states.map(s=>s.row.body))]}
   log('display',result)
   let jump=null
   if(f.link){
    assert(f.clickable)
    const n=ops.length
    await click("all('.pr-history article').at(-1).querySelector('.pr-ref')")
    await until("$('[data-page=\"0\"] .pr-flash')")
    const resolve=ops.slice(n).find(x=>x.op==='resolve')
    const ink=await evalFn(({end})=>{
     const el=$('[data-page="0"]'),r=el.getBoundingClientRect(),img=el.querySelector('img')
     const marks=[...el.querySelectorAll('.pr-flash')].map(m=>{const p=m.getBoundingClientRect();return [p.left,p.top,p.right,p.bottom,+getComputedStyle(m).opacity]})
     const c=document.createElement('canvas'),w=c.width=img.naturalWidth,h=c.height=img.naturalHeight,ctx=c.getContext('2d')
     ctx.drawImage(img,0,0)
     const data=ctx.getImageData(0,0,w,h).data
     let total=0,covered=0
     const outside=[]
     for(let j=Math.floor(120*h/500);j<Math.ceil(155*h/500);j++)for(let i=Math.floor(48*w/600);i<(end+2)*w/600;i++){
       if(data[(j*w+i)*4]>145)continue
       total++
       const x=r.x+(i+.5)*r.width/w,y=r.y+(j+.5)*r.height/h
       if(y>65&&y<innerHeight&&marks.some(([l,t,u,b,o])=>o>0&&x>=l&&x<u&&y>=t&&y<b))covered++
       else if(outside.length<32)outside.push([x,y,data[(j*w+i)*4]])
     }
     return {total,covered,marks,outside,rect:[r.x,r.y,r.width,r.height],w,h}
    },input)
    const [x,y,w,h]=ink.rect
    const [l,t,u,b,o]=ink.marks[0]
    const deviation=Math.max(Math.abs(l-x-w*50/600),Math.abs(u-x-w*input.end/600),Math.abs(t-y-h*(500-371)/500),Math.abs(b-y-h*(500-351.8)/500))
    jump={resolve,ink,deviation,allInk:ink.total===ink.covered,ok:resolve?.status==='ok'&&resolve.snapshot===a.citations[0].snapshot.snapshotId&&resolve.raw===line&&ink.total>50&&ink.covered>0&&ink.marks.length===1&&o>0&&deviation<1}
   }
   const supported=['partial','quote','find'].includes(key)
   const verified=f.refs===1&&a.facts.length===1&&a.citations.length===1&&a.facts[0].references.join(',')==='1'&&a.citations[0].number===1&&a.citations[0].snapshot.raw===line&&a.citations[0].snapshot.sha256===input.sha&&a.citations[0].snapshot.parts[0].page0===0&&a.coverage[0].read.includes(a.citations[0].snapshot.parts[0].blockId)
   const quality=supported?!!(verified&&jump?.ok&&f.body===line&&(!full||!a.complete&&a.coverage[0].reason==='visual'&&f.label.includes('部分覆盖'))):key==='negative'?!!a.refusal&&!f.refs&&!a.facts.length:!!(key==='short'&&f.body==='5 mg'&&verified)
   const valid=!!(!z.over&&Object.keys(regions).every(k=>timing[k]>0)&&ui.raf.some(r=>r.body===f.body&&r.visible&&r.enabled&&(!f.link||r.clickable)))
   log('score',{tag,key,slot,valid,quality,verified,refusal:!!a.refusal,jump,ops:ops.slice(op0),timing,chars:result.chars})
   if(mode==='smoke')assert(valid&&(!supported||quality),'smoke '+tag)
   await delay(140)
 }
 fs.mkdirSync(out('frames'))
 const keys=Object.keys(questions)
 const total=mode==='smoke'?1:30
 for(let i=0;i<total;i++){
  for(let j=0;j<6;j++){
   round++
   const n=(j+i)%6
   const pair=[keys[n],keys[n===5?5:(n+1+i%4)%5]]
   const name=n===5?'partial':'plain'
   input=samples[name]
   safe()
   assert(!active.size&&!inflight)
   const open0=opened
   log('plan',{pair,name})
   await click("$('[data-testid=\"library-entry-"+name+".pdf\"]')",2)
   await until("$('[data-page=\"0\"] img')?.naturalWidth",7000)
   await delay(260)
   assert.equal(opened,open0+1)
   assert.equal(active.size,1)
   if(n!==5)await pointSelect()
   await delay(120)
   await runAsk(pair[0],1)
   await until("!$('.pr-flash')")
   await delay(120)
   await runAsk(pair[1],2)
   await click("$('.pr-root header button')")
   await until("!$('.pr-root')")
   for(let t=0;t<60&&(active.size||inflight);t++)await delay(25)
   assert(!active.size&&!inflight&&closed===opened)
   await delay(300)
   log('closed',{started,exited,opened,closed})
  }
 }
 assert.deepEqual(workers,replies)
 assert.equal(workers.length,round)
 safe();verify()
 log('done',{mode,started,exited,opened,closed,denied,asks:asks.length})
 app.exit(0)
}
app.whenReady().then(run).catch(fail)
