const {app,BrowserWindow,session,clipboard,ipcMain}=require('electron')
const {first,q,verify,seal}=require('./seal.cjs'),{expected,layout,assess}=require('./mask.cjs'),{make,sha}=require('./gold.cjs')
const f=require('fs'),p=require('path'),assert=require('assert/strict'),user=process.argv[2],eq=assert.deepEqual
assert.equal(p.dirname(p.dirname(user)),q);f.mkdirSync(user)
app.setPath('userData',user);app.setPath('sessionData',user);app.setPath('logs',user)
app.commandLine.appendSwitch('disable-background-networking');app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
app.commandLine.appendSwitch('force-device-scale-factor','1')
app.commandLine.appendSwitch('disable-renderer-backgrounding');app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
const companion=process.env.QA_COMPANION==='1',alt=require('./companion.cjs')
const lib=p.join(user,'library'),build=p.join(q,require('./seal.cjs').prefix),events=[],tests=[],net=[],copies=[],seen=new Map()
if(['V5','F5','V6','F7','F7B'].includes(process.env.QA_VERSION))require('./seal.cjs').track(user)
verify(build);const gold=make(lib);f.writeFileSync(p.join(lib,'layout.pdf'),layout)
if(companion)f.writeFileSync(p.join(lib,'companion.pdf'),alt.bytes)
if(['restricted7','contrast5','light5','bind5','old5'].includes(process.env.QA_CASE))require('./contrast5.cjs').setup(lib)
if(['save7','chain7','resume7','extra7','range7','tj5','edge6','chain6','range6'].includes(process.env.QA_CASE))require('./tj5.cjs').setup(lib)
if(process.env.QA_CASE==='long7')require('./long7.cjs').setup(user,lib)
if(process.env.QA_CASE==='save7')require('./save7.cjs').setup(user,lib)
if(process.env.QA_CASE==='ctrl7')require('./ctrl7.cjs').setup(lib)
if(process.env.QA_CASE==='same4')require('./same4.cjs').setup(lib)
if(['ipc4','screen4','shadow4'].includes(process.env.QA_CASE))require('./ink4.cjs').setup(lib)
if(['restricted7','resume7','bind5','old5','repeat4','shadow4','legacy4'].includes(process.env.QA_CASE))require('./'+process.env.QA_CASE+'.cjs').setup(user,lib)
if(process.env.QA_CASE==='edge'){const bytes=f.readFileSync(p.join(q,'run-o3x2Wt/library/visibility.pdf'));eq(bytes,Buffer.from(require('./visibility.cjs'),'latin1'));f.writeFileSync(p.join(lib,'visibility.pdf'),bytes)}
if(['review','upgrade'].includes(process.env.QA_CASE))require('./upgrade.cjs').setup(user)
if(process.env.QA_CASE==='extended')require('./extended.cjs').setup(lib)
const save=(name,obj)=>f.writeFileSync(p.join(user,name+'.json'),JSON.stringify(obj,null,2))
const wait=t=>new Promise(r=>setTimeout(r,t))
let win,wc,js,shot
function finish(e){
 save('evidence',{events,tests,net,copies,error:e?.stack,visible:win?.isVisible()})
 app.exit(e?2:tests.every(x=>x.pass)&&!net.length?0:1)
}
process.on('uncaughtException',finish)
setTimeout(()=>finish(Error('timeout')),100000).unref()
const test=(key,actual,wanted)=>{let pass=true;try{eq(actual,wanted)}catch{pass=false}tests.push({key,actual,wanted,pass});save('tests',tests)}
async function start(){
 const dest=p.join(user,'renderer');f.cpSync(p.join(build,'renderer'),dest,{recursive:true})
 const html=p.join(dest,'index.html'),bundle=p.join(dest,'assets',require('./seal.cjs').bundle),code=f.readFileSync(bundle,'utf8')
 const needle='jsxRuntimeExports.jsx(App, {})'
 eq(code.split(needle).length,2)
 f.writeFileSync(bundle,code.replace(needle,'jsxRuntimeExports.jsx(LibraryView, {onBackToChat:()=>{}})'))
 const fakeWrite=s=>{copies.push(s)}
 Object.defineProperty(clipboard,'writeText',{value:fakeWrite,writable:false,configurable:false})
 assert.equal(require('electron').clipboard.writeText,fakeWrite)
 const {LibraryService,registerLibraryIpc,registerPaperIPC}=require(p.join(build,'probe/ipc.cjs'))
 const control={workspace:process.env.QA_CASE==='repeat4'?'fixture':'qa-shell'}; const original=ipcMain.handle.bind(ipcMain)
 ipcMain.handle=(channel,fn)=>original(channel,async(e,r)=>{
 if(r?.op==='copy')assert.equal(require('electron').clipboard.writeText,fakeWrite)
 const reply=process.env.QA_CASE==='long7'?await require('./long7.cjs').through(control,r,()=>fn(e,r),save):process.env.QA_CASE==='save7'?await require('./save7.cjs').through(control,r,()=>fn(e,r),save):await fn(e,r),v=reply.result
 if(r?.op==='freeze'&&reply.ok)seen.set(v.snapshotId,v.raw)
 const item={inputPage:r?.op==="getPage"?{...r,handle:typeof r.handle}:undefined,channel,op:r?.op,id:r?.requestId,gen:r?.generation,ok:reply.ok,status:reply.error?.code,page:r?.page0,scale:r?.scale,rotation:r?.rotation,raw:v?.raw,hash:v?.sha256,source:r?.source,submitted:Array.isArray(r?.source)?r.source.map(id=>seen.get(id)):undefined,facts:v?.facts,scope:v?.snapshotId||r?.snapshotId,parts:r?.parts,notes:v?.notes?.map(n=>[n.body,n.snapshot.raw]),quads:v?.fragments?.map(t=>t.quad)}
 if(v?.png&&process.env.QA_CASE==='back'){
 const buf=require('electron').nativeImage.createFromBuffer(Buffer.from(v.png)).toBitmap()
 item.ink=buf.filter((v,j)=>j%4===0&&v<255).length
 }
 if(['chain7','resume7','extra7'].includes(process.env.QA_CASE)&&v){item.omissions=v.omissions;item.joined=v.joined;if(v.omissionLinks)item.links=v.omissionLinks}
 if(['chain7','resume7','extra7','chain6'].includes(process.env.QA_CASE)&&v){if(v.fragments)item.fragments=v.fragments;if(v.citations)item.cites=v.citations.map(x=>({n:x.number,raw:x.snapshot.raw,fragments:x.snapshot.fragments}))}
 if(v?.layout)item.layout=v.layout
 if(['V5','F5','V6','F7','F7B'].includes(process.env.QA_VERSION)&&r?.op==='open'&&reply.ok)eq(v.layout,process.env.QA_VERSION.startsWith('F7')?'native7':process.env.QA_VERSION==='V6'?'native6':'native5')
 if(v?.history)item.history=v.history
 if(r?.op==='readHistory')item.review=v
 if(control.historyReason&&r?.op==='readHistory'){const reason=control.historyReason;control.historyReason=null;events.push({injected:reason});return {...reply,result:{status:'restricted',reason}}}
 if(control.lagHistory&&r?.op==='readHistory'){control.lagHistory=false;events.push({injected:'history wait 500',revision:v?.revision,noteId:v?.noteId});await wait(500)}
 if(control.ambiguous&&r?.op==='resolve'){control.ambiguous=false;events.push({injected:'AMBIGUOUS',raw:v?.raw});return {...reply,ok:false,result:undefined,error:{code:'AMBIGUOUS',message:'QA-AMBIGUOUS'}}}
 if(v?.blocks)item.blocks=v.blocks.map(b=>[b.text,b.quad])
 if(v?.transform)item.transform=v.transform
 events.push(item);save('ipc',events)
 if(control.inject&&r.op==='freeze'){
 const how=control.inject;delete control.inject
 events.push({injected:how,request:r.requestId})
 if(how==='fault')return {...reply,ok:false,error:{code:'AMBIGUOUS',message:'QA-fault'}}
 await wait(1300)
 }
 return reply
 })
 const loaded=[]
 session.defaultSession.webRequest.onBeforeRequest((r,cb)=>{
 const cancel=!/^(file|blob|data):/.test(r.url)
 if(cancel)net.push(r.url.split(':')[0])
 if(r.url.startsWith('file:'))loaded.push(p.basename(r.url))
 cb({cancel})
 })
 const preload=p.join(build,'preload/index.mjs'),worker=p.join(build,'main/paper-worker.js')
 win=new BrowserWindow({show:false,useContentSize:true,enableLargerThanScreen:true,width:1440,height:1780,webPreferences:{offscreen:true,sandbox:false,contextIsolation:true,preload,backgroundThrottling:false}})
 win.on('show',()=>finish(Error('visible')))
 const library=new LibraryService({rootDir:lib})
 registerLibraryIpc(()=>win,library);const revoke=registerPaperIPC(()=>win,()=> control.workspace||'qa-shell',html,{library,worker})
 wc=win.webContents;wc.on('paint',()=>{});wc.on('preload-error',(_,s,e)=>finish(e))
 await wc.loadFile(html)
 wc.debugger.attach('1.3')
 save('version',{preload:sha(f.readFileSync(preload)),ipc:seal['probe\\ipc.cjs'],worker:sha(f.readFileSync(worker)),renderer:sha(code),child:loaded})
 wc.on('did-finish-load',()=>{});const send=(m,d)=>wc.debugger.sendCommand(m,d)
 js=s=>wc.executeJavaScript(s)
 const resize=async(width,height)=>{win.setContentSize(width,height);await wait(300);eq(await js('[innerWidth,innerHeight,devicePixelRatio]'),[width,height,1])}
 const capture=async()=>await wc.capturePage()
 shot=async label=>{const screen=await capture();f.writeFileSync(p.join(user,label+'.png'),screen.toPNG());return screen}
 const until=async(expr,n=120)=>{for(let i=0;i<n;i++){if(await js('Boolean('+expr+')'))return;await wait(35)}throw Error('timeout '+expr)}
 await js("window.$=s=>document.querySelector(s);window.all=s=>Array.from(document.querySelectorAll(s));window.btn=t=>all('.pr-root button').find(b=>b.innerText.trim()===t&&b.offsetWidth);true")
 const mouse=(type,x,y,options={})=>send('Input.dispatchMouseEvent',{type,x,y,...options})
 const click=async(expr,count=1)=>{
 await until('('+expr+')?.offsetWidth')
 const [x,y]=await js("(()=>{const b="+expr+";b.scrollIntoView({block:'nearest'});const r=b.getBoundingClientRect();if(!b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))throw Error('covered '+b.innerText);return [r.x+r.width/2,r.y+r.height/2]})()")
 for(let i=1;i<=count;i++){await mouse('mousePressed',x,y,{button:'left',buttons:1,clickCount:i});await mouse('mouseReleased',x,y,{button:'left',buttons:0,clickCount:i})}
 await wait(60)
 }
 const button=t=>click("btn('"+t+"')")
 const loadedPage=n=>until("$('[data-page=\""+n+"\"] img')?.naturalWidth")
 const open=async name=>{await click("$('[data-testid=\"library-entry-"+name+".pdf\"]')",2);await loadedPage(0);await wait(260)}
 const close=async()=>{await click("$('.pr-root header button')");await until("!$('.pr-root')");await wait(150)}
 const keyboard=async(key,code=key)=>{for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:key==='Tab'?9:27})}
 const drag=async(a,b,reverse=false,W=400,H=350)=>{
 const points=await js('('+function(a,b,W,H){return [a,b].map(([n,x,y])=>{
 const box=document.querySelector('[data-page="'+n+'"]').getBoundingClientRect()
 return [box.x+x*box.width/W,box.y+(1-y/H)*box.height]})}+')(...'+JSON.stringify([a,b,W,H])+')')
 if(reverse)points.reverse()
 const [[x,y],[u,v]]=points
 events.push({input:'drag',points})
 await mouse('mouseMoved',x,y)
 await mouse('mousePressed',x,y,{button:'left',buttons:1,clickCount:1})
 for(let i=1;i<=24;i++)await mouse('mouseMoved',x+(u-x)*i/24,y+(v-y)*i/24,{button:'left',buttons:1})
 await mouse('mouseReleased',u,v,{button:'left',buttons:0,clickCount:1})
 await wait(180)
 }
 const preview=()=>js("$('.pr-preview pre')?.textContent")
 const type=async s=>{await click("$('textarea[aria-label=笔记正文]')");await send('Input.insertText',{text:s});await wait(80)}
 if(['long7','ctrl7','restricted7','save7','chain7','resume7','extra7','range7','tj5','edge6','chain6','range6','contrast5','light5','timing5','cycle5','bind5','old5','same4','ipc4','screen4','repeat4','shadow4','legacy4','deep','extended','focus','edge','review','number','native2','upgrade'].includes(process.env.QA_CASE)){
 const ctx={revoke,win,wc,js,open,close,shot,click,button,drag,type,until,loadedPage,preview,resize,keyboard,send,control,test,save,events,copies,wait,lib,gold,user}
 await require('./'+process.env.QA_CASE+'.cjs')(ctx);save('resources',{loaded,visible:win.isVisible(),outbound:net});return
 }
 await open(companion?'companion':'layout');await loadedPage(1)
 save('loaded',{loaded,rendererBefore:sha(code),rendererAfter:sha(f.readFileSync(bundle)),preload:sha(f.readFileSync(preload)),worker:sha(f.readFileSync(worker)),ipc:seal['probe\\ipc.cjs'],visible:win.isVisible(),url:wc.getURL(),dpr:await js('devicePixelRatio')})
 eq(events.find(x=>x.op==='open').hash,sha(companion?alt.bytes:layout))
 if(!companion){
 await until("all('nav img').filter(i=>i.naturalWidth).length===2")
 test('QA03-thumbnails',await js("all('nav img').filter(i=>i.naturalWidth).length"),2)
 const four=await js('('+ (async function(){
 const api=window.electronAPI.paperReader,call=(op,d)=>api.invoke({version:1,requestId:crypto.randomUUID(),generation:0,revision:'',op,...d})
 const grant=await call('authorize',{entry:'layout.pdf'}),r=await call('open',grant.result)
 const {handle,generation,revision}=r.result,scope={handle,generation,revision},results=[]
 for(const page0 of [0,1])for(const scale of [.15,1,1.333,2]){
 const v=await call('getPage',{...scope,page0,scale,rotation:0})
 results.push([page0,scale,v.ok&&v.result.png.length>0&&v.result.blocks.some(b=>b.text===(page0?'STARTTWO':'ENDONE'))])
 }
 await call('close',scope);return results
 }).toString()+')()')
 save('four',four)
 for(const [n,z,ok] of four)test('QA03-'+n+'-'+z,ok,true)
 }
 if(process.env.QA_CASE==='tabs')return require('./tabs.cjs')({js,open,close,shot,click,button,drag,type,until,loadedPage,preview,resize,keyboard,send,test,save,events,wait,companion})
 if(process.env.QA_CASE==='back')return require('./back.cjs')({js,open,close,shot,click,button,drag,type,until,loadedPage,preview,resize,keyboard,send,test,save,events,wait,gold,copies})
 const records=[]
 for(const entry of (companion?alt.cases:expected.cases.filter(x=>x.kind))){
 const [first,last]=(entry.order||[]).map(n=>expected.lines.find(l=>l.id===n))
 const a=entry.a||[first.page0,first.rect[0]+1,first.baseline[1]+4],b=entry.b||[last.page0,last.rect[2]-1,last.baseline[1]+4]
 for(const reverse of [false,true]){
 const key=entry.id+(reverse?'-reverse':'-forward')
 const select=async()=>drag(a,b,reverse)
 await select();const text=await preview()
 await shot(key);test(key+' preview',text,entry.raw)
 if(!text)continue
 const initialCopies=copies.length,asked=events.filter(e=>e.op==='ask').length
 await click("all('.pr-preview button').find(b=>b.innerText.startsWith('复制'))")
 test(key+' copy-port',copies.slice(initialCopies),[entry.tsv??entry.raw])
 await click("$('.pr-preview .pr-primary')")
 await until("$('.pr-compose pre')")
 test(key+' attach',[await js("$('.pr-compose pre').textContent"),events.filter(e=>e.op==='ask').length],[entry.raw,asked])
 await button('发送');await wait(160)
 const query=events.filter(e=>e.op==='ask').at(-1)
 test(key+' submit',[query?.submitted,query?.facts?.map(t=>t.text).join('\n')],[[entry.raw],entry.raw])
 if(key==='columns-forward'){
 await click("$('.pr-ref')");await until("$('.pr-flash')")
 const marker=await js("(()=>{const a=$('.pr-flash').getBoundingClientRect(),b=$('.pr-sheet').getBoundingClientRect();return [(a.x-b.x)/b.width,(a.y-b.y)/b.height]})()")
 test('citation',Math.abs(marker[0]-(companion?.1:.075))<.003&&Math.abs(marker[1]-(companion?.14:.28))<.02,true)
 await shot('citation');await keyboard('Escape')
 }
 await select();await button('添加笔记');await type(key);await button('保存')
 await until("all('.pr-history article p').some(e=>e.textContent==='"+key+"')")
 const persisted=await js("all('.pr-history article').find(a=>a.querySelector('p').textContent==='"+key+"').querySelector('pre').textContent")
 test(key+' save',persisted,entry.raw);records.push([key,entry.raw])
 await button('Chat')
 }
 }
 await close();await open(companion?'companion':'layout');await button('笔记')
 await until("$('.pr-history article pre')")
 const notes=()=>js("all('.pr-history article').map(a=>[a.querySelector('p').textContent,a.querySelector('pre').textContent])")
 test('reopen',await notes(),records)
 await shot('reopen')
 await resize(2300,4080)
 await click("$('[aria-label=顺时针旋转]')")
 for(let i=0;i<4;i++)await click("$('[aria-label=放大]')")
 await until("btn('200%')");await loadedPage(0);await loadedPage(1);await wait(500)
 await click("all('.pr-history article').find(a=>a.querySelector('p').textContent==='cross-forward').querySelector('button')")
 await until("all('.pr-flash').length===2")
 const bounds=await js("all('.pr-sheet').map(s=>{const a=s.getBoundingClientRect(),b=s.querySelector('.pr-flash').getBoundingClientRect();return {x:a.x,y:a.y,w:a.width,h:a.height,flash:[b.x-a.x,b.y-a.y,b.right-a.x,b.bottom-a.y]}})")
 save('bounds',bounds)
 const on=await shot('highlight')
 await until("!$('.pr-flash')")
 await wait(180);const off=await shot('faded')
 const {width,height}=on.getSize()
 const metrics=companion?[]:assess(bounds,on.toBitmap(),off.toBitmap(),width,height)
 save('mask',metrics)
 for(const m of metrics){test('ink-'+m.page,[m.miss,m.over],[0,0]);test('css-'+m.page,m.cssError<=1,true)}
 test('fade',await js("all('.pr-flash').length"),0)
 await resize(390,900)
 await click("$('.pr-sidebtn')");await wait(120)
 test('drawer-focus',await js("$('.pr-root aside').contains(document.activeElement)"),true)
 await click("$('.pr-history article button')");await until("$('.pr-return')")
 await click("$('.pr-return')");await wait(120)
 test('return-focus',await js("document.activeElement===$('.pr-history article button')"),true)
 const tabTrace=[]
 for(let i=0;i<records.length+2;i++){await keyboard('Tab');await wait(30);tabTrace.push(await js("[document.activeElement.tagName,document.activeElement.className,document.activeElement.innerText?.slice(0,25),$('.pr-root aside').contains(document.activeElement)]"))}
 save('focus',tabTrace)
 test('tab-limited',tabTrace.every(r=>r[3]),true)
 await shot('drawer')
 await keyboard('Escape');await wait(100)
 test('escape-focus',await js("document.activeElement===$('.pr-sidebtn')"),true)
 await resize(1440,1780);await close()
 await open('blind');await loadedPage(1)
 await js("$('.pr-scroll').scrollTop=500");await wait(260)
 await drag([1,37,684],[1,82,624],false,600,800)
 test('QA01',await preview(),gold.left)
 await shot('blind-tri')
 if(await preview())await click("$('[aria-label=清除选择]')")
 await button('整篇速读');await until("$('.pr-history article')")
 const hidden=await js("$('.pr-history article').innerText")
 test('QA02-summary',hidden.includes(gold.never),false)
 await shot('blind-summary')
 await close();eq(win.isVisible(),false);eq(net,[])
}
app.whenReady().then(start).then(()=>finish(),async e=>{try{await shot('error');save('state',{text:await js('document.body.innerText.slice(-900)')})}catch{}finish(e)})