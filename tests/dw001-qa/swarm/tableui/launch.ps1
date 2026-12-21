# Reuse PAIR13's isolated desktop, hardware/network/IPC guards on the new bundle.
param([Parameter(Mandatory)][string]$run,[ValidateSet('edit','cold')][string]$step)
$ErrorActionPreference='Stop'
$project=(Get-Item $PSScriptRoot).Parent.Parent.Parent.Parent.FullName
$qa=Join-Path $project 'tests\dw001-qa\e405'
if($run -cnotmatch '^dw001-loopback-[a-zA-Z0-9_-]{6}$'){throw 'Bad directory'}
$root="$project\.tmp\$run"
$build="$root\build"
$exe="$project\node_modules\electron\dist\electron.exe"
$width=1440
$doc='adjacent.docx'
$port=0
if($step -eq 'edit'){
 $port=([Uri](Get-Content "$root\launch.json" -Raw -Encoding UTF8 | ConvertFrom-Json).baseURL).Port
 if($port -lt 1024){throw 'Loopback port missing'}
}
foreach($folder in 'session','roaming','dumps','logs','local','cache'){
 [void](New-Item -ItemType Directory -Path "$root\$folder")
}
function Check-LocalFile($file,$expected){
 if((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Link'}
 if((Get-FileHash -LiteralPath $file).Hash -ne $expected){throw "Digest $file"}
}
function Write-Json($file,$obj){[IO.File]::WriteAllText($file,($obj|ConvertTo-Json -Depth 9),(New-Object Text.UTF8Encoding($false)))}
Check-LocalFile $exe 'd6001225dce0df502929ab1ed85c5a9a24ce3e4ac86f6d2d7e4c9e55e5d146d3'
Check-LocalFile "$qa\p13.ps1" '5C0C31181591704E1A96221C0D48F1B7CA829E414FB1EF0268FB3A0B11891440'
Check-LocalFile "$qa\P13.cs" 'C27B260B22E17A87DC4C0D5CCA619702B524B292EC11EC7AA6F56F48AB70D476'
[IO.File]::Copy("$qa\P13.cs","$root\P13.cs")
# Keep the same offscreen transformations and process checks, replacing only the
# fixed PAIR13 file list and the UI scenario. The SHA above pins both ranges.
$template=[IO.File]::ReadAllText("$qa\p13.ps1")
$start=$template.IndexOf('function Write-LocalText')
$end=$template.IndexOf('[IO.File]::Copy("$PSScriptRoot\P13.cs"')
$launch=$template.IndexOf('Write-LocalText "$build\package.json"')
if($start -lt 0 -or $start -ge $end -or $end -ge $launch){throw 'Guard template drift'}
. ([scriptblock]::Create($template.Substring($start,$end-$start)))
. ([scriptblock]::Create($template.Substring($launch)))
