# Explicit live invocation. Starts a visible application, consumes a model turn, leaves the app open.
param([switch]$Live, [switch]$Manual)
$ErrorActionPreference='Stop'
if($Live.IsPresent -eq $Manual.IsPresent){throw 'Choose -Manual for an empty chat or -Live for one submitted request.'}
$project=(Resolve-Path (Join-Path $PSScriptRoot '../../../..')).Path
$mode=if($Manual){'--manual'}else{'--live'}
$line=node (Join-Path $PSScriptRoot 'visible.cjs') $mode
if($LASTEXITCODE -or !$line.StartsWith('RUN ')){throw 'Preparation failed'}
$d=$line.Substring(4)
$exe=(Resolve-Path (Join-Path $project 'node_modules/electron/dist/electron.exe')).Path
$env:NEXUS_TEST_USERDATA=Join-Path $d 'profile'
$env:NEXUS_CONFIG_DIR=Join-Path $d 'profile/.nexus'
$env:NEXUS_BROWSER_RUNTIME_DIR=Join-Path $d 'profile/browser-service'
$proc=Start-Process -FilePath $exe -ArgumentList @('"' + $d + '" --lang=zh-CN') -WorkingDirectory (Join-Path $d 'workspace') -WindowStyle Normal -RedirectStandardError (Join-Path $d 'stderr.log') -RedirectStandardOutput (Join-Path $d 'stdout.log') -PassThru
[pscustomobject]@{Directory=$d;Pid=$proc.Id}
