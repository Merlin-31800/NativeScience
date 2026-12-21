// Read-only checks of the sealed main module. Never evaluate or import application code.
const f=require('fs'),p=require('path'),assert=require('assert/strict'),{sha}=require('./gold.cjs'),{q,prefix,verify,seal}=require('./rc.cjs')
assert.ok(['P4','P4b'].includes(prefix))
const dir=p.join(q,prefix);verify(dir)
const run=f.mkdtempSync(p.join(q,'guard-')),main=p.join(dir,'main/index.js')
const source=f.readFileSync(main,'utf8').split(/\r?\n/)
const signatures={
 visible:/show:\s*true|mainWindow\.(show|focus)\(/,
 external:/shell\.openExternal\(|sendCronRunEmail\(app|\.showOpenDialog\(/,
 host:/requestSingleInstanceLock|os\.homedir\(|new Notification\(/,
 config:/NEXUS_TEST_USERDATA|NEXUS_CONFIG_DIR|userData.*agent-config/,
 renderer:/mainWindow\.load(File|URL)\(/
}
const findings=Object.fromEntries(Object.entries(signatures).map(([name,re])=>[name,source.flatMap((s,i)=>re.test(s)?[{line:i+1,text:s.trim().slice(0,200)}]:[])]))
const load=f.readFileSync('.tmp/pr001-fixtures/load-q8Obmv/long-300.pdf')
assert.equal(sha(load),'2ab1a65e2c09dd9217b33109d5d2663ef664270e88ff143ab87efbff90e59d64')
const staging=p.join(run,'isolated'),env=Object.fromEntries(['USERPROFILE','TEMP','TMP','HOME','APPDATA','LOCALAPPDATA','NEXUS_TEST_USERDATA','NEXUS_CONFIG_DIR'].map(k=>[k,p.join(staging,k)]))
const budgets={first:2000,warm:150,hotJump:100,coldFeedback:100,coldJump:1000,selection:50,preview:100,commit:200,waitLock:20,holdLock:50,cancel:100,stop:2000,frame:20}
function perf(input){
 assert.ok(input.length)
 const groups=new Map(),ids=new Set()
 for(const r of input){
 assert.ok(r.id&&!ids.has(r.id));ids.add(r.id)
 assert.ok(['regular30','large300','scan'].includes(r.load)&&['cold','warm'].includes(r.cache)&&Object.hasOwn(budgets,r.scenario))
 assert.ok(r.build&&r.config&&r.clock==='monotonic'&&typeof r.ok==='boolean')
 const key=JSON.stringify([r.build,r.config,r.load,r.cache,r.scenario])
 if(!groups.has(key))groups.set(key,[])
 groups.get(key).push(r)
 }
 return Array.from(groups,([key,rows])=>{
 const metric=rows[0].scenario,n=rows.length
 const ms=rows.map(r=>r.ok&&Number.isFinite(r.ms)&&r.ms>=0?r.ms:Infinity).sort((a,b)=>a-b)
 const p95=ms[Math.ceil(.95*n)-1],failed=ms.filter(x=>!Number.isFinite(x)).length,long=ms.filter(x=>x>50).length
 const pass=n>=100&&!failed&&p95<=budgets[metric]&&(metric!=='stop'||ms.at(-1)<=2000)&&(metric!=='frame'||long/n<=.01)
 return {key,n,failed,p95:Number.isFinite(p95)?p95:'failed',long,pass}
 })
}
// Only pre-filtered local QA process events. No OS audit settings or system logs are opened here.
function egress(trace){
 const {root,pids,events,preDenied,postDenied,loss,complete}=trace
 assert.ok(Number.isInteger(root)&&root>0&&pids.includes(root)&&pids.every(Number.isInteger))
 const blocked=events.filter(e=>pids.includes(e.pid)&&['dns','tcp','udp','external-open'].includes(e.type))
 return {pass:preDenied===true&&postDenied===true&&loss===0&&complete===true&&!blocked.length,attempts:blocked.length}
}
const samples=Array.from({length:100},(_,i)=>({id:'q'+i,config:'test',build:'synthetic',load:'regular30',cache:'warm',scenario:'frame',clock:'monotonic',ok:true,ms:i===0?55:17}))
assert.equal(perf(samples)[0].pass,true)
assert.equal(perf(samples.slice(1))[0].pass,false)
assert.equal(perf([...samples.slice(0,99),{...samples.at(-1),ms:59}])[0].pass,false)
assert.equal(perf([...samples.slice(0,99),{...samples.at(-1),ok:false}])[0].pass,false)
const trace={root:1,pids:[1,2],events:[],preDenied:true,postDenied:true,loss:0,complete:true}
assert.equal(egress(trace).pass,true)
assert.equal(egress({...trace,loss:1}).pass,false)
assert.equal(egress({...trace,events:[{pid:2,type:'dns'}]}).pass,false)
const report={prefix,main:seal['main\\index.js'],findings,env,started:false,allowed:false,
 reasons:['Coordinator forbids launching main/index.js','Visible window and focus calls','No OS-enforced sandbox or verified egress monitor'],
 required:['fresh isolated local OS profile with no host mounts, credentials, IPC or clipboard','deny all OS network traffic including child processes before launch','capture only test process tree with independent dropped-event and deny controls','independently verified hidden/offscreen entry and dialog guard','no live concurrent build during sampling'],
 load:{bytes:load.length,MiB:load.length/1048576,sha:sha(load)},budgets,selfChecks:7}
if(process.argv[2]){
 const n=process.argv[2];assert.match(n,/^measure-[a-zA-Z0-9]+\.json$/)
 const path=p.join(q,n);assert.ok(!f.lstatSync(path).isSymbolicLink())
 const data=JSON.parse(f.readFileSync(path,'utf8'))
 if(data.performance)report.performance=perf(data.performance)
 if(data.trace)report.egress=egress(data.trace)
}
f.writeFileSync(p.join(run,'gate.json'),JSON.stringify(report,null,2));console.log(run,report.load,report.allowed)
