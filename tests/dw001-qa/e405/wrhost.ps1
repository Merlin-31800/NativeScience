$width=1440
$kind='wrhost'
$ErrorActionPreference='Stop'
$project=(Get-Item $PSScriptRoot).Parent.Parent.Parent.FullName
$rb="$project\.tmp\dw001-rb-fee394f9"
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
$package="$project\.tmp\dw001-wr-4c45c32d\host-oySDAz"
Check-LocalFile "$package\loaded.json" '77c412cbe44ee6f007c94390212e84442c0d3acb328c70670a34f5e1aefa32d7'
Check-LocalFile "$package\index.html" '2b925c2c3bd669906cb95e50b0191d43250efeea4f2df4d82673f0ca25e411b1'
Check-LocalFile "$package\host.js" (Read-Json "$package\loaded.json").js
Check-LocalFile "$package\host.css" (Read-Json "$package\loaded.json").css
Check-LocalFile "$package\run-VJBEms\normal.docx" 'e2440dee6ab3fa2f5370129a4afb0e2dc213322747f79adf883ef520bcced4cb'
Check-LocalFile "$package\run-VJBEms\comments.docx" '514a1f31c66296a569fcb609bf470a9a8f6932b1ad25f6e3af1986a3bb6b1417'
Check-LocalFile "$package\run-VJBEms\trackedChanges.docx" '1890d830426dc48fc066668a61b1157fa6d706c8e0f6ccba40d2884c07e00d25'
if((Get-Item "$project\.tmp").Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Link'}
$base="$project\.tmp\dw001-qa-$kind-$([Guid]::NewGuid().ToString('N').Substring(0,10))"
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
foreach($f in Get-ChildItem "$package" -File){
 if($f.Extension -in '.html','.js','.css','.ttf','.png','.woff2'){Copy-LocalFile $f.FullName "build\ui\$($f.Name)"}
}
foreach($f in 'normal.docx','comments.docx','trackedChanges.docx'){Copy-LocalFile "$package\run-VJBEms\$f" $f}
Copy-LocalFile "$package\loaded.json" 'manifest.json'
Copy-LocalFile "$prior\guard.cjs" 'build\guard.cjs'
Copy-LocalFile "$prior\Hidden.cs" 'Hidden.cs'
Copy-LocalFile "$PSScriptRoot\wrhost.cjs" 'build\wrhost.cjs'
Copy-LocalFile $PSCommandPath 'wrhost.ps1'
Write-Json "$root\inputs.json" $sources
$vars=@{
 SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; SystemDrive=$env:SystemDrive; PATH="$env:SystemRoot\System32;$env:SystemRoot"; TEMP="$root\tmp"; TMP="$root\tmp"; TMPDIR="$root\tmp"; USERPROFILE="$root\home"; HOME="$root\home"; APPDATA="$root\roaming"; LOCALAPPDATA="$root\local"; XDG_CACHE_HOME="$root\cache"; USERNAME='fixture'; PR_ROOT=$root; QA_KIND=$kind; QA_WIDTH="$width"; ELECTRON_NO_ATTACH_CONSOLE='1'
}
$block=(($vars.Keys | Sort-Object | ForEach-Object {"$_=$($vars[$_])"}) -join [char]0)+[char]0
$launch='--disable-gpu --lang=zh-CN --disable-background-timer-throttling --noerrdialogs --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-sync --no-first-run --no-proxy-server --disable-quic --disable-features=MediaRouter,OptimizationHints --force-device-scale-factor=1 --host-resolver-rules="MAP * ~NOTFOUND" --user-data-dir="'+$root+'\data" --disk-cache-dir="'+$root+'\cache" --log-file="'+$root+'\logs\chrome.log" "'+$build+'\wrhost.cjs"'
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
