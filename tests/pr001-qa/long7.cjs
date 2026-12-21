const f=require('fs'),p=require('path'),a=require('assert/strict'),os=require('os'),crypto=require('crypto'),{app,nativeImage}=require('electron')
const {spawn}=require('child_process'),q=p.resolve('.tmp/pr001-qa'),d=p.resolve('.tmp/pr001-long-load'),v=p.join(d,'verify-20261219-035855-926'),filename='interference.pdf'
const hash=file=>{const h=crypto.createHash('sha256'),b=Buffer.alloc(512*1024),fd=f.openSync(file,'r');try{for(;;){const n=f.readSync(fd,b,0,b.length,null);if(!n)break;h.update(b.subarray(0,n))}}finally{f.closeSync(fd)}return h.digest('hex')}
const expected=require(p.join(d,'expected.json')),images=require(p.join(d,'images.json')),manifest=require(p.join(d,'manifest.json')),validated=require(p.join(v,'validated.json'))
const sha='f40985fd9aada811f6a3c1599ef790c554e99a95b508dac8b1e70cc2ee28ecba'
const now=()=>performance.now(),trace=[],rows=[],metrics=[],worker=[]
function setup(user,lib){
 a.equal(process.env.QA_VERSION,'F7B')
 a.ok(new Date()>new Date('2026-12-19T04:05:15+08:00'));a.equal(process.env.QA_LOAD7,'isolated')
 a.ok(os.freemem()>8*1024**3);const disk=f.statfsSync(q);a.ok(disk.bavail*disk.bsize>10*1024**3)
 a.equal(hash(p.join(d,'manifest.json')),'2f1196342e8b17cad143024940a60b194296c4fa51ec134e2c0f97691997f116')
 a.equal(hash(p.join(v,'validated.json')),'b49488c57bb83687eff3be751309c6f9cced173044f96a4322ab4b721f1e637f')
 for(const [n,h] of Object.entries(manifest.files))a.equal(hash(p.join(d,n)),h)
 a.deepEqual([manifest.seed,expected.seed,validated.pages,expected.pages.length,images.length,validated.sha,manifest.bytes],[20261219,20261219,300,300,300,sha,104707108])
 a.deepEqual(images,validated.all.map(s=>s.digest))
 for(const i of [1,150,300])a.equal(hash(p.join(v,i+'.png')),validated.all[i-1].png)
 const dst=p.join(lib,filename);f.copyFileSync(p.join(d,'library',filename),dst,f.constants.COPYFILE_EXCL)
 a.equal(hash(dst),sha);a.equal(f.statSync(dst).size,manifest.bytes)
 f.writeFileSync(p.join(user,'input.json'),JSON.stringify({when:new Date(),seed:expected.seed,sha,bytes:manifest.bytes,MiB:manifest.bytes/1048576,pages:expected.pages.length,images:images.length,env:{version:process.versions.electron,cpu:os.cpus()[0].model,logical:os.cpus().length,ram:os.totalmem(),platform:os.release()}}))
}
async function through(control,r,fn,save){
 const op=r?.op
 if(!op)return fn()
 const e={op,id:r.requestId,page:r.page0,scale:r.scale,begin:now()};trace.push(e)
 const reply=await fn()
 Object.assign(e,{ok:reply.ok,code:reply.error?.code,end:now()})
 if(reply.ok&&op==='open'){
 const {handle,generation,revision,layout,pages,sha256}=reply.result
 a.deepEqual([layout,pages,sha256],['native7',300,sha])
 control.scope={handle,generation,revision}
 Object.assign(e,{layout,pages,sha256})
 }
 if(op==='ask'||op==='cancel'){
 e.target=r.target;e.cancelled=reply.result?.cancelled
 if(reply.result?.coverage){control.answer=reply.result;save('summary',reply.result)}
 save('times',trace)
 }
 return reply
}
const ink=(buf,i)=>{
 const image=nativeImage.createFromBuffer(buf),bg=nativeImage.createFromPath(p.join(v,i+'.png'))
 a.deepEqual(image.getSize(),{width:600,height:800})
 const data=image.toBitmap(),ref=bg.toBitmap()
 const pt=expected.pages[i-1],samples=[...pt.lines,...pt.cells]
 const measure=(x,y,w,h)=>{let count=0;for(let yy=y;yy<y+h;yy++)for(let xx=x;xx<x+w;xx++)if(data[(yy*600+xx)*4+2]<190)count++;return count}
 const counts=samples.map(t=>measure(t.x,800-t.y-14,t.pt*(t.text.length+1),18))
 const grid=[...expected.gridX.map(x=>measure(x-1,579,2,106)),...expected.gridY.map(y=>measure(51,799-y,478,2))]
 const rgb=Buffer.alloc(480*241*3);let pos=0
 for(let y=259;y<500;y++)for(let x=50;x<530;x++)for(let j=2;j>=0;j--)rgb[pos++]=data[(600*y+x)*4+j]
 return {counts,grid,same:ref.equals(data),image:crypto.createHash('sha256').update(rgb).digest('hex'),png:crypto.createHash('sha256').update(buf).digest('hex')}
}
module.exports=async({user,lib,wc,js,click,button,close,control,wait,shot,send,resize,loadedPage,until,test,save})=>{
 const report={start:new Date(),pid:process.pid,features:app.getGPUFeatureStatus()}
 const proc=spawn('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',"$parent=Get-Process -Id $env:QA_ROOT_PID; $last=0;while(-not $parent.HasExited){try{if(($last++ % 12) -eq 0){$other=@(Get-CimInstance Win32_Process -Filter \"Name='electron.exe' OR Name='node.exe' OR Name='esbuild.exe'\"|Where-Object {($_.CommandLine -match 'pr001-|nexus-agent-main') -and $_.CommandLine -notmatch 'pr001-qa|tests.pr001.qa|--type=|m3.cjs' -and $_.ProcessId -ne $parent.Id -and $_.ParentProcessId -ne $parent.Id});if($other.Count){[Console]::WriteLine('overlap')}};if(Test-Path -LiteralPath 'fork7.json'){$id0=(Get-Content -LiteralPath 'fork7.json' -Raw|ConvertFrom-Json).pids[-1].pid;$child=Get-Process -Id $id0 -ErrorAction SilentlyContinue;[Console]::WriteLine([string]$id0+[char]44+[string]([long]$child.WorkingSet64))}}catch{};Start-Sleep -Milliseconds 80}"],{windowsHide:true,cwd:user,env:{...process.env,QA_ROOT_PID:String(process.pid)}})
 const lines=require('readline').createInterface({input:proc.stdout})
 let child={},guard=false
 lines.on('line',s=>{if(s==='overlap'){guard=true;report.guard='overlap'};if(!/^\d+,\d+$/.test(s))return;const [pid,bytes]=s.split(',').map(Number);child={pid,ws:bytes/1048576};worker.push({at:now(),...child})})
 const saveMonitor=()=>{save('memory',{metrics,worker});save('times',trace);save('load',report)}
 const cpu=()=>os.cpus().map(x=>x.times).reduce((s,t)=>[s[0]+t.idle,s[1]+Object.values(t).reduce((a,b)=>a+b,0)],[0,0])
 let last=cpu(),since=now(),busy=0
 const sample=()=>{
 const tree=app.getAppMetrics().map(m=>({pid:m.pid,type:m.type,ws:m.memory.workingSetSize/1024}))
 const extra=tree.some(m=>m.pid===child.pid)?0:child.ws||0
 const total=tree.reduce((a,b)=>a+b.ws,extra)
 const row={at:now(),free:os.freemem()/1048576,total,tree,extra}
 if(row.at-since>=1000){const c=cpu();row.cpu=1-(c[0]-last[0])/(c[1]-last[1]);last=c;since=row.at;busy=row.cpu>.95?busy+1:0;if(busy>=3){guard=true;report.guard='CPU'}}
 metrics.push(row)
 if((total>1638||row.free<6144||guard)&&!report.abort){
 report.abort=row;saveMonitor();proc.kill();app.exit(4)
 }
 return row
 }
 const timer=setInterval(sample,65)
 try{
 await resize(1280,860);await wait(650);report.base=sample().total
 await js('('+function(){const time=window.longT={}
 window.addEventListener('dblclick',()=>time.start=performance.now(),{once:true,capture:true})
 const onload=e=>{if(!e.target.matches?.('[data-page="0"] img'))return;document.removeEventListener('load',onload,true);time.load=performance.now()-time.start;requestAnimationFrame(()=>requestAnimationFrame(()=>time.raf=performance.now()-time.start))}
 document.addEventListener('load',onload,true)
 }+')()')
 report.activate=now();saveMonitor()
 await click("$('[data-testid=\"library-entry-interference.pdf\"]')",2)
 await until("window.longT.raf",370)
 report.first=await js('window.longT');await shot('first');report.capture=now()-report.activate
 test('pages',await js("$('.pr-bar').innerText.includes('/ 300')"),true)
 const invoke=(op,d)=>js('window.electronAPI.paperReader.invoke('+JSON.stringify({...control.scope,op,...d,requestId:crypto.randomUUID(),version:1})+')')
 for(const n of [0,149,299]){
 const target=expected.pages[n],t=now()
 if(n)await click("$('nav button[aria-label=\"第 "+(n+1)+" 页\"]')")
 await loadedPage(n);await wait(180)
 const page={i:n+1,arrival:now()-t,visible:await js('('+function(n){
 const img=$('[data-page="'+n+'"] img'),rect=img.getBoundingClientRect(),cv=document.createElement('canvas')
 const w=cv.width=img.naturalWidth,h=cv.height=img.naturalHeight,c=cv.getContext('2d');c.drawImage(img,0,0)
 const pix=c.getImageData(0,0,w,h).data;let ink=0,color=0
 for(let j=0;j<pix.length;j+=4){if(pix[j]<150)ink++;if(Math.abs(pix[j]-pix[j+2])>30)color++}
 return {w,h,ink,color,visible:rect.top<innerHeight&&rect.bottom>90}
 }+')('+n+')')}
 await shot('page-'+page.i)
 test('visible-'+n,page.visible.visible&&page.visible.ink>1000&&page.visible.color>5000,true)
 const request={page0:n,scale:1,rotation:0}
 const r=await invoke('getPage',request);a.ok(r.ok,JSON.stringify(r.error))
 const pg=r.result,buf=Buffer.from(pg.png)
 f.writeFileSync(p.join(user,page.i+'.png'),buf)
 page.ink=ink(buf,page.i);page.blocks=pg.blocks;page.hit=[];rows.push(page);save('pages',rows)
 test('pixels-'+n,[page.ink.counts.every(x=>x>3),page.ink.image,page.ink.same],[true,images[n],true])
 for(const t of [...target.lines,...target.cells]){
 const h=await invoke('hit',{page0:n,u:(t.x+4)/600,v:(t.y+4)/800})
 const b=pg.blocks.find(b=>b.blockId===h.result?.blockId)
 const val={text:t.text,x:t.x+4,y:t.y+4,got:b?.text,cell:b?.cell,code:h.error?.code};page.hit.push(val)
 test(page.i+'-'+t.x+'-'+t.y,t.box?[b?.text,b?.cell?.row,b?.cell?.col]:b?.text,t.box?[t.text,t.row,t.col]:t.text)
 }
 save('pages',rows)
 if(!n){
 await js("(()=>{const times=window.longFrames=[];function measure(t){times.push(t);if(times.length<40)requestAnimationFrame(measure)};requestAnimationFrame(measure)})()")
 await send('Input.dispatchMouseEvent',{type:'mouseWheel',x:540,y:460,deltaX:0,deltaY:870})
 await loadedPage(1);await wait(400);await shot('scroll')
 report.rafSamples=await js('window.longFrames')
 test('scroll',await js("(()=>{let r=$('[data-page=\"1\"] img').getBoundingClientRect();return r.top<innerHeight&&r.bottom>90})()"),true)
 }
 saveMonitor()
 }
 await button('整篇速读')
 await until("!!btn('取消')",60)
 await wait(250)
 report.beforeCancel=await js("$('.pr-root').innerText.match(/已读 .{1,18}/)?.[0]")
 await js("btn('取消').addEventListener('click',()=>{window.cancelStart=performance.now();function frame(){if($('.pr-toast')?.innerText.includes('已取消'))window.cancelFrame=performance.now()-window.cancelStart;else if(performance.now()-window.cancelStart<2000)requestAnimationFrame(frame)}requestAnimationFrame(frame)},{capture:true,once:true});true")
 report.cancelAt=now()
 await click("btn('取消')")
 await until("$('.pr-toast')?.innerText.includes('已取消')",70)
 report.feedbackUpper=now()-report.cancelAt
 for(let i=0;i<100&&!trace.find(v=>v.op==='ask')?.end;i++)await wait(20)
 test('cancel',trace.find(v=>v.op==='ask')?.code,'CANCELLED')
 await wait(230);report.cancelFrame=await js('window.cancelFrame');saveMonitor()
 report.retry=now();await button('整篇速读')
 for(let i=0;i<520&&!control.answer;i++)await wait(100)
 report.elapsed=now()-report.retry
 const ans=control.answer
 if(ans){
 const c=ans.coverage
 report.summary={complete:ans.complete,pages:c.length,read:c.reduce((s,v)=>s+v.read.length,0),pending:c.reduce((s,v)=>s+v.pending.length,0),visual:c.filter(v=>v.reason==='visual').length,failed:c.filter(v=>v.reason==='failed').length,refs:ans.citations.length}
 test('summary',c.length===300&&c.every((v,i)=>v.page0===i&&v.read.length>0)&&!ans.complete,true)
 await wait(300);await shot('summary')
 }else test('summary',null,300)
 await close();await wait(3000);report.after=sample().total
 report.peak=Math.max(...metrics.map(m=>m.total));report.delta=report.peak-report.base;report.workerPeak=Math.max(...worker.map(x=>x.ws))
 }finally{
 clearInterval(timer);proc.kill();report.end=new Date();saveMonitor()
 }
}
module.exports.setup=setup
module.exports.through=through