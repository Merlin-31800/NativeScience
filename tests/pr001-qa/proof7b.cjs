const f=require('fs'),p=require('path'),a=require('assert/strict'),{sha}=require('./gold.cjs'),{q,prefix,first,verify,seal}=require('./seal7b.cjs'),{spawnSync}=require('child_process')
a.equal(prefix,'F7B')
const root=p.dirname(first),dir=f.mkdtempSync(p.join(q,'z')),user=p.join(dir,'u')
console.log(dir)
const known={'probe/pages.cjs':'289fa9f9ac4422e5dad47762353cf9e40bd5388d8cd594d16b9665e169a826e7','pages.cjs':'523f3d3f62ba97d7f37a2a9ef37a0db3fba95fdae453ecef7c3f750262ad39ce','instrument.cjs':'b7d03e29cc679d0cba04a68197efad548e2407b00b26696900fa8dd2752f874d','tj.cjs':'bcfc3611843b754fd53d0fd59c3b93bd11560710cac8e0ac8ac677cd22793012','release.json':'1448098df4b11412bbdb5a201c21957c2e661b92e1a71dbf70f540bcb9ab25d9','proof.cjs':'2ad12710ddd51852479c37120d9a8b02d8dcb5511c90f59736c23711449bdbc6'}
const files=[...Object.keys(known),'probe/sample.pdf','probe/long.pdf']
// Launch only the approved synthetic TJ path.

const stamp=base=>Object.fromEntries(files.map(file=>[file,sha(f.readFileSync(p.join(base,file)))]))
const before=stamp(root)
for(const [file,h] of Object.entries(known))a.equal(before[file],h)
for(const n of files){const target=p.join(dir,n);f.mkdirSync(p.dirname(target),{recursive:true});f.copyFileSync(p.join(root,n),target,f.constants.COPYFILE_EXCL)}
const paired=p.join(dir,'paired')
f.cpSync(first,paired,{recursive:true})
verify(paired);a.deepEqual(stamp(dir),before)
const env={...process.env,APPDATA:dir,LOCALAPPDATA:dir,TEMP:dir,TMP:dir,TMPDIR:dir,USERPROFILE:dir,QA_USER:user,QA_EXEC:process.execPath,QA_SCRIPT:p.join(dir,'probe/pages.cjs')}
delete env.ELECTRON_RENDERER_URL
const args={controls:'--case=controls',hidden:'--first=7 --last=7',visible:'--first=7 --last=7 --case=visible'}[process.argv[2]];a.ok(args)
const cmd='$env:ELECTRON_RUN_AS_NODE=$null; & $env:QA_EXEC $env:QA_SCRIPT $env:QA_USER --off --proof --tj '+args+' | Out-String; exit $LASTEXITCODE'
const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',cmd],{env,windowsHide:true,encoding:'utf8',timeout:180000})
const after=stamp(root)
f.writeFileSync(p.join(dir,'launch.json'),JSON.stringify({cmd,result,before,after},null,2))
verify(first);verify(paired);a.deepEqual(after,before);a.deepEqual(stamp(dir),before)
const log=f.readFileSync(p.join(user,'events.jsonl'),'utf8').trim().split('\n').map(x=>JSON.parse(x)),find=name=>log.filter(e=>e.name===name)
console.log(result.status,log.at(-1))
a.equal(result.status,0);a.equal(log.at(-1).outbound,0)
const forks=find('fork'),exits=find('child exit'),runtime=find('runtime')
a.ok(forks.length&&runtime.length)
for(const r of runtime){a.equal(r.layout,'native7');a.equal(r.worker,p.join(paired,'main/paper-worker.js'));const f=forks.filter(x=>x.ms<r.ms).at(-1);a.ok(find('child reply').some(e=>e.pid===f.pid&&e.ms<r.ms))}
for(const x of forks){
 a.equal(x.file,p.join(paired,'main/paper-worker.js'));a.equal(x.sha,seal['main\\paper-worker.js'])
 const end=exits.find(e=>e.pid===x.pid);a.ok(end)
 if(!find('child reply').some(e=>e.pid===x.pid)){console.log('no reply',x.pid,end.ms-x.ms);a.equal(end.signal,'SIGTERM')}
}
console.log('pids',forks.map(e=>e.pid),'exit',exits.length,'runtime',runtime.length)
