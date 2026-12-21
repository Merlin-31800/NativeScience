# Only the verified CLI executable is allowed to use external sockets in live mode.
param([Parameter(Mandatory)][string]$run,[ValidateSet('edit','cold')][string]$step)
$ErrorActionPreference='Stop'
$src=Join-Path $PSScriptRoot '..\desktop\launch.ps1'
if ((Get-FileHash $src).Hash -ne '27847EC346F7894A97B6636EE5E60DA13BFEE1406BEA3EF5C91A4ED99ACACEDE') {throw 'launcher drift'}
$code=[IO.File]::ReadAllText($src)
$here=$PSScriptRoot
$code=$code.Substring($code.IndexOf('$project=')).Replace('Get-Item $PSScriptRoot','Get-Item $here')
$marker='. ([scriptblock]::Create($template.Substring($launch)))'
$start=$code.IndexOf($marker)
if($start -lt 0){ throw 'launcher marker' }
. ([scriptblock]::Create($code.Substring(0,$start)))
$tail=$template.Substring($launch)
if($step -eq 'edit' -and $env:QA_CLI){
 if(!(Test-Path -LiteralPath $env:QA_CLI -PathType Leaf) -or [IO.Path]::GetFileName($env:QA_CLI) -ne 'codex.exe'){throw 'CLI path'}
 if(!(Get-FileHash -LiteralPath $env:QA_CLI).Hash.Equals($env:QA_DIGEST,[StringComparison]::OrdinalIgnoreCase)){throw 'CLI mismatch'}
 $cs=[IO.File]::ReadAllText("$root\P13.cs")
 $imageName=@'
  [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
  static extern bool QueryFullProcessImageName(System.IntPtr process, uint flags, System.Text.StringBuilder image, ref int size);
  static bool VerifiedCli(System.Diagnostics.Process owner) {
    int size=32768;
    var path=new System.Text.StringBuilder(size);
    return QueryFullProcessImageName(owner.Handle,0,path,ref size) &&
        String.Equals(path.ToString(), Environment.GetEnvironmentVariable("QA_CLI"), StringComparison.OrdinalIgnoreCase);
  }
'@
 $allow=@'
      int pid = BitConverter.ToInt32(b,(i+1)*step);
      try {
        using(var owner=System.Diagnostics.Process.GetProcessById(pid)){
          if(VerifiedCli(owner)) {
            cliObservations++;
            continue;
          }
        }
      } catch (ArgumentException) {} catch (InvalidOperationException) {}
'@
 $cs=$cs.Replace('static int loopback=0;', 'static int loopback=0,cliObservations=0;'+[Environment]::NewLine+$imageName).Replace('      hits++;',$allow+[Environment]::NewLine+'      hits++;')
 $cs=$cs.Replace('clock.ElapsedMilliseconds>55000','clock.ElapsedMilliseconds>220000').Replace('"pids="+','"codexSocketObservations="+cliObservations+" pids="+')
 $cs=$cs.Replace('i<40&&Pids(job)','i<160&&Pids(job)')
 Write-LocalText "$root\P13.cs" $cs
 $tail=$tail.Replace('$block=((', '$vars.QA_CLI=$env:QA_CLI; $vars.QA_HOME=$env:QA_HOME; $vars.PATH=[IO.Path]::GetDirectoryName($env:QA_CLI)+";"+$vars.PATH; $block=((')
 $tail=$tail.Replace('env=$vars;', 'env="isolated with verified CLI";')
}
. ([scriptblock]::Create($tail))
