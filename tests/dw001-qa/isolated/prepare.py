"""Adapt read-only isolation harness for a separately sealed DW copy."""
import sys,json,hashlib,shutil,re
from pathlib import Path
here=Path(__file__).resolve().parent
P=here.parents[2]
source=P/'.tmp/pr001-word-audit'
assert re.fullmatch('dw001-qa-[a-z0-9-]+',sys.argv[1])
q=P/'.tmp'/sys.argv[1]
assert q.resolve()==q
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def get(name,h):
    p=source/name
    assert sha(p)==h
    return p.read_text(encoding='utf8')
def write(name,s):
    with (q/name).open('x',encoding='utf8') as f:f.write(s)
seal=sha(q/'seal.json')
assert seal==sys.argv[2]
n=len(json.loads((q/'seal.json').read_bytes()))
ps=get('run.ps1','201fbc9202142220dff37a202bae8add31162e44f8e4e8202de1d044be5f882e')
boot=get('boot.cjs','45f47247baab68f1b5cd0429694de748cfb2031ee7dca9a4177128e4f1c46f8f')
guard=get('guard.cjs','a6090e59a76e4bc207f6d4470c9c9c8c937839f3bbd91dd6cb91c69bfa9e5838')
hidden=get('Hidden.cs','1359f47ab32c90315e3b359fc1e3c465e25124c94588d926837d0c8b56b6fcb5')
def cut(s,left,right,body):
    i=s.index(left)
    return s[:i]+body+s[s.index(right,i+len(left)):]
ps=cut(ps,'param(','$ErrorActionPreference',r"""param([ValidateSet('repeat','cross','rich','base','blocks-192','blocks-193','bad-crc','truncated','missing-rel','saved')]$doc='repeat',[ValidateSet('save','new','dry','conflict','library','fail','open','ai','review','pane','keys','format','cancel','clean','early')]$mode='save',[ValidateSet(1280,1440)]$width=1440,[string]$prior='')
$kind='app';$entry='ui';$version='rebuilt'
""")
ps=cut(ps,'$src=switch','$utf=',r"""$src="$base\base\out"
$manifest="$base\seal.json"
$expect='SEAL'
$exe="$project\node_modules\electron\dist\electron.exe"
$folder=if($doc -like 'blocks-*'){'boundary'}else{'shared'}
$fixtures="$project\tests\dw001-qa"
$fixture="$fixtures\$folder\$doc.docx"
$docHash=(Get-Content "$fixtures\$folder\files.json" -Encoding utf8 -Raw | ConvertFrom-Json)."$doc.docx".sha256
if($doc -eq 'saved'){
 if($prior -notmatch '^r[a-f0-9]{7}$' -or $mode -ne 'open'){throw 'prior'}
 $fixture="$base\$prior\result.docx"
 $docHash=(Get-Content "$base\$prior\pass.json" -Encoding utf8 -Raw|ConvertFrom-Json).output
 if(!(Test-Path "$base\$prior\checked.json")){throw 'prior not checked'}
}
if((Get-LocalSha "$fixtures\shared\files.json") -ne '851b74a59429b8f293f14c3cf2720e6b801d49ad345c9f50097ad801dfa7ed6f'){throw 'fixtures'}
""".replace('SEAL',seal).replace('if((Get-LocalSha "$fixtures\\shared\\files.json")','if((Get-FileHash "$fixtures\\shared\\files.json").Hash'))
ps=ps.replace('$pdf','$fixture').replace('$items.Count -notin 69,80','$items.Count -ne '+str(n))
ps=ps.replace(',$exe,"$project\\package.json","$project\\package-lock.json","$project\\bun.lock"',',$exe')
ps=cut(ps," if($kind -eq 'shell'){"," foreach($f in 'guard.cjs'",r""" [IO.File]::Copy($fixture,"$root\Sidebar7QX\case.docx")
 if($mode -eq 'conflict'){
   if($doc -ne 'base'){throw 'conflict'}
   [IO.File]::Copy("$fixtures\shared\external.docx","$root\external.docx")
 }
""")
ps=ps.replace(",'shell.cjs'","").replace('pr001-isolated','dw001-isolated')
ps=ps.replace(' Write-LocalText $main $script:bundle',r""" Edit-Copy 'width: 1280,' "width: $width,"
 if($width -eq 1440){Edit-Copy 'height: 850,' 'height: 900,'}
 Write-LocalText $main $script:bundle""")
ps=cut(ps,' Write-LocalText $agent',' Write-LocalText "$root\\edits.json"',r""" $agentText=[IO.File]::ReadAllText($agent)
 if($mode -in 'dry','clean'){
   $old='case "test.document":'
   if([regex]::Matches($agentText,[regex]::Escape($old)).Count -ne 1){throw 'hook'}
   $new='case "test.document": if (p.command==="qa-dry") return wordTools.find(t=>t.name==="docx_apply_ops").execute({filePath:process.cwd()+"/case.docx",ops:[{op:"deleteBlocks",target:{nodeType:"docParagraph"}}],dryRun:true},{workspaceRoot:process.cwd()});'
   $agentText=$agentText.Replace($old,$new)
   $diff+=@([ordered]@{from=$old;to=$new;count=1})
 }
 Write-LocalText $agent ("import '../guard.cjs';"+[Environment]::NewLine+$agentText)
""")
ps=ps.replace('MODE=$mode','MODE=$mode; DOC=$doc; QA_WIDTH="$width"; QA_PRIOR="$prior"')
ps=ps.replace('$block=((',"""if($mode -in 'dry','clean'){$vars.NEXUS_HOST_SMOKE='1'}
 $block=((""")
ps=ps.replace('task_cdefc5753932','task_49acc5168151').replace('--disable-gpu ','--disable-gpu --lang=zh-CN --disable-background-timer-throttling ')
boot=boot.replace("'showOpenDialog',",'')
boot=cut(boot,' dialog.showSaveDialog='," log=require('./guard",r""" dialog.showOpenDialog=async(w,opts)=>{
  assert.equal(w,BrowserWindow.getAllWindows()[0]);assert.equal(opts.filters[0].extensions[0],'docx')
  const filePath=p.join(root,'Sidebar7QX','case.docx')
  log('picker',{file:'case.docx'});return {canceled:false,filePaths:[filePath]}
 }
 let saves=0
 dialog.showSaveDialog=async(w,opts)=>{
  assert.equal(w,BrowserWindow.getAllWindows()[0]);assert.equal(opts.filters[0].extensions[0],'docx')
  const filePath=p.join(root,'new.docx'),canceled=process.env.MODE==='new'&&saves++===0
  assert(!fs.existsSync(filePath));log('dialog',{canceled});return {canceled,filePath:canceled?undefined:filePath}
 }
""")
boot=cut(boot,"  if(channel==='docs:export-pdf'","  try{\n   const ret",r"""  if(channel.startsWith('docs:')){
   assert(row.main)
   row.file=typeof a==='string'?p.basename(a):undefined
   row.auto=args[2]===true
   row.bytes=args[1] instanceof ArrayBuffer?args[1].byteLength:undefined
   log('invoke',row)
  }
  if(channel==='agent:send-message'){
   log('syntheticPrompt',{prompt:a,extra:args.length});throw Error('QA_NO_MODEL')
  }
""")
boot=cut(boot,"   if(channel==='library:list')","   out('ipc',row)",r"""   if(channel.startsWith('docs:')){row.error=ret?.error;row.disk=ret?.hash;row.result=!!ret}
""")
boot=cut(boot," if(process.env.KIND===","import('./main/index.js')"," ")
boot=boot.replace('app.disableHardwareAcceleration()',"""app.disableHardwareAcceleration()
 require('electron').nativeTheme.themeSource='light'
 ipcMain.on('docs:mcp-result',(_,x)=>log('mcp-result',{ok:x.ok,mutated:x.result?.mutated,error:x.error}))""")
boot=boot.replace("  wc.on('paint'", """  const send=wc.send.bind(wc)
  wc.send=(k,...args)=>{if(k==='docs:mcp-command')log('mcp',{command:args[0].command,dry:args[0].payload?.dryRun});return send(k,...args)}
  wc.on('paint'""")
guard=cut(guard,"if(role==='main')cp.fork=","const inside=","")
guard=guard.replace("if(inside(f,root))return","""if(inside(f,root)){
  if(write&&(/docx/i.test(f)||op.startsWith('rename')))log('fs-write',{op,file:path.relative(root,f)})
  if(write&&process.env.MODE==='fail'&&op.startsWith('rename')&&f.includes('case.docx'))throw Object.assign(Error('QA disk full'),{code:'ENOSPC'})
  return
 }""")
write('guard.cjs',guard)
write('boot.cjs',boot)
write('Hidden.cs',hidden.replace('PR001_','DW001_'))
ps=ps.replace("'clean','early'","'clean','early','accept','reject','acceptOne','rejectOne'").replace("or $mode -ne 'open'","or $mode -notin 'open','accept','reject','acceptOne','rejectOne'")
write('run.ps1',ps)
