param([ValidateSet(1280,1440)]$width=1440,[ValidateSet('ai','save','race','reject')]$mode='save')
$ErrorActionPreference='Stop'
$project=(Get-Item $PSScriptRoot).Parent.Parent.Parent.FullName
$package="$project\.tmp\dw001-ui-d83b6d29-bd0f6211\B4"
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
Check-LocalFile "$package\landed.json" '68838092626b84c43dd5da02fa3ea2a2650ef31c30c82611cd5f194544c6f474'
Check-LocalFile "$package\build.json" 'ed8b7b715fb9eeaea24b7501853287bf1a521856745a9de86383a5a40c8e466d'
Check-LocalFile "$package\controlled.cjs" '9de3909199bd95231efd9660856feee15f79ea625cef13028d938d2bdd996edf'
Check-LocalFile "$package\sources.json" '254702294b690758233e06e25641c3930afb2819ab67c88a38369c60fa3c652b'
Check-LocalFile "$qa\shared\files.json" '851b74a59429b8f293f14c3cf2720e6b801d49ad345c9f50097ad801dfa7ed6f'
Check-LocalFile "$qa\boundary\files.json" 'e44681cb98832be8dff3ed9ccf939b1e971f67777b75e854e1bb6726037c6dea'
foreach($x in (Read-Json "$package\landed.json").PSObject.Properties){Check-LocalFile "$package\working\$($x.Name)" $x.Value.after}
$m=Read-Json "$package\build.json"
foreach($x in $m.inputs.PSObject.Properties){Check-LocalFile "$package\$($x.Name)" $x.Value}
$ui=$m.files
foreach($x in $ui.PSObject.Properties){Check-LocalFile "$package\$($x.Name)" $x.Value}
if((Get-Item "$project\.tmp").Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Link'}
$base="$project\.tmp\dw001-qa-b4-$([Guid]::NewGuid().ToString('N').Substring(0,10))"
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
foreach($f in Get-ChildItem "$package\ui" -File){
 if($f.Extension -notin '.html','.js','.css','.ttf','.png','.woff2'){throw 'Unexpected asset'}
 if($mode -eq 'reject' -and $f.Name -eq 'entry.js'){
   Copy-LocalFile $f.FullName 'build\entry.pristine'
   $scriptText=[IO.File]::ReadAllText("$build\entry.pristine")
   $site='await decideSuggestion(e2, event, proposalId, "accept")'
   if([regex]::Matches($scriptText,[regex]::Escape($site)).Count -ne 1){throw 'Fixture decision site'}
   $scriptText=$scriptText.Replace($site,'await decideSuggestion(e2, event, proposalId, "reject")').Replace('"\u91C7\u7EB3\u5408\u6210\u5019\u9009"','"QA Reject"')
   [IO.File]::WriteAllText("$build\ui\entry.js",$scriptText,(New-Object Text.UTF8Encoding($false)))
   $modified=(Get-FileHash "$build\ui\entry.js").Hash
   Write-Json "$root\fixture-delta.json" @{source=$ui.'ui/entry.js';changed=$modified;scope='test decision button only'}
 }else{Copy-LocalFile $f.FullName "build\ui\$($f.Name)"}
}
foreach($n in 'controlled.cjs','probe.cjs','storage.cjs'){Copy-LocalFile "$package\$n" "build\$n"}
foreach($n in 'build.json','landed.json'){Copy-LocalFile "$package\$n" $n}
foreach($sub in 'shared','boundary'){Copy-LocalFile "$qa\$sub\files.json" "build\snap\qa\$sub\files.json"}
foreach($name in 'repeat','cross','blocks-192','blocks-193','rich','base','external'){
 $sub=if($name.StartsWith('blocks')){'boundary'}else{'shared'}
 $doc="$name.docx"
 Check-LocalFile "$qa\$sub\$doc" (Read-Json "$qa\$sub\files.json").$doc.sha256
 Copy-LocalFile "$qa\$sub\$doc" "build\snap\qa\$sub\$doc"
}
Copy-LocalFile "$prior\guard.cjs" 'build\guard.cjs'
Copy-LocalFile "$prior\Hidden.cs" 'Hidden.cs'
Copy-LocalFile "$PSScriptRoot\b4.cjs" 'build\b4.cjs'
Copy-LocalFile $PSCommandPath 'b4.ps1'
Write-Json "$root\inputs.json" $sources
$vars=@{
 SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; SystemDrive=$env:SystemDrive; PATH="$env:SystemRoot\System32;$env:SystemRoot"; TEMP="$root\tmp"; TMP="$root\tmp"; TMPDIR="$root\tmp"; USERPROFILE="$root\home"; HOME="$root\home"; APPDATA="$root\roaming"; LOCALAPPDATA="$root\local"; XDG_CACHE_HOME="$root\cache"; USERNAME='fixture'; PR_ROOT=$root; QA_WIDTH="$width"; QA_CASE=$mode; ELECTRON_NO_ATTACH_CONSOLE='1'
}
$block=(($vars.Keys | Sort-Object | ForEach-Object {"$_=$($vars[$_])"}) -join [char]0)+[char]0
$launch='--disable-gpu --lang=zh-CN --disable-background-timer-throttling --noerrdialogs --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-sync --no-first-run --no-proxy-server --disable-quic --disable-features=MediaRouter,OptimizationHints --force-device-scale-factor=1 --host-resolver-rules="MAP * ~NOTFOUND" --user-data-dir="'+$root+'\data" --disk-cache-dir="'+$root+'\cache" --log-file="'+$root+'\logs\chrome.log" "'+$build+'\b4.cjs"'
Write-Json "$root\launch.json" @{args=$launch;env=$vars;task='task_550659114f70'}
$oldTemp=$env:TEMP
$oldTmp=$env:TMP
try{
 $env:TEMP=$env:TMP="$root\tmp"
 Add-Type -TypeDefinition ([IO.File]::ReadAllText("$root\Hidden.cs"))
 $exitCode=[Hidden]::Run($exe,$launch,$root,$block)
 Get-Content "$root\native.log"
 if($mode -eq 'reject'){Check-LocalFile "$build\ui\entry.js" $modified}
 foreach($k in $sources.Keys){
   Check-LocalFile "$root\$k" $sources[$k].sha
   Check-LocalFile $sources[$k].source $sources[$k].sha
 }
 if($exitCode -ne 0 -or !(Test-Path "$root\result.json")){throw "Failed $exitCode"}
 $events=Get-Content "$root\main.jsonl" -Encoding UTF8 | ConvertFrom-Json
 if(!($events|Where-Object {$_.event -eq 'guard' -and $_.isolated}) -or ($events|Where-Object {$_.event -in 'blocked','fsDenied','fail'})){throw 'Guard'}
 Write-Json "$root\checked.json" @{copies=$sources.Count;exitCode=$exitCode;time=(Get-Date -Format o)}
}finally{$env:TEMP=$oldTemp;$env:TMP=$oldTmp}
