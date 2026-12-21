const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs'),{q,prefix,first,verify,seal}=require('./seal5.cjs'),{spawnSync}=require('child_process')
a.equal(prefix,'F5')
const root=p.dirname(first),dir=f.mkdtempSync(p.join(q,'z')),user=p.join(dir,'u'),legacy=process.argv[2]==='legacy'
console.log(dir)
const known={'probe/run.cjs':'e9f49af86a8d3ef2b6a8e9ef2fd88755ad167f21d16b02b2894d89e5e29e53d7','instrument.cjs':'b7d03e29cc679d0cba04a68197efad548e2407b00b26696900fa8dd2752f874d','qa.cjs':'54b78a6bdaa440963dae74547e08775235f51a2d87d3c000f88c5b3ef7a42811','proof.cjs':'2ad12710ddd51852479c37120d9a8b02d8dcb5511c90f59736c23711449bdbc6'}
const files=[...Object.keys(known),'probe/sample.pdf','probe/long.pdf','legacy4/library/stress.pdf']
const hist='legacy4/private-paper-v1'
for(const file of f.readdirSync(p.join(root,hist),{recursive:true}))if(/\.(snapshot|jsonl)$/.test(file))files.push(p.join(hist,file))
const stamp=base=>Object.fromEntries(files.map(file=>[file,sha(f.readFileSync(p.join(base,file)))]))
const before=stamp(root)
for(const [file,h] of Object.entries(known))a.equal(before[file],h)
for(const n of files){const target=p.join(dir,n);f.mkdirSync(p.dirname(target),{recursive:true});f.copyFileSync(p.join(root,n),target,f.constants.COPYFILE_EXCL)}
const five=p.join(dir,'five')
f.cpSync(first,five,{recursive:true})
verify(five);a.deepEqual(stamp(dir),before)
const env={...process.env,APPDATA:dir,LOCALAPPDATA:dir,TEMP:dir,TMP:dir,TMPDIR:dir,USERPROFILE:dir,QA_USER:user,QA_EXEC:process.execPath,QA_SCRIPT:p.join(dir,'probe/run.cjs')}
delete env.ELECTRON_RENDERER_URL
const cmd='$env:ELECTRON_RUN_AS_NODE=$null; & $env:QA_EXEC $env:QA_SCRIPT $env:QA_USER --off --five --qa --proof'+(legacy?' --legacy --from=legacy4':'')+' | Out-String; exit $LASTEXITCODE'
const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',cmd],{env,windowsHide:true,encoding:'utf8',timeout:180000})
const after=stamp(root)
f.writeFileSync(p.join(dir,'launch.json'),JSON.stringify({cmd,result,before,after},null,2))
verify(first);verify(five);a.deepEqual(after,before);a.deepEqual(stamp(dir),before)
const log=require(p.join(user,'run.json')),find=name=>log.filter(e=>e.name===name)
console.log(result.status,log.at(-1))
a.equal(result.status,0);a.equal(log.at(-1).outbound,0)
const forks=find('fork'),exits=find('child exit'),runtime=find('runtime')
a.ok(forks.length&&runtime.length)
for(const r of runtime)a.equal(r.layout,'native5')
for(const x of forks){
 a.equal(x.file,p.join(five,'main/paper-worker.js'));a.equal(x.sha,seal['main\\paper-worker.js'])
 a.ok(find('child reply').some(e=>e.pid===x.pid));a.ok(exits.some(e=>e.pid===x.pid))
}
console.log('pids',forks.map(e=>e.pid),'exit',exits.length,'runtime',runtime.length)
