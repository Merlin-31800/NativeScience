# Offline calculation only. No application launch or writes.
param([Parameter(Mandatory=$true)][ValidatePattern('^pair300-[0-9a-f]{10}$')][string]$RunId)
$ErrorActionPreference='Stop'
$root=Join-Path (Resolve-Path '.tmp/pr001-qa').Path $RunId
function Read-PairMedian($xs) {
 if(@($xs).Count -ne 5){return $null}
 return @($xs|Sort-Object)[2]
}
function Get-PairWindow($data,$events,$round){
 $anchor=@($events|Where-Object {$_.name -eq 'anchor' -and $_.round -eq $round})[0]
 $checks=@($events|Where-Object {$_.name -eq 'check' -and $_.round -eq $round})
 $last=@($events|Where-Object {$_.name -eq 'endIdle' -and $_.round -eq $round})[0]
 $ids=@($anchor.roles.pid|Sort-Object)
 $clear=($anchor.s.clear -and $last.s.clear -and $last.s.rev -eq $anchor.s.rev -and $checks.Count -eq 5)
 $points=foreach($j in 26..30){
  $target=$anchor.anchor.utc+$j*1000
  $p=@($data|Where-Object tag -eq "idle$round-$j")
  $c=@($checks|Where-Object target -eq $target)
  if($p.Count -ne 1 -or $c.Count -ne 1){continue}
  $x=$p[0];$check=$c[0]
  $seen=@($x.members.Split(';')|ForEach-Object{[int]($_.Split('@')[0])}|Sort-Object)
  $roles=@($check.roles.pid|Sort-Object)
  $span=[double]$x.end-[double]$x.begin
  $offset=[double]$x.begin-$target
  $valid=($target -eq [double]$x.target -and $span -le 10 -and [math]::Abs($offset) -le 50 -and $check.check.clear -and $check.check.rev -eq $anchor.s.rev -and ($seen -join ',') -eq ($roles -join ',') -and ($seen -join ',') -eq ($ids -join ','))
  [pscustomobject]@{sec=$j;id=[int]$x.id;offset=$offset;width=$span;checkLag=$check.utc-$target;ok=$valid;ws=[int64]$x.ws/1MB;private=[int64]$x.private/1MB;members=[string]$x.members}
 }
 $range=($points.ws|Measure-Object -Maximum).Maximum-($points.ws|Measure-Object -Minimum).Minimum
 $stable=($clear -and @($points).Count -eq 5 -and !@($points|Where-Object{!$_.ok}).Count -and $range -le 8)
 return [ordered]@{stable=$stable;range=$range;ws=Read-PairMedian $points.ws;private=Read-PairMedian $points.private;idle=$last.t-$anchor.anchor.t;anchor=$anchor.anchor.utc;points=@($points)}
}
function Get-PairInterval($data,$from,$until,$baseline){
 $a=@($data|Where-Object{[double]$_.begin -ge $from -and [double]$_.begin -lt $until})
 if(!$a.Count){return @{n=0;from=$from;until=$until}}
 $peaks=[ordered]@{n=$a.Count;from=$from;until=$until;ms=$until-$from}
 foreach($field in 'ws','private'){
  $top=$a|Sort-Object {[int64]$_.$field} -Descending|Select-Object -First 1
  $peak=[int64]$top.$field/1MB
  $delta=if($null -ne $baseline.$field){$peak-$baseline.$field}
  $peaks[$field]=[ordered]@{id=[int]$top.id;ms=[double]$top.begin;tag=$top.tag;peak=$peak;delta=$delta;members=[string]$top.members}
 }
 return $peaks
}
function Read-PairDiagnostic($arm){
 $dir=Join-Path $root $arm
 $data=Import-Csv "$dir/batches.tsv" -Delimiter ([char]9)
 $events=Get-Content "$dir/events.jsonl" -Encoding utf8|ConvertFrom-Json
 $life=Import-Csv "$dir/processes.tsv" -Delimiter ([char]9)
 if($events[-1].name -ne 'done'){throw "incomplete arm $arm"}
 $base=Get-PairWindow $data $events 0
 $after=Get-PairWindow $data $events 1
 $e=@{}
 foreach($r in $events){if($r.name -notin 'ipc','begin'){$e[$r.name]=$r.utc}}
 $ipc=@($events|Where-Object name -eq 'ipc')
 $open=@($ipc|Where-Object op -eq 'open')[0]
 $asks=@($ipc|Where-Object op -eq 'ask')
 $cancel=@($ipc|Where-Object op -eq 'cancel')[0]
 $close=@($ipc|Where-Object op -eq 'close')[0]
 $rootGone=($events|Where-Object name -eq 'root').removal
 $fork=@($events|Where-Object name -eq 'fork')
 $exitEvents=@($events|Where-Object name -eq 'exit')
 $reply=@($events|Where-Object name -eq 'reply')
 $reopen=@($reply|Where-Object utc -ge $e.retry)[0]
 $progress=($events|Where-Object name -eq 'cancelClick').progress
 $cancelBegin=($events|Where-Object {$_.name -eq 'begin' -and $_.op -eq 'cancel'}).utc
 $closeBegin=($events|Where-Object {$_.name -eq 'begin' -and $_.op -eq 'close'}).utc
 $time=[ordered]@{prepare=$e.prepare;activate=$e.activate;open=$open.utc;first=$e.firstImage;read=$e.firstRead;progress=$progress;cancel=$e.cancelClick;cancelIPC=$cancelBegin;cancelReply=$cancel.utc;feedback=$e.feedback;firstEnd=$asks[0].utc;stopped=$exitEvents[0].utc;retry=$e.retry;reopen=$reopen.utc;answer=$asks[-1].utc;userClose=$e.closeClick;closeIPC=$closeBegin;closed=$close.utc;removed=$rootGone;exit=$exitEvents[-1].utc;done=$e.done}
 $windows=[ordered]@{open=@($e.activate,$open.utc);view=@($open.utc,$e.firstRead);read=@($e.firstRead,$e.cancelClick);cancel=@($e.cancelClick,$e.retry);reopen=@($e.retry,$reopen.utc);resume=@($reopen.utc,$asks[-1].utc);answer=@($asks[-1].utc,$e.closeClick);close=@($e.closeClick,$e.done);retry=@($e.retry,$asks[-1].utc);overall=@($e.activate,$e.done)}
 $result=[ordered]@{}
 foreach($k in $windows.Keys){$span=$windows[$k];$result[$k]=Get-PairInterval $data $span[0] $span[1] $base}
 $starts=@($life|Where-Object event -eq first)
 $ends=@($life|Where-Object event -eq gone)
 $info=@{}
 foreach($p in $starts){
  $key=$p.'pid@birth';$id=[int]$key.Split('@')[0]
  $w=@($fork|Where-Object pid -eq $id)
  $role=(($events|Where-Object name -eq setup).roles|Where-Object pid -eq $id).type
  if($w.Count){$role='parser'}
  if(!$role){$role='other'}
  $info[$key]=[ordered]@{pid=$id;type=$role;parent=[int]$p.parent;first=[double]$p.utc;gone=[double]($ends|Where-Object 'pid@birth' -eq $key).utc;fork=($fork|Where-Object pid -eq $id).utc;reply=($reply|Where-Object pid -eq $id).utc;exit=($exitEvents|Where-Object pid -eq $id).utc;n=0;maxWS=0;maxPrivate=0}
 }
 $totals=0;$dups=0;$extra=@();$bad=0;$t0=0;$last=0;$missing=0;$maxSpace=0;$ticks=0;$wide=0;$late=0;$maxLag=0;$maxWidth=0
 foreach($x in $data){
   $batch=@{};$w=0L;$v=0L
   foreach($part in $x.members.Split(';')){
    if(!$part){continue}
    $key,$ws,$private=$part.Split(',')
    if($batch.ContainsKey($key)){$dups++}
    $batch[$key]=1;$w+=[long]$ws;$v+=[long]$private
    $o=$info[$key];$o.n++
    if([long]$ws/1MB -gt $o.maxWS){$o.maxWS=[long]$ws/1MB;$o.wsAt=[int]$x.id}
    if([long]$private/1MB -gt $o.maxPrivate){$o.maxPrivate=[long]$private/1MB;$o.privateAt=[int]$x.id}
   }
   if($w -ne [int64]$x.ws -or $v -ne [int64]$x.private){$totals++}
   $ms=[double]$x.begin;$width=[double]$x.end-$ms;$lag=[math]::Abs($ms-[double]$x.target)
   if($x.tag -like 'root*'){
    $extra+=[ordered]@{tag=[string]$x.tag;id=[int]$x.id;elapsed=$ms-$rootGone;lag=$lag;width=$width;ws=$w/1MB;private=$v/1MB;members=[string]$x.members}
   }
   if($ms -lt $e.activate -or $ms -ge $e.done){if($lag -gt 50 -or $width -gt 10){$bad++};continue}
   $maxLag=[math]::Max([double]$maxLag,$lag);$maxWidth=[math]::Max([double]$maxWidth,$width)
   if($width -gt 10){$wide++};if($lag -gt 50){$late++}
   if($x.tag -ne 'tick'){continue}
   $ticks++
   if($last){
    $maxSpace=[math]::Max([double]$maxSpace,($ms-$last))
    $missing+=[int][math]::Round(([double]$x.target-$t0)/100)-1
   }
   $t0=[double]$x.target;$last=$ms
 }
 $coverage=@($ipc|Group-Object op,status|ForEach-Object{"$($_.name) $($_.count)"})
 $timing=[ordered]@{n=$data.Count;ticks=$ticks;missing=$missing;maxWidth=$maxWidth;maxSpace=$maxSpace;maxLag=$maxLag;wide=$wide;late=$late;outsideBad=$bad;sumErrors=$totals;duplicates=$dups;minFreeMiB=($data|ForEach-Object{[long]$_.free/1MB}|Measure-Object -Minimum).Minimum;maxCPU=($data|ForEach-Object{[double]$_.cpu}|Measure-Object -Maximum).Maximum}
 return [ordered]@{arm=$arm;time=$time;coverage=$coverage;base=$base;after=$after;extra=$extra;stages=$result;processes=$info;timing=$timing}
}
$both=[ordered]@{A=Read-PairDiagnostic 'A';B=Read-PairDiagnostic 'B'}
$both|ConvertTo-Json -Depth 9