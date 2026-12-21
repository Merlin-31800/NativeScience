"""Generate only local QA scripts from pinned, guarded launcher; no product source edits."""
from pathlib import Path
import hashlib
p=Path(__file__).resolve().parent
def original(name,h):
 b=(p.parent/'e405'/name).read_bytes()
 if hashlib.sha256(b).hexdigest()!=h:raise ValueError('launcher changed')
 return b.decode('utf-8-sig')
ps=original('r5.ps1','fc5f99c803161810ccce9bd22bbec458bc8ac8cf32bfd963af0e8ce2622138b1')
js=original('r5.cjs','1abe6a746db936e46b9ebb598956535ad0a2b18889fca564f2b3c9f29046fbeb')
ps=ps.replace('R5','R6').replace('r5-','wrap6-').replace('r5.cjs','wrap6.cjs').replace('r5.ps1','wrap6.ps1').replace('0e4362f47cc4cbe96eb5fda0e4bc918f491f9dea31b2dfcc5d0607c715892881','0b0af861e4b5d1f55f563b746d2e84e5a843ffddde5fcc712679c7606aea3e10')
ps=ps.replace('$width=1440)','$width=1440,[string]$coldRun="")')
extra=r'''$inputFile="$PSScriptRoot\inputs\wrap.docx"
$isCold='0'
if($coldRun){
 if($coldRun -cnotmatch '^[0-9a-f]{10}$'){throw 'Bad Run ID'}
 $inputFile="$project\.tmp\dw001-qa-wrap6-$coldRun\r$width\cases-$width\wrap.docx"
 if(!(Test-Path "$project\.tmp\dw001-qa-wrap6-$coldRun\r$width\checked.json")){throw 'unchecked'}
 $isCold='1'
}else{Check-LocalFile $inputFile '5f8e3ef653350c63288152e488f17ffcd819940b7f845629be5057027d8dd013'}
Copy-LocalFile $inputFile 'build\wrap.docx'
'''
ps=ps.replace(r'Write-Json "$root\inputs.json"',extra+r'Write-Json "$root\inputs.json"').replace('QA_WIDTH=', 'QA_COLD=$isCold; QA_WIDTH=')
js=js[:js.index("rec.open=await open('repeat')")]+(p/'steps.cjs').read_text(encoding='utf8')+js[js.rindex(' }finally{'):]
(p/'wrap6.ps1').write_text(ps,encoding='utf-8-sig')
(p/'wrap6.cjs').write_text(js,encoding='utf8')

