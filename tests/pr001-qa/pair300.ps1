param([switch]$Run,[string]$WindowStart,[string]$WindowEnd)
$ErrorActionPreference='Stop'
$base=(Get-Location).Path
if((Split-Path $base -Leaf) -ne 'nexus-agent-main' -or (Test-Path .git)){throw 'workspace'}
$parent=Join-Path $base '.tmp/pr001-qa'
$t=Join-Path $base 'tests/pr001-qa'
$p=Join-Path $base '.tmp/pr001-pair2-d58019a7'
$other=Join-Path $base '.tmp/pr001-host-memory/active.lock'
$exe=(Resolve-Path 'node_modules/electron/dist/electron.exe').Path
$bundle=Join-Path $base '.tmp/pr001-single-buffer'
$inputFile=Join-Path $base '.tmp/pr001-long-load/library/interference.pdf'
$pdfDigest='f40985fd9aada811f6a3c1599ef790c554e99a95b508dac8b1e70cc2ee28ecba'
if(!$Run -or $WindowStart -ne '2026-12-19T15:15:00+08:00' -or $WindowEnd -ne '2026-12-19T15:40:00+08:00'){throw 'only the authorized slot'}
$window=[DateTimeOffset]::Parse($WindowStart)
$end=[DateTimeOffset]::Parse($WindowEnd)
if([DateTimeOffset]::Now -lt $window -or [DateTimeOffset]::Now -gt $end.AddMinutes(-12)){throw 'outside entry window'}
if(@(Get-ChildItem -LiteralPath $parent -Directory -Filter 'pair300-*').Count){throw 'already started'}
$dir=Join-Path $parent ('pair300-'+[guid]::NewGuid().ToString('N').Substring(0,10))
$root=$dir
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
function Read-QA7Seal($folder,$expected){
 $seal=Join-Path $folder 'seal.json'
 $id=Read-QA7Hash $seal $expected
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
 try{$g=[IO.File]::Open((Join-Path $bundle 'active.lock'),'Open','Read','ReadWrite,Delete');$g.Dispose()}catch{$locked=$true}
 $previous=@(15808,9264,4808,29392,32996,10784,6744,28600,22256,34172,37172,31656,7372)
 $batch=@(Get-ChildItem -LiteralPath (Split-Path $other) -Directory|Where-Object{Test-Path (Join-Path $_.FullName 'pid')}|ForEach-Object{
   $finished=Join-Path $_.FullName 'end.json'
   $endRec=if(Test-Path $finished){Get-Content -LiteralPath $finished -Raw -Encoding UTF8|ConvertFrom-Json}
   [pscustomobject]@{tag=$_.Name;id=[int](Get-Content -LiteralPath (Join-Path $_.FullName 'pid'));ended=[string]$endRec.end}
 })
 $trialExit=Get-Content -Path '.tmp/pr001-trial/r*/native.log' -Encoding UTF8|Where-Object{$_ -match '^remainingBeforeJobClose=|^desktopClosed='}
 $all=Get-CimInstance Win32_Process
 $residual=@($all|Where-Object{($_.ProcessId -in $previous -or $_.ParentProcessId -in $previous) -and $_.CreationDate -lt [datetime]'2026-12-19 04:24:24'}|Select-Object Name,ProcessId,ParentProcessId,CreationDate)
 $tasks=@($all | Where-Object {
  $_.ProcessId -ne $PID -and ($_.Name -in 'node.exe','electron.exe','bun.exe','esbuild.exe','vite.exe','nexus-agent.exe','Native Science.exe' -or
  ($_.Name -in 'powershell.exe','cmd.exe','pwsh.exe','python.exe' -and $_.CommandLine -match 'pr001-single-buffer|pr001-host-memory|pr001-trial|pr001-memory-research|pr001-.*(run|bench)\.(ps1|cjs)|(\bnpm|\bbun) (run )?build'))
 } | Select-Object Name,ProcessId,ParentProcessId,CreationDate)
 $cpu=(Get-CimInstance Win32_Processor|Measure-Object LoadPercentage -Maximum).Maximum
 $ram=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory*1024
 $disk=(Get-PSDrive -Name ([IO.Path]::GetPathRoot($dir).Substring(0,1))).Free
 $ok=(!$locked -and !$tasks.Count -and $null -ne $cpu -and $cpu -lt 65 -and $ram -gt 8GB -and $disk -gt 10GB)
 $ok=$ok -and !$residual.Count -and ($trialExit -contains 'remainingBeforeJobClose=0') -and ($trialExit -contains 'desktopClosed=True') -and !@($batch|Where-Object{!$_.ended}).Count
 return [ordered]@{at=$at;hostBatchLocked=$locked;batch=$batch;trial=($trialExit -join ',');residual=$residual;other=$tasks;cpu=$cpu;ram=$ram;disk=$disk;ok=$ok}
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
 $pre=Get-QA7Gate
 Save-QA7 'initial.json' $pre
 if(!$pre.ok){throw 'initial guard'}
 $hashes=[ordered]@{}
 foreach($file in 'docs/product/PR-001/qa/MEMORY-PROTOCOL.md','docs/product/PR-001/qa/PAIR300-PROTOCOL.md','tests/pr001-qa/pair300.cjs','tests/pr001-qa/PairTree.cs','tests/pr001-qa/pair300.ps1','tests/pr001-qa/pair300-ink.cjs','tests/pr001-qa/score-pair300.ps1'){
   $hashes[$file]=Read-QA7Hash $file
 }
 if($hashes['docs/product/PR-001/qa/MEMORY-PROTOCOL.md'] -ne 'c0be2c459aaaf7b6a0844d86a0c1ea564c4d06a1b3e80e0b229c49a4e65d95f1' -or $hashes['docs/product/PR-001/qa/PAIR300-PROTOCOL.md'] -ne '58353fd8818ace4fb6e3c5301dae7b9140c5bb6462520940a77ae0b71506ac71'){throw 'protocol drift'}
 $hashes['build']=Read-QA7Hash "$bundle/build.json" '3d46f2940f4bc8469525c8a4766773b31aa72942375c87ee5e61df2a8342b0b6'
 $hashes['copies']=Read-QA7Hash "$bundle/copies.json" '7d45701ff933974ae94d991700539f9b52d608a70decb390258506b8b4fb6807'
 $hashes['instrument.cjs']=Read-QA7Hash "$p/instrument.cjs" 'b7d03e29cc679d0cba04a68197efad548e2407b00b26696900fa8dd2752f874d'
 $hashes['observe.cjs']=Read-QA7Hash "$p/observe.cjs" 'fc5b692d5ca4e42ffb045861ee3ff23f5758838cc5af3d7f5bc92d69edaf8b4e'
 $cfg=Get-Content "$bundle/build.json" -Raw -Encoding utf8|ConvertFrom-Json
 foreach($arm in 'A','B'){$hashes[$arm]=Read-QA7Seal "$bundle/$arm" $cfg.$arm}
 $pair=@('A','B'|ForEach-Object{Get-Content "$bundle/$_/seal.json" -Raw -Encoding UTF8|ConvertFrom-Json})
 $changed=@(Compare-Object @($pair[0].PSObject.Properties) @($pair[1].PSObject.Properties) -Property Name,Value)
 if($changed.Count -ne 2 -or @($changed|Where-Object Name -ne 'main\paper-worker.js').Count){throw 'treatment drift'}
 Save-QA7 'changes.json' $changed
 Add-Type -Path "$t/PairTree.cs"
 $check=[PairSampler300]::Verify()
 Save-QA7 'version.json' ([ordered]@{at=Get-Date -Format o;hashes=$hashes;counter=$check;os=[Environment]::OSVersion.Version.ToString();cpu=$env:PROCESSOR_IDENTIFIER;slot=@($WindowStart,$WindowEnd)})
 $reference=$null
 foreach($arm in 'A','B'){
   $dir=Join-Path $root $arm
   [void](New-Item -ItemType Directory -Path $dir)
   $gate=Get-QA7Gate
   Save-QA7 'gate.json' $gate
   if(!$gate.ok){throw 'competing load'}
   $deps=@($cfg.deps.PSObject.Properties)
   if($deps.Count -ne 11){throw 'deps'}
   foreach($item in $deps){$null=Read-QA7Hash (Join-Path $base $item.Name) $item.Value}
   foreach($v in 'TEMP','TMP','TMPDIR','USERPROFILE','HOME','APPDATA','LOCALAPPDATA','XDG_CACHE_HOME'){
     $sub=Join-Path $dir $v
     [void](New-Item -ItemType Directory -Path $sub)
     [Environment]::SetEnvironmentVariable($v,$sub,'Process')
   }
   Copy-Item -LiteralPath "$bundle/$arm" -Destination "$dir/paired" -Recurse
   $seal=Read-QA7Seal "$dir/paired" $cfg.$arm
   foreach($name in 'instrument.cjs','observe.cjs'){Copy-Item -LiteralPath "$p/$name" -Destination "$dir/$name";$null=Read-QA7Hash "$dir/$name" $hashes[$name]}
   [void](New-Item -ItemType Directory -Path "$dir/library")
   $null=Read-QA7Hash $inputFile $pdfDigest
   Copy-Item -LiteralPath $inputFile -Destination "$dir/library/interference.pdf"
   $pdf=Read-QA7Hash "$dir/library/interference.pdf" $pdfDigest
   $entry=Get-QA7Gate
   Save-QA7 'approved.json' ([ordered]@{arm=$arm;seal=$seal;pdf=$pdf;worker=$cfg.("worker"+$arm);deps=$cfg.deps;entry=$entry})
   if(!$entry.ok){throw 'entry guard'}
   if($arm -eq 'A' -and [DateTimeOffset]::Now -gt $end.AddMinutes(-12)){throw 'too little time'}
   Write-Output "$arm entering $(Get-Date -Format o)"
   [PairSampler300]::Run($dir,$exe,"$t\pair300.cjs",$other,$end.ToUnixTimeMilliseconds())
   $gate=Get-QA7Gate
   $rest=Read-QA7Seal "$bundle/$arm" $cfg.$arm
   $copy=Read-QA7Seal "$dir/paired" $cfg.$arm
   $null=Read-QA7Hash $inputFile $pdfDigest
   $null=Read-QA7Hash "$dir/library/interference.pdf" $pdfDigest
   Save-QA7 'clear.json' ([ordered]@{arm=$arm;at=Get-Date -Format o;gate=$gate;original=$rest;copy=$copy;pdf=$pdf})
   if(!$gate.ok){throw 'post guard'}
   $events=Get-Content "$dir/events.jsonl" -Encoding UTF8|ConvertFrom-Json
   if($events[-1].name -ne 'done' -or $events[-1].denied -ne 0 -or $events[-1].started -ne $events[-1].exited){throw 'exit mismatch'}
   $loaded=$events|Where-Object name -eq 'loaded'
   $signature=$loaded.after -join '|'
   if(!$signature -or ($reference -and $reference -ne $signature)){throw 'instrument drift'}
   $reference=$signature
   $life=Import-Csv "$dir/processes.tsv" -Delimiter ([char]9)
   $start=@($life|Where-Object event -eq 'first')
   $gone=@($life|Where-Object event -eq 'gone')
   if($start.Count -ne $gone.Count -or @(Compare-Object $start $gone -Property 'pid@birth').Count){throw 'uncleared process tree'}
   Write-Output "$arm cleared $(Get-Date -Format o)"
 }
 Save-QA7 'both.json' ([ordered]@{finished=Get-Date -Format o;signature=$reference})
} catch {
 Save-QA7 'guard.json' ([ordered]@{at=Get-Date -Format o;error=$_.Exception.Message;line=$_.InvocationInfo.ScriptLineNumber})
 throw
}