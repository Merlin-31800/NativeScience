$ErrorActionPreference='Stop'
if([datetimeoffset]::Now -le [datetimeoffset]::Parse('2026-12-19T04:05:15+08:00')){throw 'Window reserved'}
$exe=(Resolve-Path 'node_modules/electron/dist/electron.exe').Path
$q=(Resolve-Path '.tmp/pr001-qa').Path
$env:TEMP=$env:TMP=$env:TMPDIR=$q
$env:QA_VERSION='F7B'
$env:QA_LOAD7='isolated'
$env:ELECTRON_RUN_AS_NODE='1'
$env:QA_RESUME=$env:QA_DOC=$env:QA_PROBE=$null
$others=@(Get-CimInstance Win32_Process -Filter "Name='electron.exe' OR Name='node.exe' OR Name='esbuild.exe'" | Where-Object { $_.ExecutablePath -eq $exe -or $_.CommandLine -match 'pr001-|nexus-agent-main' } | ForEach-Object {[pscustomobject]@{pid=$_.ProcessId;group=[regex]::Match($_.CommandLine,'pr001-[\w-]+').Value;name=$_.Name}})
$free=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory*1024
$cpu=(Get-CimInstance Win32_Processor|Measure-Object LoadPercentage -Average).Average
$disk=(Get-PSDrive -Name D).Free
$check=[pscustomobject]@{at=[datetimeoffset]::Now.ToString('o');other=$others;free=$free;cpu=$cpu;disk=$disk}
$check|ConvertTo-Json -Depth 5 | Tee-Object -FilePath "$q\gate-$([guid]::NewGuid().ToString('N')).json"
if($others.Count -or $free -lt 8GB -or $disk -lt 10GB -or $cpu -gt 85){throw 'Not isolated'}
& $exe tests/pr001-qa/m3.cjs long7 | Out-String
exit $LASTEXITCODE