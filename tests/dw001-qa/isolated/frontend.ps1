param([ValidateSet(1280,1440)]$width=1440)
$ErrorActionPreference='Stop'
$project=(Get-Item $PSScriptRoot).Parent.Parent.Parent.FullName
$package="$project\.tmp\dw001-ui-d83b6d29-bd0f6211"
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
Check-LocalFile "$package\delta.json" '7ccfc112e4445b756a3eceb2d8d831f9f511446de5caef14ad9938b2b5ede285'
Check-LocalFile "$package\build.json" 'f07d5df9614f3fc22312899de7f8cc5879ad5f4dd761e1b022a5cfdabf6b98a8'
Check-LocalFile "$package\entry.jsx" '2a185ab3580c29ed208c220745a50efe8c66fba04929394d08572ff73c26493d'
Check-LocalFile "$qa\shared\files.json" '851b74a59429b8f293f14c3cf2720e6b801d49ad345c9f50097ad801dfa7ed6f'
Check-LocalFile "$qa\boundary\files.json" 'e44681cb98832be8dff3ed9ccf939b1e971f67777b75e854e1bb6726037c6dea'
foreach($x in (Read-Json "$package\delta.json").PSObject.Properties){Check-LocalFile "$package\working\$($x.Name)" $x.Value.after}
$ui=(Read-Json "$package\build.json").files
foreach($x in $ui.PSObject.Properties){Check-LocalFile "$package\ui\$($x.Name)" $x.Value}
if((Get-Item "$project\.tmp").Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Link'}
$base="$project\.tmp\dw001-qa-a-$([Guid]::NewGuid().ToString('N').Substring(0,10))"
$root="$base\r$width"
Write-Output $root
[void](New-Item -ItemType Directory -Path $base)
$build="$root\build"
foreach($dir in 'build\ui','Sidebar7QX','tmp','data','home','local','cache','roaming','session','logs','dumps'){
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
foreach($name in 'repeat','cross','blocks-192','blocks-193'){
 $sub=if($name.StartsWith('blocks')){'boundary'}else{'shared'}
 $doc="$name.docx"
 Check-LocalFile "$qa\$sub\$doc" (Read-Json "$qa\$sub\files.json").$doc.sha256
 Copy-LocalFile "$qa\$sub\$doc" $doc
}
Copy-LocalFile "$prior\guard.cjs" 'build\guard.cjs'
Copy-LocalFile "$prior\Hidden.cs" 'Hidden.cs'
Copy-LocalFile "$PSScriptRoot\frontend.cjs" 'build\frontend.cjs'
Copy-LocalFile $PSCommandPath 'frontend.ps1'
Write-Json "$root\inputs.json" $sources
$vars=@{
 SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; SystemDrive=$env:SystemDrive; PATH="$env:SystemRoot\System32;$env:SystemRoot"; TEMP="$root\tmp"; TMP="$root\tmp"; TMPDIR="$root\tmp"; USERPROFILE="$root\home"; HOME="$root\home"; APPDATA="$root\roaming"; LOCALAPPDATA="$root\local"; XDG_CACHE_HOME="$root\cache"; USERNAME='fixture'; PR_ROOT=$root; QA_WIDTH="$width"; ELECTRON_NO_ATTACH_CONSOLE='1'
}
$block=(($vars.Keys | Sort-Object | ForEach-Object {"$_=$($vars[$_])"}) -join [char]0)+[char]0
$launch='--disable-gpu --lang=zh-CN --disable-background-timer-throttling --noerrdialogs --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-sync --no-first-run --no-proxy-server --disable-quic --disable-features=MediaRouter,OptimizationHints --force-device-scale-factor=1 --host-resolver-rules="MAP * ~NOTFOUND" --user-data-dir="'+$root+'\data" --disk-cache-dir="'+$root+'\cache" --log-file="'+$root+'\logs\chrome.log" "'+$build+'\frontend.cjs"'
Write-Json "$root\launch.json" @{args=$launch;env=$vars;task='task_49acc5168151'}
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
