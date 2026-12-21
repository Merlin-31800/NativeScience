param([Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9_-]{6}$')][string]$id)
$ErrorActionPreference='Stop'
$project=(Get-Item $PSScriptRoot).Parent.Parent.Parent.FullName
$package="$project\.tmp\dw001-mx-3a85edbe\PAIR13"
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

$run="dw001-qa-p13cold-$([Guid]::NewGuid().ToString('N').Substring(0,10))"
$root="$project\.tmp\$run"
$width=1440
$port=0
[void](New-Item -ItemType Directory -Path $root)
Write-Output $root
foreach($dir in 'tmp','workspace','profile','home'){[void](New-Item -ItemType Directory -Path "$root\$dir")}
$source="$project\.tmp\dw001-qa-p13-$id"
$doc=[IO.Path]::GetFileName((Read-Json "$source\launch.json").filePath)
if($doc -cnotin 'size.docx','format.docx','adjacent.docx','gap.docx'){throw 'fixture'}
$saved=(Read-Json "$source\pass.json").trace[-1]
if($saved.k -ne 'S' -or $saved.dirty -or !(Test-Path "$source\checked.json")){throw 'unverified save'}
Check-LocalFile "$source\workspace\$doc" $saved.hash
[IO.File]::Copy("$source\workspace\$doc","$root\workspace\$doc")
Write-Json "$root\origin.json" @{id=$id;hash=$saved.hash;doc=$doc}
$build="$root\build"
Check-LocalFile "$package\bundle.json" '88b9aec52cb2f104dc612fb55b1322beee65b984579911ac6483a399abaaac66'
Check-LocalFile "$package\inputs.json" '3f611dc282d2748532ff9fc43e7a40ce33707af0b4ff215672b979ede94ebfb7'
Check-LocalFile "$root\workspace\$doc" $saved.hash
$manifest=Read-Json "$package\bundle.json"
if(@($manifest.PSObject.Properties).Count -ne 73){throw 'count'}
foreach($dir in 'build','session','roaming','dumps','logs','local','cache'){
 [void](New-Item -ItemType Directory -Path "$root\$dir")
}
foreach($x in $manifest.PSObject.Properties){
 $name=$x.Name
 if($name -notmatch '^(main|preload|renderer)/' -or $name.Contains('..')){throw 'artifact'}
 Check-LocalFile "$package\bundle\$name" $x.Value
 [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName("$build\$name"))
 [IO.File]::Copy("$package\bundle\$name","$build\$name")
 Check-LocalFile "$build\$name" $x.Value
}
function Write-LocalText($file,$txt){[IO.File]::WriteAllText($file,$txt,(New-Object Text.UTF8Encoding($false)))}
$script:diff=@()
$main="$build\main\index.js"
$script:bundle=[IO.File]::ReadAllText($main)
 function Edit-Copy([string]$a,[string]$b,[int]$n=1){
  if([Regex]::Matches($script:bundle,[Regex]::Escape($a)).Count -ne $n){throw "Mismatch $a"}
  $script:bundle=$script:bundle.Replace($a,$b)
  $script:diff+=@([ordered]@{from=$a;to=$b;count=$n})
 }
 Edit-Copy 'if (!app.requestSingleInstanceLock({ background })) app.exit(0);' 'if (background) throw Error("background disabled");'
 Edit-Copy 'app.disableHardwareAcceleration();' '// moved to boot'
 Edit-Copy 'if (process.platform === "win32") app.setAppUserModelId("ai.nexus.agent");' '// omit product app id'
 Edit-Copy 'show: true,' 'show: false, focusable: false, skipTaskbar: true,'
 Edit-Copy 'webviewTag: true' 'webviewTag: false, offscreen: true, backgroundThrottling: false, disableDialogs: true, devTools: false'
 Edit-Copy 'if (mainWindow.isMinimized()) mainWindow.restore();' '/* no restore */' 2
 Edit-Copy 'mainWindow.show();' '/* no show */' 3
 Edit-Copy 'mainWindow.focus();' '/* no focus */' 3
 Edit-Copy 'mainWindow.moveTop();' '/* no moveTop */'
 Edit-Copy 'function updateRemoteTray() {' 'function updateRemoteTray() { return;'
 Edit-Copy 'const notification = new Notification(' 'throw Error("notification disabled"); const notification = new Notification('
 Edit-Copy 'menu.popup();' '/* no native menu */'
 Edit-Copy 'await startBrowserHostSafely();' '/* sidecar disabled */'
 Edit-Copy 'if (background && !browserHost) void startBrowserHostSafely();' '/* sidecar disabled */'
 Edit-Copy '(_wc, permission) => permission === "clipboard-sanitized-write" || permission === "clipboard-read"' '() => false'
 Edit-Copy 'void shell.openExternal(details.url);' 'throw Error("external disabled");'
 Edit-Copy 'width: 1280,' "width: $width,"
 if($width -eq 1440){Edit-Copy 'height: 850,' 'height: 900,'}

Edit-Copy 'Menu.buildFromTemplate(entries).popup({ window: win });' 'throw Error("native popup disabled");'
Write-LocalText $main $script:bundle
$agent="$build\main\agent-host.js"
Write-LocalText $agent ("import '../guard.cjs';"+[Environment]::NewLine+[IO.File]::ReadAllText($agent))
Write-Json "$root\edits.json" $script:diff
[IO.File]::Copy("$PSScriptRoot\P13.cs","$root\P13.cs")
[IO.File]::Copy("$PSScriptRoot\layoutcoldboot.cjs","$build\boot.cjs")
[IO.File]::Copy("$PSScriptRoot\p7coldguard.cjs","$build\guard.cjs")
[IO.File]::Copy("$PSScriptRoot\layoutcoldui.cjs","$build\p7ui.cjs")
Write-LocalText "$build\package.json" '{"name":"dw001-isolated","type":"module","version":"0.1.0","main":"boot.cjs"}'
$loaded=@{}
foreach($f in Get-ChildItem $build -Recurse -File){$loaded[$f.FullName.Substring($build.Length+1)]=(Get-FileHash $f.FullName).Hash}
Write-Json "$root\loaded.json" $loaded
$vars=@{
 SystemRoot=$env:SystemRoot; WINDIR=$env:SystemRoot; SystemDrive=$env:SystemDrive; PATH="$env:SystemRoot\System32;$env:SystemRoot"; TEMP="$root\tmp"; TMP="$root\tmp"; TMPDIR="$root\tmp"; USERPROFILE="$root\home"; HOME="$root\home"; APPDATA="$root\roaming"; LOCALAPPDATA="$root\local"; XDG_CACHE_HOME="$root\cache"; USERNAME='fixture'; PR_ROOT=$root; QA_DOC=$doc; QA_WIDTH="$width"; QA_PORT="$port"; QA_DIAG="0"; NEXUS_TEST_USERDATA="$root\profile"; NEXUS_CONFIG_DIR="$root\home\.nexus"; NO_PROXY="127.0.0.1"; ELECTRON_NO_ATTACH_CONSOLE='1'
}
$block=(($vars.Keys | Sort-Object | ForEach-Object {"$_=$($vars[$_])"}) -join [char]0)+[char]0
$launch='--disable-gpu --lang=zh-CN --disable-background-timer-throttling --noerrdialogs --disable-breakpad --disable-crash-reporter --disable-background-networking --disable-component-update --disable-sync --no-first-run --no-proxy-server --disable-quic --disable-dns-prefetch --disable-webrtc --force-webrtc-ip-handling-policy=disable_non_proxied_udp --disable-features=MediaRouter,OptimizationHints,AsyncDns,DnsOverHttps,UseDnsHttpsSvcbAlpn,CastMediaRouteProvider,DialMediaRouteProvider --force-device-scale-factor=1 --host-resolver-rules="MAP * ~NOTFOUND" --user-data-dir="'+$root+'\profile" --disk-cache-dir="'+$root+'\cache" --log-file="'+$root+'\logs\chrome.log" "'+$build+'"'
Write-Json "$root\session-launch.json" @{args=$launch;env=$vars;task='task_6368b3fb9b60'}
$oldTemp=$env:TEMP
$oldTmp=$env:TMP
try{
 $env:TEMP=$env:TMP="$root\tmp"
 Add-Type -TypeDefinition ([IO.File]::ReadAllText("$root\P13.cs"))
 $exitCode=[Hidden]::Run($exe,$launch,$root,$block,$port)
 Get-Content "$root\native.log"

 foreach($k in $loaded.Keys){Check-LocalFile "$build\$k" $loaded[$k]}
 if($exitCode -ne 0 -or !(Test-Path "$root\pass.json")){throw "startup/guard $exitCode"}
 foreach($role in 'main','agent'){
  $lines=Get-Content "$root\$role.jsonl" -Encoding utf8|ConvertFrom-Json
  $denied=@($lines|Where-Object {$_.event -in 'blocked','fsDenied','fail'})
  Write-Json "$root\$role-denials.json" $denied
  if(!($lines|Where-Object {$_.event -eq 'guard' -and $_.isolated}) -or ($denied|Where-Object {
    !(($role -eq 'agent') -and (($_.event -eq 'blocked' -and $_.what -eq 'child.execFile' -and $_.program -eq 'git') -or ($_.event -eq 'fsDenied' -and $_.op -in 'lstatSync','existsSync' -and $_.write -eq $false)))
  })){throw "guard $role"}
 }
 Write-Json "$root\checked.json" @{exitCode=$exitCode;time=(Get-Date -Format o)}
}finally{$env:TEMP=$oldTemp;$env:TMP=$oldTmp}
