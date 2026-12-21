param([Parameter(Mandatory=$true)][ValidateSet('sample')][string]$Mode,[string]$Smoke='')
$ErrorActionPreference='Stop'
$base=(Get-Location).Path
if((Split-Path $base -Leaf) -ne 'nexus-agent-main' -or (Test-Path .git)){throw 'root'}
$limit=[datetimeoffset]::Parse('2026-12-19T17:55:00+08:00')
if([datetimeoffset]::Now -lt $limit.AddMinutes(-21) -or [datetimeoffset]::Now -gt $limit.AddMinutes(-$(if($Mode -eq 'sample'){6}else{1}))){throw 'slot'}
$parent=Join-Path $base '.tmp/pr001-qa'
$build=Join-Path $base '.tmp/pr001-pair2-d58019a7/paired'
$t=Join-Path $base 'tests/pr001-qa'
$exe=(Resolve-Path 'node_modules/electron/dist/electron.exe').Path
$dir=Join-Path $parent ('rex7-'+[guid]::NewGuid().ToString('N').Substring(0,10))
$enc=[Text.UTF8Encoding]::new($false)
function Save-ReplyEvidence($file,$o){[IO.File]::WriteAllText((Join-Path $dir $file),($o|ConvertTo-Json -Depth 6),$enc)}
function Get-ReplyHash($f,$wanted=''){
 $h=(Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLowerInvariant()
 if($wanted -and $h -ne $wanted){throw "hash $f"}
 $h
}
function Read-ReplyPack($folder){
 $digest=Get-ReplyHash "$folder/seal.json" '1b94b8dbbba4546d01bd9f10babe7c94c5cec7c8dd0b07fe47c32330d0be094d'
 $seal=Get-Content "$folder/seal.json" -Raw -Encoding utf8 |ConvertFrom-Json
 $items=@($seal.PSObject.Properties)
 if($items.Count -ne 80 -or @(Get-ChildItem -LiteralPath $folder -Recurse -File).Count -ne 81){throw 'count'}
 foreach($i in $items){$null=Get-ReplyHash (Join-Path $folder $i.Name) $i.Value}
 $digest
}
function Get-ReplyGate {
 $locked=@()
 foreach($file in @('.tmp/pr001-host-memory/active.lock','.tmp/pr001-single-buffer/active.lock','.tmp/pr001-long-load/active.lock')){
  if(Test-Path $file){try{$h=[IO.File]::Open([IO.Path]::GetFullPath($file),'Open','Read','ReadWrite,Delete');$h.Dispose()}catch{$locked+=$file}}
 }
 $procs=@(Get-CimInstance Win32_Process | Where-Object{
 $_.ProcessId -ne $PID -and ($_.Name -in 'node.exe','electron.exe','bun.exe','esbuild.exe','vite.exe','nexus-agent.exe','Native Science.exe' -or ($_.Name -in 'cmd.exe','powershell.exe','pwsh.exe','python.exe' -and $_.CommandLine -match 'pr001-single-buffer|pr001-host-memory|pr001-trial|pr001-memory-research|pr001-.*(run|bench)\.(ps1|cjs)|(\bnpm|\bbun) (run )?build'))
 }|Select-Object Name,ProcessId,ParentProcessId,CreationDate)
 $cpu=(Get-CimInstance Win32_Processor|Measure-Object LoadPercentage -Maximum).Maximum
 $free=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory*1024
 $disk=(Get-PSDrive D).Free
 [ordered]@{at=Get-Date -Format o;locked=$locked;other=$procs;cpu=$cpu;free=$free;disk=$disk;ok=(!$locked.Count -and !$procs.Count -and $null -ne $cpu -and $cpu -lt 65 -and $free -gt 8GB -and $disk -gt 10GB)}
}
$script=Join-Path $t 'extra-reply-paint.cjs'
$hash=[ordered]@{js=Get-ReplyHash $script '034e22b8d15da3aa82022ebf025b711b210688fec485114b8c1a2bb4e9559a42';smokeJs=Get-ReplyHash "$t/extra-reply.cjs" '66d50fa2923e2eb96e57eef3613986ab1e21026e27ae3df5c78f5cd3085fa0e3';smokeShell=Get-ReplyHash "$t/extra-reply.ps1" '3a78a44f6b0d4dc745f877f233631327ebae3f2527ec39b3a2cd5bdfcc757d5c';fixture=Get-ReplyHash "$t/extra-reply-fixture.cjs";shell=Get-ReplyHash $PSCommandPath;electron=Get-ReplyHash $exe 'd6001225dce0df502929ab1ed85c5a9a24ce3e4ac86f6d2d7e4c9e55e5d146d3';source=Get-ReplyHash 'docs/product/PR-001/fixtures/extended/source.cjs' 'fda31c10ddd635ec94bba2a27f3a679f37955f099bb74430749ed688f3b2783d';subset=Get-ReplyHash 'docs/product/PR-001/fixtures/extended/subset.cjs' 'a14d2c31bccb6b3de8f29b2457eec36274c49ab0358dab2817b3d9718bae25ea';seal=Read-ReplyPack $build}
if($Mode -eq 'sample'){
 if($Smoke -notmatch '^rex7-[a-f0-9]{10}$'){throw 'smoke required'}
 $prior=Get-Content "$parent/$Smoke/finish.json" -Raw -Encoding utf8|ConvertFrom-Json
 if(!$prior.ok -or $prior.mode -ne 'smoke' -or $prior.hash.js -ne $hash.smokeJs -or $prior.hash.fixture -ne $hash.fixture -or $prior.hash.shell -ne $hash.smokeShell){throw 'smoke mismatch'}
 if(@(Get-ChildItem "$parent/rex7-*/sample.lock" -ErrorAction SilentlyContinue).Count){throw 'sample already started'}
}
[void](New-Item -ItemType Directory -Path $dir)
Write-Output $dir
foreach($v in 'TEMP','TMP','TMPDIR','USERPROFILE','HOME','APPDATA','LOCALAPPDATA','XDG_CACHE_HOME'){
 $sub=Join-Path $dir $v
 [void](New-Item -ItemType Directory -Path $sub)
 [Environment]::SetEnvironmentVariable($v,$sub,'Process')
}
foreach($v in 'ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','NODE_OPTIONS','NODE_PATH','NODE_V8_COVERAGE','ELECTRON_ENABLE_LOGGING','ELECTRON_LOG_FILE','ELECTRON_ENABLE_STACK_DUMPING','ELECTRON_NO_ATTACH_CONSOLE','ELECTRON_FORCE_IS_PACKAGED','VITE_DEV_SERVER_URL','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY'){
 [Environment]::SetEnvironmentVariable($v,$null,'Process')
}
Get-ChildItem Env:|Where-Object Name -Match '(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|API_URL|ORCA_)'|ForEach-Object{[Environment]::SetEnvironmentVariable($_.Name,$null,'Process')}
$env:QA_REPLY_ROOT=$dir
Copy-Item -LiteralPath $build -Destination "$dir/paired" -Recurse
$copy=Read-ReplyPack "$dir/paired"
$gate=Get-ReplyGate
Save-ReplyEvidence 'gate.json' ([ordered]@{mode=$Mode;hash=$hash;copy=$copy;gate=$gate;smoke=$Smoke;cpu=$env:PROCESSOR_IDENTIFIER;os=[Environment]::OSVersion.Version.ToString()})
if(!$gate.ok){throw 'conflict'}
if($Mode -eq 'sample'){[IO.File]::WriteAllText("$dir/sample.lock",$Smoke)}
$pi=[Diagnostics.ProcessStartInfo]::new($exe,('"'+$script+'" "'+$dir+'" '+$Mode))
$pi.UseShellExecute=$false
$pi.CreateNoWindow=$true
$pi.WindowStyle=[Diagnostics.ProcessWindowStyle]::Hidden
$run=[Diagnostics.Process]::Start($pi)
$root=$run.Id
$high=0
$safety=@()
try{
 while(!$run.WaitForExit(1300)){
  $live=Get-CimInstance Win32_Process -Filter "Name='electron.exe' OR Name='node.exe' OR Name='esbuild.exe' OR Name='bun.exe' OR Name='Native Science.exe' OR Name='nexus-agent.exe' OR Name='vite.exe'"
  $own=@($live|Where-Object{$_.ProcessId -eq $root -or $_.ParentProcessId -eq $root})
  $external=@($live|Where-Object{$_.ProcessId -ne $root -and $_.ParentProcessId -ne $root})
  $ram=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory*1024
  $cpu=(Get-CimInstance Win32_Processor|Measure-Object LoadPercentage -Maximum).Maximum
  if($cpu -ge 90){$high++}else{$high=0}
  $used=($own|Measure-Object WorkingSetSize -Sum).Sum
  $safety+=[ordered]@{at=Get-Date -Format o;cpu=$cpu;ram=$ram;own=@($own.ProcessId);external=@($external.ProcessId);budgetOk=($used -le 1536MB)}
  if($external.Count -or $high -ge 2 -or $ram -lt 6GB -or $used -gt 1536MB -or [datetimeoffset]::Now -gt $limit.AddSeconds(-20)){throw 'hard stop'}
 }
}finally{
 if(!$run.HasExited){$run.Kill()}
 Save-ReplyEvidence 'guard.json' $safety
}
$run.WaitForExit()
Start-Sleep -Milliseconds 700
$exit=Get-ReplyGate
$end=Get-Content "$dir/events.jsonl" -Encoding UTF8 -Tail 1|ConvertFrom-Json
$ok=$run.ExitCode -eq 0 -and $exit.ok -and $end.name -eq 'done' -and $end.started -eq $end.exited -and $end.denied -eq 0
Save-ReplyEvidence 'finish.json' ([ordered]@{root=$root;mode=$Mode;hash=$hash;code=$run.ExitCode;gate=$exit;last=$end;original=Read-ReplyPack $build;copy=Read-ReplyPack "$dir/paired";ok=$ok})
if(!$ok){throw "exit $($run.ExitCode) $($end.error)"}
$end|ConvertTo-Json -Compress