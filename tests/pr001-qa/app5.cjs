// Materialize the reviewed five-only guarded harness. This script never launches Electron.
const p=require('path'),f=require('fs'),a=require('assert/strict'),{sha}=require('./gold.cjs')
const {first,prefix,verify,seal,q}=require('./seal5.cjs')
a.equal(prefix,'F5');verify(first)
const ref=p.resolve('.tmp/pr001-app-check'),home=p.join(q,'app5')
const pinned={'run.ps1':'427be1b32a149cd8bc87a60a2e41d0c3ff50bafa41e7e9db432e2a95c0382d57','Hidden.cs':'9c7f122d07bca5254684624c3304b9c4f9f6cd85c6d5d5879216f86c06883685','guard.cjs':'29a4b1e54312bd958c1ce94df8152b6d3c5623b61a0643c6b085f56a4b00d1b8','boot.cjs':'c3ed66c68ced819d0e7991f41a5a64588b699ab5de6dd8b5a9aa5b1780002c51','exercise.cjs':'80767a190470bafa1b6488759d839d086bdfbd1fb7766eb004d04b748955466a','rff2ceef/edits.json':'f4a0360b47e42e8fde140d7fae58458028981b12716950e6e0e2db831fe49779'}
const files={}
for(const [n,h] of Object.entries(pinned)){
 const b=f.readFileSync(p.join(ref,n));a.equal(sha(b),h,n)
 files[n]=b.toString('utf8')
}
const edits=JSON.parse(files['rff2ceef/edits.json'])
delete files['rff2ceef/edits.json']
const xtra=[
 ['mainWindow.webContents.openDevTools({ mode: "detach" });','throw Error("no devtools");'],
 ['remoteTray = new Tray(icon);','throw Error("no tray");'],
 ['const controlOrigin = process.env.NEXUS_CONTROL_ORIGIN || "";','const controlOrigin = "";'],
 ['if (!data?.background) showDesktop();','throw Error("no second instance");'],
 ['void sendCronRunEmail(app.getPath("userData"), run2, title, {','throw Error("no email"); void sendCronRunEmail(app.getPath("userData"), run2, title, {']
]
let bundle=f.readFileSync(p.join(first,'main/index.js'),'utf8')
for(const {from,to,count} of [...edits,...xtra.map(([from,to])=>({from,to,count:1}))]){
 a.equal(bundle.split(from).length-1,count,from);bundle=bundle.replaceAll(from,to)
}
a.ok(!/mainWindow\.(show|focus|restore|moveTop)\(|show: true|requestSingleInstanceLock|new Tray\(|\.openDevTools\(|shell\.openExternal\(/.test(bundle))
a.equal(bundle.split('new BrowserWindow(').length,2)
const agent="import '../guard.cjs';\r\n"+f.readFileSync(p.join(first,'main/agent-host.js'),'utf8')
const mainHash=sha(bundle),agentHash=sha(agent)
let ps=files['run.ps1'].replace('$project=(Get-Item $base).Parent.Parent.FullName','$qa=(Get-Item $base).Parent.FullName\n$project=(Get-Item $qa).Parent.Parent.FullName\nif ($qa -ne "$project\\.tmp\\pr001-qa") {throw "QA path"}')
 .replace('pr001-front-9db7d541\\paired4b','pr001-perf-622197ea\\five')
 .replace('2c7383aefe3674017b494aeac70ebaec1b58fc030577b4cb0bab0f1333a7df13','995f8d6b9b33d5066e3cba8ef48d7ad665eb134b599b28a7ed7e65ea7d85bed4')
 .replace('$root="$base\\r','$root="$qa\\r')
 .replace('task_cc15b10b70c1','task_73a4da2b60a1')
 .replace('@($base,"$project\\','@($qa,$base,"$project\\')
 .replace(' Write-LocalText $main $script:bundle',xtra.map(([x,y])=>" Edit-Copy '"+x+"' '"+y+"'").join('\n')+'\n Write-LocalText $main $script:bundle')
 .replace(' $exitCode=[Hidden]',[
 ' if ($copies.Count -ne 77 -or $diff.Count -ne 21) {throw "Guard counts"}',
 ' if ((Get-LocalSha $main) -ne "'+mainHash+'" -or (Get-LocalSha $agent) -ne "'+agentHash+'"){throw "Patched hashes"}',
 ' if ((Get-Originals) -ne $before) {throw "Sources"}',
 ' if ($env:PR001_QA_REVIEW -ne "five-safe") {Write-Output "STATIC ONLY";return}',
 ' $exitCode=[Hidden]'].join('\n'))
files['exercise.cjs']=files['exercise.cjs'].replace("open.layout==='native4'","open.layout==='native5'").replace('Reader-DiJ6ggX0.js','Reader-CvCBmXlw.js').replace("assert(trace.some(t=>t.allow&&t.asset===","assert(trace.some(t=>t.allow&&t.asset==='index-BuUoUG7C.js'))\n assert(trace.some(t=>t.allow&&t.asset===")
files['boot.cjs']=files['boot.cjs'].replace("import('./main/index.js').catch(fail)",[
 "assert.equal(hash(fs.readFileSync(p.join(__dirname,'main/index.js'))),'"+mainHash+"')",
 "assert.equal(hash(fs.readFileSync(p.join(__dirname,'main/agent-host.js'))),'"+agentHash+"')",
 "assert.equal(hash(fs.readFileSync(p.join(__dirname,'main/paper-worker.js'))),'"+seal['main\\paper-worker.js']+"')",
 "assert.equal(hash(fs.readFileSync(p.join(__dirname,'main/chunks/layout-D9dDxQei.js'))),'"+seal['main\\chunks\\layout-D9dDxQei.js']+"')",
 "assert(!process.env.ELECTRON_RUN_AS_NODE)",
 "import('./main/index.js').catch(fail)"].join('\n'))
files['guard.cjs']=files['guard.cjs'].replace('if(inside(f,root))return','if(inside(f,root))return').replace('if(!root||','if(!root||!/^r[a-f0-9]{7}$/.test(path.basename(root))||path.basename(path.dirname(root))!==\'pr001-qa\'||')
const hashes={}
for(const [name,code] of Object.entries(files))if(name!=='run.ps1'){
 hashes[name]=sha(code)
 ps=ps.replace(' $exitCode=[Hidden]',' $exitCode=[Hidden]')
 ps=ps.replace('if(-not (\'Hidden\' -as [type]))', 'if((Get-LocalSha "$base\\'+name+'") -ne "'+hashes[name]+'"){throw "Guard hash"}\n if(-not (\'Hidden\' -as [type]))')
}
files['run.ps1']=ps
a.equal(edits.length,16)
a.ok(!ps.includes('paired4b'))
a.ok(!files['Hidden.cs'].includes('SwitchDesktop'))
a.ok(files['exercise.cjs'].includes("layout==='native5'"))
f.mkdirSync(home,{recursive:true})
for(const [n,v] of Object.entries(files)){
 const file=p.join(home,n)
 if(f.existsSync(file))a.equal(sha(f.readFileSync(file)),sha(v))
 else f.writeFileSync(file,v,{flag:'wx'})
}
const check={mainHash,agentHash,pinned,hashes,script:sha(ps)}
console.log(check)
f.writeFileSync(p.join(q,'app5-check-'+Date.now()+'.json'),JSON.stringify(check,null,2))
