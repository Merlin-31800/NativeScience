'use strict'
const {app,BrowserWindow,ipcMain,session,clipboard,dialog,shell}=require('electron')
const fs=require('fs'),path=require('path'),crypto=require('crypto'),assert=require('assert/strict'),cp=require('child_process')
const dir=path.resolve(process.argv[2]||''),out=s=>path.join(dir,s),build=out('paired'),mode=process.argv[3]
const origin=path.resolve('.tmp/pr001-pair2-d58019a7/paired')
const rootHash='1b94b8dbbba4546d01bd9f10babe7c94c5cec7c8dd0b07fe47c32330d0be094d'
if(!/^rex7-[a-z0-9]{10}$/.test(path.basename(dir))||path.dirname(dir)!==path.resolve('.tmp/pr001-qa')||process.env.QA_REPLY_ROOT!==dir||process.argv.length!==4||process.env.ELECTRON_RUN_AS_NODE||!['smoke','sample'].includes(mode)||fs.existsSync(out('user'))||Date.now()<Date.parse('2026-12-19T17:34:00+08:00')||Date.now()>Date.parse('2026-12-19T17:53:00+08:00')){app.exit(3);return}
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
setTimeout(()=>fail(Error('window deadline')),330000).unref()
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
const {fixture,texts}=require('./extra-reply-fixture.cjs')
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
 for(const name of ['table','paragraphs']){
   const {pdf,...geometry}=await fixture(name==='table')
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
    if(op==='resolve'||op==='freeze'){meta.snapshot=a.result?.snapshotId;meta.fragments=a.result?.fragments;meta.tsv=a.result?.tsv}
    if(op==='getPage'&&a.ok&&r.scale>.2)log('paper',{blocks:a.result.blocks.map(b=>({id:b.blockId,text:b.text,quad:b.quad,cell:b.cell})),state:a.result.state})
    return a
   }finally{inflight--}
 })
 registerLibraryIpc(()=>win,library)
 registerPaperIPC(()=>win,()=>'qa-reply',html,{library,worker})
 const js=s=>wc.executeJavaScript(s)
 const safe=()=>assert(!denied&&!win.isVisible()&&!win.isFocused()&&wc.isOffscreen()&&BrowserWindow.getAllWindows().length===1&&utc()<Date.parse('2026-12-19T17:54:30+08:00'),'guard')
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
 let attached
 const pointSelect=async()=>{
   const [x,y,u]=await js("(()=>{const r=$('[data-page=\"0\"]').getBoundingClientRect();return [r.left+265*r.width/600,r.top+205*r.height/500,r.left+425*r.width/600]})()")
   await move('mouseMoved',x,y);await move('mousePressed',x,y,1)
   for(let i=1;i<=10;i++)await move('mouseMoved',x+(u-x)*i/10,y,1)
   await move('mouseReleased',u,y,1)
   await until("$('.pr-preview pre')")
   const preview=await js("$('.pr-preview pre').textContent"),freeze=ops.filter(m=>m.op==='freeze').at(-1)
   log('selection',{x,y,u,preview,freeze})
   assert.deepEqual(freeze.fragments.map(f=>f.text),['5','8'])
   await click("$('.pr-preview .pr-primary')")
   await until("$('.pr-compose pre')")
   attached=await js("$('.pr-compose pre').textContent")
   assert.equal(attached,freeze.raw)
 }
 const questions={lookup:'8时A组数值是多少？',diff:'8时B组减去A组的差值是多少？',reverse:'8时A组减去B组的差值是多少？',multi:''}
 const armUI=(full)=>{
  const old=new Set(all('.pr-history article')),send=btn(full?'整篇速读':'发送')
  const h=$('.pr-history'),rect=o=>{const r=o.getBoundingClientRect(),x=Math.floor(r.left),y=Math.floor(r.top);return {x,y,width:Math.ceil(r.right)-x,height:Math.ceil(r.bottom)-y}}
  const info=window.sampleInfo={gesture:[],states:[],raf:[],n:old.size}
  for(const k of ['pointerdown','click'])send.addEventListener(k,e=>info.gesture.push({k,trusted:e.isTrusted,x:e.clientX,y:e.clientY,t:performance.now()}),{once:true,capture:true})
  const snap=()=>{
    const arts=all('.pr-history article').filter(a=>!old.has(a))
    if(arts.length!==1)return null
    const el=arts[0],ps=[...el.querySelectorAll('p:not(.pr-question)')].filter(p=>!p.textContent.startsWith('图像未覆盖'))
    if(!ps.length||ps.some(p=>!p.firstChild?.data))return null
    const hit=r=>document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)
    const inn=r=>{const g=h.getBoundingClientRect();return r.x>=g.left-1&&r.y>=g.top-1&&r.x+r.width<=g.right+1&&r.y+r.height<=g.bottom+1&&r.y>=0&&r.y+r.height<=innerHeight}
    const parts=ps.map(p=>{
     const node=p.firstChild,glyph=i=>{const a=new Range();a.setStart(node,i);a.setEnd(node,i+1);return rect(a)}
     const first=glyph(0),last=glyph(node.length-1),style=getComputedStyle(p),block=rect(p)
     const visible=inn(block)&&style.visibility==='visible'&&+style.opacity>0&&p.contains(hit(first))&&p.contains(hit(last))
     return {text:node.data,block,first,last,visible,refs:[...p.querySelectorAll('.pr-ref')].map(r=>Number(r.textContent))}
    })
    const links=[...el.querySelectorAll('.pr-ref')].map(b=>{const r=rect(b);return {r,n:Number(b.textContent),inView:inn(r),hit:b.contains(hit(r)),enabled:!b.disabled}})
    return {parts,links,body:parts.map(p=>p.text).join('\n'),q:el.querySelector('.pr-question').textContent,label:el.querySelector('b').textContent,
     article:rect(el),scroll:h.scrollTop,height:h.scrollHeight,view:h.clientHeight,visible:parts.every(p=>p.visible),articleVisible:inn(rect(el)),
     enabled:!$('.pr-compose [role=status]')&&!btn(full?'整篇速读':'发送')?.disabled&&!!btn(full?'整篇速读':'发送'),
     clickable:links.length>0&&links.every(x=>x.inView&&x.hit&&x.enabled),refs:links.length}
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
   const full=key==='multi',q=questions[key],index=asks.length,op0=ops.length
   const tag=String(round).padStart(3,'0')+'-'+slot+'-'+key
   if(!full){
    assert.equal(await js("$('.pr-compose pre').textContent"),attached)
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
   await until("window.sampleInfo.raf.some(r=>r.body&&r.enabled)")
   await delay(110)
   watch=null
   const ui=await js('finalRead()'),f=ui.final
   const end=(await wc.capturePage()).crop(area)
   const ask=asks[index]
   assert(ask&&ask.status==='ok'&&asks.length===index+1&&ask.at>=t0&&ask.question===q,'ask isolation')
   const a=ask.result
   assert.equal(ui.n,slot-1)
   assert.equal(ui.gesture.length,2)
   assert(ui.gesture.every(g=>g.trusted)&&f.enabled)
   assert.equal(f.q,full?'整篇速读':'第 1 页 · '+q)
   assert.deepEqual(f.parts.map(p=>p.text),a.refusal?[a.refusal]:a.facts.map(n=>n.text))
   assert.deepEqual(f.parts.map(p=>p.refs),a.refusal?[[]]:a.facts.map(n=>n.references))
   log('dom',{tag,ui,ask,xy,t0,up,sent,area})
   const crop=(img,r)=>img.crop({...r,x:r.x-area.x,y:r.y-area.y})
   const regions={}
   if(f.parts[0].visible)regions.first=f.parts[0].first
   if(f.parts.at(-1).visible)regions.last=f.parts.at(-1).last
   if(f.articleVisible)regions.complete=f.article
   f.parts.forEach((p,i)=>{if(p.visible)regions['fact'+(i+1)]=p.block})
   f.links.forEach((l,i)=>{if(l.hit&&l.enabled&&l.inView)regions['ref'+(i+1)]=l.r})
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
   const emit=(label,img)=>fs.writeFileSync(out('frames/'+tag+'-'+label+'.png'),(f.articleVisible?crop(img,f.article):img).toPNG())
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
   const result={key,slot,tag,q,xy,t0,up,sent,doc:doc.handle,worker:workers.at(-1),ui,area,ask,regions,control,frames,timing,over:!!z.over,chars:f.parts.reduce((n,p)=>n+[...p.text].length,0),distinct:[...new Set(ui.states.map(s=>s.row.body))]}
   log('display',result)
   const jumps=[]
   for(let i=0;i<f.links.length;i++){
    const link=f.links[i],c=a.citations[i],snap=c.snapshot,fr=snap.fragments[0]
    const n=ops.length
    const scrollBefore=await js("$('.pr-history').scrollTop")
    await js("window.oldMark=$('.pr-flash');true")
    const center=await coords("all('.pr-history article').at(-1).querySelectorAll('.pr-ref')["+i+"]")
    const scrollAfter=await js("$('.pr-history').scrollTop")
    // Reuse only natural paint events between this existing press and the existing ink check.
    const beforeJump=await evalFn(q=>{
      const r=$('[data-page="0"]').getBoundingClientRect(),xs=q.map(a=>r.x+a[0]*r.width),ys=q.map(a=>r.y+(1-a[1])*r.height)
      const x=Math.floor(Math.min(...xs))-8,y=Math.floor(Math.min(...ys))-8
      return {area:{x,y,width:Math.ceil(Math.max(...xs))-x+8,height:Math.ceil(Math.max(...ys))-y+8},old:[...document.querySelectorAll('.pr-flash')].map(m=>{const b=m.getBoundingClientRect();return [b.left,b.top,b.right,b.bottom]})}
    },fr.quad)
    const jwatch={area:beforeJump.area,frames:[]}
    watch=jwatch
    const clickAt=mono()
    await press(center)
    await until("$('.pr-flash')&&$('.pr-flash')!==window.oldMark")
    await delay(115)
    watch=null
    const ink=await evalFn((table)=>{
     const el=$('[data-page="0"]'),r=el.getBoundingClientRect(),img=el.querySelector('img')
     const marks=[...el.querySelectorAll('.pr-flash')].map(m=>{const p=m.getBoundingClientRect();return [p.left,p.top,p.right,p.bottom,+getComputedStyle(m).opacity]})
     const c=document.createElement('canvas'),w=c.width=img.naturalWidth,h=c.height=img.naturalHeight,ctx=c.getContext('2d')
     ctx.drawImage(img,0,0)
     const data=ctx.getImageData(0,0,w,h).data
     const gold=table?[[257,284,285,308],[417,284,445,308],[257,214,285,238],[417,214,448,238]]:[0,1,2].map(i=>[80,364-120*i,270,389-120*i])
     const samples=gold.map(([l,b,u,t])=>{
       let total=0,covered=0
       for(let j=Math.ceil((500-t)*h/500);j<(500-b)*h/500;j++)for(let i=Math.ceil(l*w/600);i<u*w/600;i++){
        if(data[(j*w+i)*4]>145)continue
        total++
        const x=r.x+(i+.5)*r.width/w,y=r.y+(j+.5)*r.height/h
        if(y>65&&y<innerHeight&&marks.some(([l,t,u,b,o])=>o>0&&x>=l&&x<u&&y>=t&&y<b))covered++
       }
       return {total,covered}
     })
     return {samples,marks,w,h,rect:[r.x,r.y,r.width,r.height]}
    },!full)
    const resolve=ops.slice(n).find(x=>x.op==='resolve')
    const natural=jwatch.frames.map(({at,cost,img,dirty},idx)=>{
     const file='frames/'+tag+'-jump'+(i+1)+'-'+idx+'.png'
     fs.writeFileSync(out(file),img.toPNG())
     return {at,cost,file,dirty}
    })
    log('jumpPaint',{tag,n:i+1,clickAt,center,beforeJump,natural,over:!!jwatch.over,resolveEnd:resolve?.end,marks:ink.marks})
    const target=full?texts.indexOf(snap.raw):['5','8'].indexOf(snap.raw)
    const hit=ink.samples[target]
    const ok=resolve?.status==='ok'&&resolve.snapshot===snap.snapshotId&&resolve.raw===snap.raw&&snap.sha256===input.sha&&fr.frame.page0===0&&snap.fragments.length===1&&a.coverage.some(g=>g.page0===fr.frame.page0&&g.read.includes(fr.blockId))&&link.n===i+1&&c.number===i+1&&ink.marks.length===1&&hit?.total>10&&hit.covered===hit.total&&ink.samples.every((m,j)=>j===target||m.covered===0)
    jumps.push({target,ok,center,scrollBefore,scrollAfter,ink,resolve})
    log('jump',{tag,n:i+1,ok,target,ink,scrollBefore,scrollAfter})
   }
   const order=key==='lookup'?[0]:key==='diff'?[1,0]:key==='reverse'?[0,1]:[0,1,2]
   const values=[5,8],delta=values[order[0]]-values[order[1]]
   const signed=String(delta).replace('-','−')
   const gold=full?texts:key==='lookup'?['5']:[signed+' mg']
   const exact=full?f.parts.length===3&&texts.every((s,i)=>f.parts[i].text===s&&f.parts[i].refs.join(',')===String(i+1))&&a.complete:
    key==='lookup'?f.body==='5'&&f.parts[0].refs.join(',')==='1':f.body.endsWith(' = '+gold[0])&&f.parts[0].refs.join(',')==='1,2'&&a.facts[0]?.kind==='difference'
   const support=jumps.length===order.length&&jumps.every((j,i)=>j.ok&&j.target===order[i]&&(full||(j.resolve.fragments[0].cell.unit==='mg'&&j.resolve.fragments[0].cell.row===1&&j.resolve.fragments[0].cell.col===order[i]+1&&j.resolve.fragments[0].cell.rowLabel==='8时')))
   const valid=!z.over&&f.visible&&f.articleVisible&&Object.keys(regions).every(k=>timing[k]>0)&&(!f.refs||f.clickable)&&ui.raf.some(r=>r.body===f.body&&r.visible&&r.enabled&&(!f.refs||r.clickable))
   log('score',{tag,key,slot,valid,exact,support,refusal:a.refusal,order,gold,timing,chars:result.chars,jumps,ops:ops.slice(op0)})
   await delay(140)
 }
 fs.mkdirSync(out('frames'))
 const total=mode==='smoke'?1:10
 const pairs=mode==='smoke'?[['lookup','diff'],['reverse','lookup'],['multi','multi']]:[['lookup','diff'],['diff','lookup'],['multi','multi']]
 for(let i=0;i<total;i++)for(let j=0;j<3;j++){
   round++
   const pair=pairs[(i+j)%3],sample=pair[0]==='multi'?'paragraphs':'table'
   input=samples[sample]
   safe()
   assert(!active.size&&!inflight)
   const open0=opened
   log('plan',{pair,sample})
   await click("$('[data-testid=\"library-entry-"+sample+".pdf\"]')",2)
   await until("$('[data-page=\"0\"] img')?.naturalWidth",7000)
   await delay(260)
   assert.equal(opened,open0+1)
   assert.equal(active.size,1)
   if(sample==='table')await pointSelect()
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
 assert.deepEqual(workers,replies)
 assert.equal(workers.length,round)
 safe();verify()
 log('done',{mode,started,exited,opened,closed,denied,asks:asks.length})
 app.exit(0)
}
app.whenReady().then(run).catch(fail)