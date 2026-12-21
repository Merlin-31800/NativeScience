param([ValidateSet(1280,1440)]$width=1440,[ValidateSet('save','manual','timer','blur','active','head','cold','rec','autoLate','manualLate','blurLate')]$mode='save',[ValidateSet('repeat','base','rich','tail','typed','nav','rate','branches','all')]$doc='repeat',[string]$prev='')
$ErrorActionPreference='Stop'
$project=(Get-Item $PSScriptRoot).Parent.Parent.Parent.FullName
$prior="$project\.tmp\dw001-qa-49acc516b"
$exe="$project\node_modules\electron\dist\electron.exe"
$qa=(Get-Item $PSScriptRoot).Parent.FullName
function Check-LocalFile($file,$expected){
 if((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Link'}
 if((Get-FileHash -LiteralPath $file).Hash -ne $expected){throw "Digest $file"}
}
function Read-Json($file){Get-Content $file -Raw -Encoding UTF8 | ConvertFrom-Json}
function Write-Json($file,$obj){[IO.File]::WriteAllText($file,($obj|ConvertTo-Json -Depth 9),(New-Object Text.UTF8Encoding($false)))}
Check-LocalFile $exe 'd6001225dce0df502929ab1ed85c5a9a24ce3e4ac86f6d2d7e4c9e55e5d146d3'
Check-LocalFile "$prior\Hidden.cs" '6b79528253f41758368ba00cd485281a46991311490e1417f8205d354a9f33d4'
Check-LocalFile "$prior\guard.cjs" 'ce74385c2183c30392d526f339e16fb6e0aed3596585f72ba13bb11eb58c8f5a'
$snapshot="$project\.tmp\dw001-qa-dx-fs2-12c507e0"
Check-LocalFile "$snapshot\seal.json" '3ddbd46df99b3c72a71f7396f1cbae6657cbf8686044b4c3bd22b56305b8c783'
Check-LocalFile "$snapshot\bin1\core.cjs" '8a7bbfa21ff9794224e586ae4e93b292b0a72f4a5345a9ae8b2905750c05ffec'
Check-LocalFile "$snapshot\bin1\entry.js" '8960dc1d4813ab5f0a571ee2295abab4a96d1b7b274137676b002cbeca8141db'
foreach($x in (Read-Json "$snapshot\seal.json").PSObject.Properties){Check-LocalFile "$snapshot\$($x.Name)" $x.Value}
Check-LocalFile "$qa\shared\files.json" '851b74a59429b8f293f14c3cf2720e6b801d49ad345c9f50097ad801dfa7ed6f'
if((Get-Item "$project\.tmp").Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Link'}
$base="$project\.tmp\dw001-qa-fs2-$([Guid]::NewGuid().ToString('N').Substring(0,10))"
$root="$base\r$width"
Write-Output $root
[void](New-Item -ItemType Directory -Path $base)
$build="$root\build"
foreach($dir in 'build\ui','build\snap\qa\shared','build\snap\qa\boundary','Sidebar7QX','tmp','data','home','local','cache','roaming','session','logs','dumps'){
 [void][IO.Directory]::CreateDirectory("$root\$dir")
}
$sources=[ordered]@{}
function Copy-LocalFile($source,$dest){
 $h=(Get-FileHash -LiteralPath $source).Hash
 Check-LocalFile $source $h
 [IO.File]::Copy($source,"$root\$dest")
 Check-LocalFile "$root\$dest" $h
 $sources[$dest]=@{source=$source;sha=$h}
}
Copy-LocalFile "$snapshot\bin1\core.cjs" 'build\core.cjs'
Copy-LocalFile "$snapshot\bin1\entry.js" 'build\ui\entry.js'
Copy-LocalFile "$PSScriptRoot\probe.cjs" 'build\probe.cjs'
Copy-LocalFile "$PSScriptRoot\index.html" 'build\ui\index.html'
foreach($n in 'repeat','cross','base','external','rich','bad-crc','missing-rel','truncated'){
 $f="$n.docx"
 Check-LocalFile "$qa\shared\$f" (Read-Json "$qa\shared\files.json").$f.sha256
 Copy-LocalFile "$qa\shared\$f" $f
}
foreach($k in 'rate','tail','branches'){
 $file,$expected=switch($k){
  rate {"$project\.tmp\dw001-qa-rate-49acc516\rate.docx";'b12e566f41f45345cdb2627b652408d492218f86c7290b4b1b3b4b08f5cef5eb'}
  tail {"$project\.tmp\dw001-qa-controls-12c507e0\rich-tail.docx";'4d52ac94c0a162f0dd86af682ab936536b785aa9c41b8c7e478c2cb2fab0e62a'}
  branches {"$project\.tmp\dw001-engine-e1882fa6\qa\extra\branches.docx";'759ae2d97c016687a6fc4ff11a9d0203de8f0adeef7fb621ba3ca6b593136e96'}
 }
 Check-LocalFile $file $expected
 Copy-LocalFile $file "$k.docx"
}
if($mode -eq 'cold'){
 if($prev -notmatch '^[a-f0-9]{10}$'){throw 'previous'}
 $before="$project\.tmp\dw001-qa-fs2-$prev\r$width"
 if(!(Test-Path "$before\checked.json")){throw 'not checked'}
 foreach($k in (Read-Json "$before\result.json").landed.PSObject.Properties){
  if($k.Name -notmatch '^[a-z0-9-]+$'){throw 'case'}
  Check-LocalFile "$before\$($k.Name).out.docx" $k.Value
  Copy-LocalFile "$before\$($k.Name).out.docx" "$($k.Name).cold.docx"
 }
}
Copy-LocalFile "$prior\guard.cjs" 'build\guard.cjs'
Copy-LocalFile "$prior\Hidden.cs" 'Hidden.cs'
Copy-LocalFile "$PSScriptRoot\pair.cjs" 'build\pair.cjs'
Copy-LocalFile $PSCommandPath 'pair.ps1'
Write-Json "$root\inputs.json" $sources
$vars=@{
 SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; SystemDrive=$env:SystemDrive; PATH="$env:SystemRoot\System32;$env:SystemRoot"; TEMP="$root\tmp"; TMP="$root\tmp"; TMPDIR="$root\tmp"; USERPROFILE="$root\home"; HOME="$root\home"; APPDATA="$root\roaming"; LOCALAPPDATA="$root\local"; XDG_CACHE_HOME="$root\cache"; USERNAME='fixture'; PR_ROOT=$root; QA_WIDTH="$width"; QA_CASE=$mode; QA_DOC=$doc; QA_PREV=$prev; ELECTRON_NO_ATTACH_CONSOLE='1'
}
$block=(($vars.Keys | Sort-Object | ForEach-Object {"$_=$($vars[$_])"}) -join [char]0)+[char]0
$launch='--disable-gpu --lang=zh-CN --disable-background-timer-throttling --noerrdialogs --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-sync --no-first-run --no-proxy-server --disable-quic --disable-features=MediaRouter,OptimizationHints --force-device-scale-factor=1 --host-resolver-rules="MAP * ~NOTFOUND" --user-data-dir="'+$root+'\data" --disk-cache-dir="'+$root+'\cache" --log-file="'+$root+'\logs\chrome.log" "'+$build+'\pair.cjs"'
Write-Json "$root\launch.json" @{args=$launch;env=$vars;task='task_6368b3fb9b60'}
$oldTemp=$env:TEMP
$oldTmp=$env:TMP
try{
 $env:TEMP=$env:TMP="$root\tmp"
 Add-Type -TypeDefinition ([IO.File]::ReadAllText("$root\Hidden.cs"))
 $exitCode=[Hidden]::Run($exe,$launch,$root,$block)
 Get-Content "$root\native.log"
 foreach($k in $sources.Keys){
   Check-LocalFile "$root\$k" $sources[$k].sha
   Check-LocalFile $sources[$k].source $sources[$k].sha
 }
 if($exitCode -ne 0 -or !(Test-Path "$root\result.json")){throw "Failed $exitCode"}
 $events=Get-Content "$root\main.jsonl" -Encoding UTF8 | ConvertFrom-Json
 if(!($events|Where-Object {$_.event -eq 'guard' -and $_.isolated}) -or ($events|Where-Object {$_.event -in 'blocked','fsDenied','fail'})){throw 'Guard'}
 Write-Json "$root\checked.json" @{copies=$sources.Count;exitCode=$exitCode;time=(Get-Date -Format o)}
}finally{$env:TEMP=$oldTemp;$env:TMP=$oldTmp}
