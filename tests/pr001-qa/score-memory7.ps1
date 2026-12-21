param([Parameter(Mandatory=$true)][ValidatePattern('^mem7-[a-f0-9]{10}$')][string]$RunId)
$ErrorActionPreference='Stop'
$dir=Join-Path (Resolve-Path '.tmp/pr001-qa').Path $RunId
$log=Get-Content "$dir/events.jsonl" -Encoding UTF8|ConvertFrom-Json
$data=Import-Csv -LiteralPath "$dir/batches.tsv" -Delimiter "`t"
$life=Import-Csv -LiteralPath "$dir/processes.tsv" -Delimiter "`t"
function Get-Median7($a){$s=@($a|Sort-Object);if($s.Count -gt 0){$s[[int][Math]::Floor(($s.count-1)/2)]}}
function Get-Pair7($rows,$key){
 $first=Get-Median7 ($rows[0..4].$key)
 $last=Get-Median7 ($rows[15..19].$key)
 return @{first=$first;last=$last;delta=$last-$first}
}
$groups=@{}
foreach($e in $data){
 if($e.tag -ne 'tick'){$groups.Add($e.tag,$e)}
}
$obs=foreach($i in 0..20){
 $events=@($log|Where-Object round -eq $i)
 $anchor=$events|Where-Object name -eq 'anchor'
 $checks=@($events|Where-Object name -eq 'check')
 $complete=$events|Where-Object name -eq 'endIdle'
 $root=$events|Where-Object name -eq 'root'
 $baselineRev=$anchor.s.rev
 $clear=$anchor.s.clear -and $complete.s.clear -and $checks.Count -eq 5 -and ($complete.s.rev -eq $baselineRev) -and !@($checks|Where-Object{!$_.check.clear -or $_.check.rev -ne $baselineRev}).Count
 $points=@(26..30|ForEach-Object{$x=$groups["idle$i-$_"];if($x){$x}})
 $ws=@($points|ForEach-Object{[long]$_.ws/1MB})
 $priv=@($points|ForEach-Object{[long]$_.private/1MB})
 $span=($ws|Measure-Object -Maximum).Maximum-($ws|Measure-Object -Minimum).Minimum
 $width=($points|ForEach-Object{[double]$_.end-[double]$_.begin}|Measure-Object -Maximum).Maximum
 $late=($points|ForEach-Object{[math]::Abs([double]$_.begin-[double]$_.target)}|Measure-Object -Maximum).Maximum
 $roleMiss=0
 foreach($x in $points){
  $role=@($checks|Where-Object{$_.target -eq [double]$x.target}|ForEach-Object{$_.roles.pid}|Sort-Object)
  $seen=@($x.members.Split(';')|ForEach-Object{[int]($_.Split('@')[0])}|Sort-Object)
  if(($role -join ',') -ne ($seen -join ',')){$roleMiss++}
 }
 $valid=$clear -and $points.count -eq 5 -and $span -le 8 -and $late -le 50 -and $width -le 10 -and !$roleMiss
 $c=$groups["root$i"]
 [pscustomobject]@{i=$i;clear=$clear;points=$points.count;roleMiss=$roleMiss;stable=$valid;ws=Get-Median7 $ws;private=Get-Median7 $priv;range=$span;late=$late;width=$width;ws450=([long]$c.ws/1MB);private450=([long]$c.private/1MB);elapsed450=([double]$c.begin-[double]$root.removal);width450=([double]$c.end-[double]$c.begin);clearDelay=([double]$anchor.anchor.utc-[double]$root.removal)}
}
$rows=@($obs|Where-Object i)
$activation=$log|Where-Object name -eq 'activate'|Select-Object -First 1
$stop=$log|Where-Object name -eq 'done'
$active=@($data|Where-Object{[double]$_.begin -ge $activation.utc -and [double]$_.begin -le $stop.utc})
$peak=$active|Sort-Object {[long]$_.ws} -Descending|Select-Object -First 1
$privatePeak=$active|Sort-Object {[long]$_.private} -Descending|Select-Object -First 1
$ticks=@($active|Where-Object tag -eq 'tick')
$drift=@($ticks|ForEach-Object{[double]$_.begin-[double]$_.target})
$gaps=0
$prev=0
$longest=0
foreach($x in $ticks){if($prev){
 $gap=[double]$x.target-$prev
 if($gap -gt 101){$gaps+=[int][math]::Round($gap/100)-1}
 $longest=[math]::Max($longest,([double]$x.begin-$lastTick))
};$prev=[double]$x.target;$lastTick=[double]$x.begin}
$forks=@($log|Where-Object name -eq 'fork')
$exitEvents=@($log|Where-Object name -eq 'exit')
$starts=@($life|Where-Object event -eq 'first')
$gone=@($life|Where-Object event -eq 'gone')
$missing=@($forks|Where-Object{$worker=$_.pid;!@($starts|Where-Object{$_.'pid@birth' -like "$worker@*"}).Count})
$summary=[ordered]@{id=$RunId;firstUTC=$activation.utc;endUTC=$stop.utc;stable=@($rows|Where-Object stable).count;ws=Get-Pair7 $rows 'ws';private=Get-Pair7 $rows 'private';ws450=Get-Pair7 $rows 'ws450';private450=Get-Pair7 $rows 'private450';fork=$forks.Count;exits=$exitEvents.Count;observed=$starts.Count;gone=$gone.Count;missingWorkers=$missing.Count;total=$active.Count;ticks=$ticks.Count;missed=$gaps;maxSpacing=$longest;maxDelay=($drift|Measure-Object -Maximum).Maximum;over50=@($drift|Where-Object{[math]::Abs($_) -gt 50}).Count;wide=@($active|Where-Object{[double]$_.end-[double]$_.begin -gt 10}).Count;maxWidth=($active|ForEach-Object{[double]$_.end-[double]$_.begin}|Measure-Object -Maximum).Maximum;minFreeMiB=($active|ForEach-Object{[long]$_.free/1MB}|Measure-Object -Minimum).Minimum;maxCPU=($active|ForEach-Object{[double]$_.cpu}|Measure-Object -Maximum).Maximum;peak=$peak;peakWs=([long]$peak.ws/1MB);peakDelta=([long]$peak.ws/1MB-$obs[0].ws);privatePeak=([long]$privatePeak.private/1MB);privateDelta=([long]$privatePeak.private/1MB-$obs[0].private);base=$obs[0];rounds=$rows}
$summary|ConvertTo-Json -Depth 6