const {spawnSync}=require('child_process'),p=require('path'),f=require('fs'),assert=require('assert/strict')
const {first,q,verify,seeds,prefix}=require('./rc.cjs')
assert.ok(['P4','P4b','F5'].includes(prefix))
const stress=process.argv[2]==='stress'
const source=stress?p.resolve('.tmp/pr001-front-9db7d541/stress4b'):first
function verifyStress(){
 if(!stress)return
 const {sha}=require('./gold.cjs')
 const seal=require('./rc.cjs').seal
 const manifest=Object.fromEntries(f.readdirSync(source,{recursive:true}).filter(x=>f.statSync(p.join(source,x)).isFile()).map(x=>[x,sha(f.readFileSync(p.join(source,x)))]))
 assert.deepEqual(manifest,{...seal,'probe\\exercise.cjs':'b9e385cd587692e4ce13ed389fef20184feb29b75833ddd3f59ffee3bfec5cbf'})
 const original=Object.fromEntries(['library/stress.pdf','run.json','same-color-0.png','same-color-1.png'].map(n=>[n,sha(f.readFileSync(p.join(source,'../test49',n)))]))
 return {manifest,original}
}
const stressInput=verifyStress()
const flags={focus:'--focus',stress:'--stress',rows:'--history --rows',visibility:'--visibility',history:'--history',repeat:'--history --repeat',from3:'--history --from3',scroll:'--scroll'}[process.argv[2]]
assert.ok(flags)
const dir=f.mkdtempSync(p.join(q,'p')),user=p.join(dir,'u')
console.log(dir)
const before=seeds()
const env={...process.env,APPDATA:dir,LOCALAPPDATA:dir,TEMP:dir,TMP:dir,TMPDIR:dir,USERPROFILE:dir,QA_USER:user,QA_EXEC:process.execPath,QA_SCRIPT:p.join(source,'probe/run.cjs')}
delete env.ELECTRON_RENDERER_URL
const cmd='$env:ELECTRON_RUN_AS_NODE=$null; & $env:QA_EXEC $env:QA_SCRIPT $env:QA_USER '+flags+' | Out-String; exit $LASTEXITCODE'
const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',cmd],{env,windowsHide:true,encoding:'utf8',timeout:150000})
const after=seeds()
if(stress){assert.deepEqual(verifyStress(),stressInput)
 const pdfHash=require('./gold.cjs').sha(f.readFileSync(p.join(user,'library/stress.pdf')))
 f.writeFileSync(p.join(dir,'stress.json'),JSON.stringify({stressInput,pdfHash},null,2))
 assert.equal(pdfHash,stressInput.original['library/stress.pdf'])
}
f.writeFileSync(p.join(dir,'launch.json'),JSON.stringify({cmd,result,script:env.QA_SCRIPT,before,after},null,2))
verify(first)
assert.deepEqual(after,before)
assert.equal(result.status,0)
const events=require(p.join(user,'run.json'))
console.log(events.at(-1));assert.equal(events.at(-1).outbound,0)
