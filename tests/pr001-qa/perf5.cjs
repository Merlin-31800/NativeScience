const {svc,rootDir,p,f,open,scoped,page,id,ok,save,assert,sha,ports,run}=require('./base.cjs')
const {spawn}=require('child_process')
const bytes=f.readFileSync('.tmp/pr001-fixtures/load-q8Obmv/long-300.pdf')
assert.equal(sha(bytes),'2ab1a65e2c09dd9217b33109d5d2663ef664270e88ff143ab87efbff90e59d64')
f.writeFileSync(p.join(rootDir,'long-300.pdf'),bytes)
const report={version:process.env.QA_VERSION,worker:ports.worker,workerHash:sha(f.readFileSync(ports.worker)),bytes:bytes.length,when:new Date().toISOString()}
const now=()=>performance.now(),delay=ms=>new Promise(r=>setTimeout(r,ms))
const query={mode:'summary',question:'',source:'document'}
async function until(fn){const t=now();while(!fn()){if(now()-t>6000)throw Error('timeout');await delay(5)}}
async function main(){
 let t=now()
 const doc=await open('long-300.pdf'),c=scoped(doc),s=svc.sessions.get(doc.handle),child=s.parser.child
 Object.assign(report,{open:now()-t,pid:child.pid,layout:doc.layout,pages:doc.pages})
 assert.equal(doc.pages,300);assert.equal(doc.layout,report.version==='P4'?'native4':'native5')
 const monitor=spawn('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',
 '$p=Get-Process -Id '+child.pid+' -ErrorAction Stop; while(-not $p.HasExited){$p.Refresh();[Console]::WriteLine([string]$p.WorkingSet64+[char]44+[string]$p.PeakWorkingSet64);Start-Sleep -Milliseconds 35}'],{windowsHide:true,cwd:run,env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:run,TMP:run,APPDATA:run,LOCALAPPDATA:run,USERPROFILE:run}})
 let buf=''
 monitor.stderr.on('data',d=>f.appendFileSync(p.join(run,'monitor-err.log'),d));monitor.stdout.on('data',d=>buf+=d);const ended=new Promise(resolve=>monitor.on('close',resolve))
 await until(()=>buf.includes('\n'))
 t=now();await page(c,0);report.first=now()-t
 let progress=0
 t=now();const reply=ok(await c('ask',query,undefined,r=>progress=r.done))
 Object.assign(report,{summary:now()-t,progress,coverage:reply.coverage.length,read:reply.coverage.filter(x=>x.read.length).length,complete:reply.complete,cache:s.cache.size,layouts:s.layouts.size})
 await delay(75);t=now();await c('close');await until(()=>child.exitCode!==null||child.signalCode!==null)
 report.monitor=await ended
 const rows=buf.trim().split(/\r?\n/).map(line=>line.split(',').map(Number))
 save('memory',rows)
 Object.assign(report,{peak:Math.max(...rows.map(r=>r[1]))/1048576,samples:rows.length,closed:now()-t,afterClose:[svc.sessions.size,s.cache.size,s.layouts.size,s.snapshots.size,svc.queue.stats]})
 save('perf',report)
 const next=await open('long-300.pdf'),d=scoped(next),ns=svc.sessions.get(next.handle),kid=ns.parser.child
 let done=0,asked,ack
 const target=id()
 const pending=d('ask',{...query,requestId:target},undefined,r=>{done=r.done;if(done>=25&&!asked){asked=now();ack=d('cancel',{target})}})
 const reply2=await pending
 const elapsed=now()-asked
 const cancelled=ok(await ack).cancelled
 await until(()=>svc.queue.stats.active===0)
 const stopped=kid.exitCode!==null||kid.signalCode!==null
 await d('close');await until(()=>kid.exitCode!==null||kid.signalCode!==null)
 report.cancel={done,cancelled,code:reply2.error?.code,elapsed,stoppedBeforeClose:stopped,exitAfterClose:now()-asked,after:[svc.sessions.size,ns.cache.size,ns.layouts.size,ns.snapshots.size,svc.queue.stats]}
 save('perf',report)
 console.log(report.summary,report.peak,report.read,report.cancel)
 assert.equal(report.coverage,300);assert.equal(report.read,300);assert.equal(cancelled,true);assert.equal(reply2.error?.code,'CANCELLED')
}
main().catch(e=>{console.error(e);report.error=e.stack;save('perf',report);process.exitCode=2}).finally(()=>svc.revoke())