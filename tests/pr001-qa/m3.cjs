const {spawnSync}=require('child_process'),p=require('path'),f=require('fs'),assert=require('assert/strict')
const {first,q,verify,seal}=require('./seal.cjs')
const before=process.env.QA_VERSION==='focus-before'
const temp=process.env.QA_PROBE==='temp22',audit=temp?require('./compare.cjs'):null
const smoke=['smoke','word','bench','history'].includes(process.argv[2]),dir=f.mkdtempSync(p.join(q,smoke?'smoke-':'ui-')),user=p.join(dir,'user')
console.log(dir)
verify(first)
const source=temp?p.join(first,'../temp22'):before?p.join(first,'../focus-before'):first
if(before){
 const previous=require(p.join(first,'../first/seal.json'))
 const manifest={}
 for(const file of f.readdirSync(source,{recursive:true})){
 const target=p.join(source,file)
 if(!f.statSync(target).isFile())continue
 const hash=require('./gold.cjs').sha(f.readFileSync(target))
 manifest[file]=hash
 assert.ok(hash===previous[file]||hash===seal[file]||(file==='probe\\focus.cjs'&&hash==='570a930da3340c5daf0d1ef44f300560c5a1b05a3c931308b7583319c0791fb3'),file)
 }
 f.writeFileSync(p.join(dir,'before.json'),JSON.stringify(manifest,null,2))
}
const env={...process.env,APPDATA:dir,LOCALAPPDATA:dir,TEMP:dir,TMP:dir,USERPROFILE:dir,QA_CASE:process.argv[2],QA_COMPANION:(process.argv[2]==="blind"||(process.argv[2]==='tabs'&&process.env.QA_VERSION==='first'))?"1":"0",QA_USER:user,QA_EXEC:process.execPath,QA_SCRIPT:smoke?p.join(source,'probe/run.cjs'):p.resolve(__dirname,'ui.cjs')}
delete env.ELECTRON_RENDERER_URL
const cmd='$env:ELECTRON_RUN_AS_NODE=$null; & $env:QA_EXEC $env:QA_SCRIPT $env:QA_USER '+(process.argv[2]==='history'?'--history ':process.argv[2]==='word'?'--word ':process.argv[2]==='bench'?'--bench ':smoke&&process.env.QA_VERSION?.startsWith('focus')?'--focus ':'')+'| Out-String; exit $LASTEXITCODE'
const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',cmd],{env,windowsHide:true,encoding:'utf8',timeout:120000})
console.log(result.status,result.stdout,result.stderr?.slice(0,500))
f.writeFileSync(p.join(dir,'launcher.json'),JSON.stringify({cmd,result,script:env.QA_SCRIPT},null,2))
verify(first)
if(temp)assert.deepEqual(audit.stamp(),audit.data.old)
if(smoke&&process.argv[2]==='smoke'){
 const events=require(p.join(user,'run.json'))
 console.log(events.map(x=>[x.op||x.name,x.status]))
 assert.ok(events.some(x=>x.name==='smoke passed'&&!x.visible&&!x.outbound))
 for(const op of ['authorize','open','getPage','freeze','ask','resolve','saveNote','listNotes','close'])assert.ok(events.some(x=>x.op===op&&x.status==='ok'))
 const key=p.join('renderer','assets',before?'index-B1P9HU0V.js':require('./seal.cjs').bundle),code=f.readFileSync(p.join(source,key),'utf8')
 assert.equal(f.readFileSync(p.join(user,key),'utf8'),code.replace('jsxRuntimeExports.jsx(App, {})','jsxRuntimeExports.jsx(LibraryView, {onBackToChat:()=>{}})'))
}
assert.equal(result.status,0)