param([switch]$Run,[string]$WindowStart,[string]$WindowEnd)
$ErrorActionPreference='Stop'
$base=(Get-Location).Path
if((Split-Path $base -Leaf) -ne 'nexus-agent-main' -or (Test-Path .git)){throw 'workspace'}
$parent=Join-Path $base '.tmp/pr001-qa'
$t=Join-Path $base 'tests/pr001-qa'
$p=Join-Path $base '.tmp/pr001-pair2-d58019a7'
$other=Join-Path $base '.tmp/pr001-host-memory/active.lock'
$exe=(Resolve-Path 'node_modules/electron/dist/electron.exe').Path
if($Run){
 if(!$WindowStart -or !$WindowEnd){throw 'new authorized slot required'}
 $window=[DateTimeOffset]::Parse($WindowStart)
 $end=[DateTimeOffset]::Parse($WindowEnd)
 if($window -le [DateTimeOffset]::Parse('2026-12-19T04:33:02+08:00')){throw 'old slot released'}
}
if($Run -and ([DateTimeOffset]::Now -lt $window -or [DateTimeOffset]::Now -gt $end.AddMinutes(-12))){throw 'outside entry window'}
$tag=if($Run){'mem7-'}else{'review7-'}
$dir=Join-Path $parent ($tag+[guid]::NewGuid().ToString('N').Substring(0,10))
[void](New-Item -ItemType Directory -Path $dir)
Write-Output $dir
$utf=[Text.UTF8Encoding]::new($false)
function Save-QA7($name,$data){
 [IO.File]::WriteAllText((Join-Path $dir $name),($data|ConvertTo-Json -Depth 7),$utf)
}
function Read-QA7Hash($file,$wanted=''){
 $actual=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
 if($wanted -and $actual -ne $wanted){throw "hash $file"}
 return $actual
}
function Read-QA7Seal($folder){
 $seal=Join-Path $folder 'seal.json'
 $id=Read-QA7Hash $seal '1b94b8dbbba4546d01bd9f10babe7c94c5cec7c8dd0b07fe47c32330d0be094d'
 $items=@((Get-Content $seal -Raw -Encoding UTF8|ConvertFrom-Json).PSObject.Properties)
 if($items.Count -ne 80 -or @(Get-ChildItem -LiteralPath $folder -Recurse -File).Count -ne 81){throw 'seal count'}
 foreach($item in $items){$null=Read-QA7Hash (Join-Path $folder $item.Name) $item.Value}
 return $id
}
function Get-QA7Gate {
 $at=Get-Date -Format o
 $locked=$false
 if(Test-Path $other){
   try{$f=[IO.File]::Open($other,'Open','Read','ReadWrite,Delete');$f.Dispose()}catch{$locked=$true}
 }
 $previous=@(15808,9264,4808,29392,32996,10784,6744,28600,22256,34172,37172,31656,7372)
 $batch=@(Get-ChildItem -LiteralPath (Split-Path $other) -Directory|Where-Object{Test-Path (Join-Path $_.FullName 'pid')}|ForEach-Object{
   $finished=Join-Path $_.FullName 'end.json'
   $endRec=if(Test-Path $finished){Get-Content -LiteralPath $finished -Raw -Encoding UTF8|ConvertFrom-Json}
   [pscustomobject]@{tag=$_.Name;id=[int](Get-Content -LiteralPath (Join-Path $_.FullName 'pid'));ended=$endRec.end}
 })
 $trialExit=Get-Content -Path '.tmp/pr001-trial/r*/native.log' -Encoding UTF8|Where-Object{$_ -match '^remainingBeforeJobClose=|^desktopClosed='}
 $all=Get-CimInstance Win32_Process
 $residual=@($all|Where-Object{($_.ProcessId -in $previous -or $_.ParentProcessId -in $previous) -and $_.CreationDate -lt [datetime]'2026-12-19 04:24:24'}|Select-Object Name,ProcessId,ParentProcessId,CreationDate)
 $tasks=@($all | Where-Object {
  $_.ProcessId -ne $PID -and ($_.Name -in 'node.exe','electron.exe','bun.exe','esbuild.exe','vite.exe','nexus-agent.exe','Native Science.exe' -or
  ($_.Name -in 'powershell.exe','cmd.exe','pwsh.exe','python.exe' -and $_.CommandLine -match 'pr001-host-memory|pr001-trial|pr001-memory-research|pr001-.*(run|bench)\.(ps1|cjs)|(\bnpm|\bbun) (run )?build'))
 } | Select-Object Name,ProcessId,ParentProcessId,CreationDate)
 $cpu=(Get-CimInstance Win32_Processor|Measure-Object LoadPercentage -Maximum).Maximum
 $ram=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory*1024
 $disk=(Get-PSDrive -Name ([IO.Path]::GetPathRoot($dir).Substring(0,1))).Free
 $ok=(!$locked -and !$tasks.Count -and $null -ne $cpu -and $cpu -lt 65 -and $ram -gt 8GB -and $disk -gt 10GB)
 $ok=$ok -and !$residual.Count -and ($trialExit -contains 'remainingBeforeJobClose=0') -and ($trialExit -contains 'desktopClosed=True') -and !@($batch|Where-Object{!$_.ended}).Count
 return [ordered]@{at=$at;hostBatchLocked=$locked;batch=$batch;trial=$trialExit;residual=$residual;other=$tasks;cpu=$cpu;ram=$ram;disk=$disk;ok=$ok}
}
try {
 foreach($v in 'TEMP','TMP','TMPDIR','USERPROFILE','HOME','APPDATA','LOCALAPPDATA','XDG_CACHE_HOME'){
   $sub=Join-Path $dir $v
   [void](New-Item -ItemType Directory -Path $sub)
   [Environment]::SetEnvironmentVariable($v,$sub,'Process')
 }
 foreach($v in 'ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','NODE_OPTIONS','NODE_PATH','NODE_V8_COVERAGE','ELECTRON_ENABLE_LOGGING','ELECTRON_LOG_FILE','ELECTRON_ENABLE_STACK_DUMPING','ELECTRON_NO_ATTACH_CONSOLE','ELECTRON_FORCE_IS_PACKAGED','VITE_DEV_SERVER_URL'){
   [Environment]::SetEnvironmentVariable($v,$null,'Process')
 }
 $hashes=[ordered]@{}
 foreach($file in 'docs/product/PR-001/qa/MEMORY-PROTOCOL.md','docs/product/PR-001/PRD.md','tests/pr001-qa/memory7.cjs','tests/pr001-qa/Memory7.cs','tests/pr001-qa/memory7.ps1','tests/pr001-qa/score-memory7.ps1'){
  $hashes[$file]=Read-QA7Hash $file
 }
 if($hashes['docs/product/PR-001/qa/MEMORY-PROTOCOL.md'] -ne 'c0be2c459aaaf7b6a0844d86a0c1ea564c4d06a1b3e80e0b229c49a4e65d95f1'){throw 'protocol drift'}
 if($hashes['docs/product/PR-001/PRD.md'] -ne 'b3ee84e1d5fed1ed03cdceac8c51d683493ef588a4cbbcbdb394852665d8dae9'){throw 'PRD drift'}
 $hashes['exe']=Read-QA7Hash $exe 'd6001225dce0df502929ab1ed85c5a9a24ce3e4ac86f6d2d7e4c9e55e5d146d3'
 $hashes['src']=Read-QA7Hash "$p/paired-src.json" 'b6f719b70acfce9f71b7eeb6668e2156ef45a86082ccd3b2e3d3988a4e6917bc'
 $hashes['seal']=Read-QA7Seal "$p/paired"
 $hashes['pdf']=Read-QA7Hash "$p/probe/long.pdf" 'c43920698bcb3b2cdf8fbb538f1b3525a9771f2d2fc80c9983a3a5927103d2de'
 $hashes['instrument.cjs']=Read-QA7Hash "$p/instrument.cjs" 'b7d03e29cc679d0cba04a68197efad548e2407b00b26696900fa8dd2752f874d'
 $hashes['observe.cjs']=Read-QA7Hash "$p/observe.cjs" 'fc5b692d5ca4e42ffb045861ee3ff23f5758838cc5af3d7f5bc92d69edaf8b4e'
 Add-Type -Path "$t/Memory7.cs"
 $check=[PaperSampler7]::Verify()
 $meta=[ordered]@{at=Get-Date -Format o;hashes=$hashes;counter=$check;gate=Get-QA7Gate;requested=[bool]$Run;os=[Environment]::OSVersion.Version.ToString();cpu=$env:PROCESSOR_IDENTIFIER}
 Save-QA7 'review.json' $meta
 if(!$Run){Write-Output ($meta|ConvertTo-Json -Depth 6);return}
 if(!$meta.gate.ok){throw 'initial guard'}
 # The original start failed before paper IPC. Never reuse it or relaunch an active run.
 $prior=Join-Path $parent 'mem7-e5eb8187f0'
 if(!(Test-Path "$prior/cleared.json") -or !(Test-Path "$prior/guard.json")){throw 'missing failed run evidence'}
 if(@(Get-ChildItem -Path $parent -Directory -Filter 'mem7-*' |Where-Object{$_.FullName -ne $prior -and (Test-Path (Join-Path $_.FullName 'approved.json'))}).Count){throw 'one run only'}
 Copy-Item -LiteralPath "$p/paired" -Destination "$dir/paired" -Recurse
 $hashes['copy']=Read-QA7Seal "$dir/paired"
 [void](New-Item -ItemType Directory -Path "$dir/library")
 Copy-Item -LiteralPath "$p/probe/long.pdf" -Destination "$dir/library/long.pdf"
 $null=Read-QA7Hash "$dir/library/long.pdf" $hashes['pdf']
 foreach($name in 'instrument.cjs','observe.cjs'){Copy-Item -LiteralPath "$p/$name" -Destination "$dir/$name";$null=Read-QA7Hash "$dir/$name" $hashes[$name]}
 $last=Get-QA7Gate
 Save-QA7 'entry.json' $last
 if(!$last.ok){throw 'entry guard'}
 $meta['slot']=@($WindowStart,$WindowEnd)
 Save-QA7 'approved.json' $meta
 [PaperSampler7]::Run($dir,$exe,"$t\memory7.cjs",$other,$end.ToUnixTimeMilliseconds())
 Save-QA7 'finish.json' ([ordered]@{at=Get-Date -Format o;seal=Read-QA7Seal "$p/paired";copy=Read-QA7Seal "$dir/paired";pdf=Read-QA7Hash "$p/probe/long.pdf" $hashes['pdf'];gate=Get-QA7Gate})
 Write-Output 'Completed'
} catch {
 Save-QA7 'guard.json' ([ordered]@{at=Get-Date -Format o;error=$_.Exception.Message;line=$_.InvocationInfo.ScriptLineNumber})
 throw
}
