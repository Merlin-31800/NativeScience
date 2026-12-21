param([ValidateSet(1280,1440)]$width=1440)
$ErrorActionPreference='Stop'
$project=(Get-Item $PSScriptRoot).Parent.Parent.Parent.FullName
$package="$project\.tmp\dw001-ed-1470c194\R4"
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
Check-LocalFile "$package\build.json" 'fbb40eeaf01a9ee92fc1881b235aa461cb9a2de67890488bbff5cee4fecf614c'
$manifest=Read-Json "$package\build.json"
foreach($x in $manifest.files.PSObject.Properties){Check-LocalFile "$package\$($x.Name)" $x.Value}
if((Get-Item "$project\.tmp").Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Link'}
$base="$project\.tmp\dw001-qa-cold4-$([Guid]::NewGuid().ToString('N').Substring(0,10))"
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
Copy-LocalFile "$PSScriptRoot\cold4.cjs" 'build\cold4.cjs'
Copy-LocalFile $PSCommandPath 'cold4.ps1'
$sourceID=if($width -eq 1440){'797769bd13'}else{'38782869aa'}
$sourceHash=if($width -eq 1440){'748f3170767bd5670727a0237c2d1a06902ba95c9ddaf1bf9effe51e67f00c1d'}else{'7611ceb31db3b5eaaeb881dc8f9b10856274a843b541433bcc032773f8d6e2da'}
$sourceName=if($width -eq 1440){'multi'}else{'story'}
$casePath="$project\.tmp\dw001-qa-r4-$sourceID\r$width\cases-$width"
Check-LocalFile "$casePath\repeat.docx" '6defb6c0029a45614fbc5d4953fef1576a5a6bfe2bbd2854a398f494651e4c88'
Check-LocalFile "$casePath\$sourceName.docx" $sourceHash
Copy-LocalFile "$casePath\repeat.docx" 'build\saved.docx'
Copy-LocalFile "$casePath\$sourceName.docx" 'build\accepted.docx'
Write-Json "$root\inputs.json" $sources
$vars=@{
 SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; SystemDrive=$env:SystemDrive; PATH="$env:SystemRoot\System32;$env:SystemRoot"; TEMP="$root\tmp"; TMP="$root\tmp"; TMPDIR="$root\tmp"; USERPROFILE="$root\home"; HOME="$root\home"; APPDATA="$root\roaming"; LOCALAPPDATA="$root\local"; XDG_CACHE_HOME="$root\cache"; USERNAME='fixture'; PR_ROOT=$root; QA_WIDTH="$width"; ELECTRON_NO_ATTACH_CONSOLE='1'
}
$block=(($vars.Keys | Sort-Object | ForEach-Object {"$_=$($vars[$_])"}) -join [char]0)+[char]0
$launch='--disable-gpu --lang=zh-CN --disable-background-timer-throttling --noerrdialogs --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-sync --no-first-run --no-proxy-server --disable-quic --disable-features=MediaRouter,OptimizationHints --force-device-scale-factor=1 --host-resolver-rules="MAP * ~NOTFOUND" --user-data-dir="'+$root+'\data" --disk-cache-dir="'+$root+'\cache" --log-file="'+$root+'\logs\chrome.log" "'+$build+'\cold4.cjs"'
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
