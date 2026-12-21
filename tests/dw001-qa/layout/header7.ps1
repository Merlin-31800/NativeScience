param([ValidateSet(1280,1440)]$width=1440,[string]$coldRun="")
$ErrorActionPreference='Stop'
$project=(Get-Item $PSScriptRoot).Parent.Parent.Parent.FullName
$package="$project\.tmp\dw001-ed-1470c194\R7"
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
Check-LocalFile "$package\build.json" '2f41680c1b05c3c7b941a3a3714a95cef8e60d2b5ca8e25fd2e649566a45be3b'
$manifest=Read-Json "$package\build.json"
foreach($x in $manifest.files.PSObject.Properties){Check-LocalFile "$package\$($x.Name)" $x.Value}
if((Get-Item "$project\.tmp").Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Link'}
$base="$project\.tmp\dw001-qa-header7-$([Guid]::NewGuid().ToString('N').Substring(0,10))"
$root="$base\r$width"
Write-Output $root
[void](New-Item -ItemType Directory -Path $base)
$build="$root\build"
foreach($dir in 'build\ui','build\shared','build\boundary','Sidebar7QX','tmp','data','home','local','cache','roaming','session','logs','dumps'){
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
foreach($f in Get-ChildItem "$package\ui" -File){
 if($f.Extension -notin '.html','.js','.css','.ttf','.png','.woff2'){throw 'Unexpected asset'}
 Copy-LocalFile $f.FullName "build\ui\$($f.Name)"
}
foreach($sub in 'shared','boundary'){
 Copy-LocalFile "$qa\$sub\files.json" "build\$sub\files.json"
}
foreach($name in 'repeat','truncated','base','external','rich','blocks-192','blocks-193'){
 $sub=if($name.StartsWith('blocks')){'boundary'}else{'shared'}
 $doc="$name.docx"
 Check-LocalFile "$qa\$sub\$doc" (Read-Json "$qa\$sub\files.json").$doc.sha256
 Copy-LocalFile "$qa\$sub\$doc" "build\$sub\$doc"
}
Check-LocalFile "$package\story.docx" '6342957034cd899c45df9927d384d1191556f9b53903c53ba541cf20eb1c044b'
Check-LocalFile "$package\multi.docx" 'c1a7a6057da996400d3d936f4a0949f7f82de16357636949e3f86195baa96a73'
foreach($f in 'crypto.cjs','multi.docx','story.docx','probe.cjs','storage.cjs','build.json'){Copy-LocalFile "$package\$f" "build\$f"}
Copy-LocalFile "$prior\guard.cjs" 'build\guard.cjs'
Copy-LocalFile "$prior\Hidden.cs" 'Hidden.cs'
Copy-LocalFile "$PSScriptRoot\header7.cjs" 'build\header7.cjs'
Copy-LocalFile $PSCommandPath 'header7.ps1'
$inputFile="$PSScriptRoot\long.docx"
$isCold='0'
if($coldRun){
 if($coldRun -cnotmatch '^[0-9a-f]{10}$'){throw 'Bad Run ID'}
 $inputFile="$project\.tmp\dw001-qa-header7-$coldRun\r$width\cases-$width\wrap.docx"
 if(!(Test-Path "$project\.tmp\dw001-qa-header7-$coldRun\r$width\checked.json")){throw 'unchecked'}
 $isCold='1'
}else{Check-LocalFile $inputFile '08a95db364584b7eca5133b7bb60f409d2fa8cf6a99684cf5d02cf448191651b'}
Copy-LocalFile $inputFile 'build\wrap.docx'
Write-Json "$root\inputs.json" $sources
$vars=@{
 SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; SystemDrive=$env:SystemDrive; PATH="$env:SystemRoot\System32;$env:SystemRoot"; TEMP="$root\tmp"; TMP="$root\tmp"; TMPDIR="$root\tmp"; USERPROFILE="$root\home"; HOME="$root\home"; APPDATA="$root\roaming"; LOCALAPPDATA="$root\local"; XDG_CACHE_HOME="$root\cache"; USERNAME='fixture'; PR_ROOT=$root; QA_COLD=$isCold; QA_WIDTH="$width"; ELECTRON_NO_ATTACH_CONSOLE='1'
}
$block=(($vars.Keys | Sort-Object | ForEach-Object {"$_=$($vars[$_])"}) -join [char]0)+[char]0
$launch='--disable-gpu --lang=zh-CN --disable-background-timer-throttling --noerrdialogs --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-sync --no-first-run --no-proxy-server --disable-quic --disable-features=MediaRouter,OptimizationHints --force-device-scale-factor=1 --host-resolver-rules="MAP * ~NOTFOUND" --user-data-dir="'+$root+'\data" --disk-cache-dir="'+$root+'\cache" --log-file="'+$root+'\logs\chrome.log" "'+$build+'\header7.cjs"'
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
