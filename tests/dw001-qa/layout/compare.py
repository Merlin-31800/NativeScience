"""Read-only comparison of R6 manual UI save and cold process. Exit 1 for a real mismatch."""
from pathlib import Path
import json,sys,re
sys.path.insert(0,str(Path(__file__).resolve().parent))
from verify import selfcheck, unpack, wrap_delta, unchanged, sha, D, E, check
tmp=Path(__file__).resolve().parents[3]/'.tmp'
def read(token,width,cold):
    check(re.fullmatch('[a-f0-9]{10}',token),'run id')
    root=tmp/(('dw001-qa-wrap7-' if sys.argv[1:]==['R7'] else 'dw001-qa-wrap6-')+token)/('r'+width)
    doc=(root/('cases-'+width)/'wrap.docx').read_bytes()
    d=json.loads((root/'result.json').read_bytes());r=d['runs'][0]
    check(r['cold']==cold and r['open']=='ready' and not d['errors'] and not r['end']['errors'],'open')
    check(json.loads((root/'checked.json').read_bytes())['exitCode']==0,'check')
    log=(root/'native.log').read_text()
    check('visible=0 foreground=0 tcp=0 udp=0 exit=0' in log and 'remainingBeforeJobClose=0' in log,'guard')
    check(d['host']==sha((root/'build/storage.cjs').read_bytes()) and r['assets']['entry.js']==sha((root/'build/ui/entry.js').read_bytes()),'loaded')
    check(sum(w['op']=='tx-commit' for w in d['writes'])==int(not cold),'commit')
    if cold:check(not d['writes'],'unexpected cold write')
    else:
        check(any(t[:3]==['click',True,'ctx-item'] for t in r['end']['events']),'context gesture')
        check(any(t[:3]==['keydown',True,'Enter'] for t in r['end']['events']),'enter gesture')
        check(r['steps'][0]['hash']==sha((root/'build/wrap.docx').read_bytes()),'input')
    s=r['steps'][-1]
    check(s['hash']==sha(doc) and not s['dirty'],'disk')
    check(sha((root/(width+'-'+s['label']+'.png')).read_bytes())==r['images'][s['label']]['hash'],'frame')
    (x,y,w,h),pw,ph,_=s['images'][0]
    check([pw,ph]==[32,16] and s['images'][1][0][2:]==[64,32],'source and control')
    side=[line for line in s['lines'] if line[1]<y+h and line[1]+line[3]>y]
    check(len(side)>0 and all(t[0]+t[2]<=x for t in side),'overlap or no side text')
    check(any(t[1]>=y+h and abs(t[0]+t[2]-x-w)<2 for t in s['lines']),'not aligned or no return to full width')
    return doc,s,len(side),d['host'],r['assets']['entry.js']
def compare(width,a,b):
    data,s,sa,ha,ja=read(a,width,False)
    other,t,sb,hb,jb=read(b,width,True)
    check(data==other and ha==hb and ja==jb,'pair')
    check(s['images'][0]==t['images'][0],'image moved')
    before,body=fixtures['wrap.docx']
    out=unpack(data);unchanged(before,out)
    cx,cy=wrap_delta(body,E.fromstring(out[D]))
    first=t['lines'][0][1]-s['lines'][0][1]
    control=t['images'][1][0][1]-s['images'][1][0][1]
    print(width,sha(data),'EMU',cx,cy,'side rows',sa,sb,'first y delta',first,'control y delta',control)
    return {'exactSize':(cx,cy)==(2520000,1260000),'exactRatio':cx==2*cy,'sameFlow':s['lines']==t['lines'] and control==0}
fixtures=selfcheck()
pairs=[('1440','2afccd91e3','9a4e844993'),('1280','f2cc63c876','5a6288035c')] if len(sys.argv)==1 else [sys.argv[1:]]
if sys.argv[1:]==['R7']:
    pairs=[('1440','3b66803cee','33901ae164'),('1280','50e5d0f4a9','e8c3209006')]
results=[compare(*pair) for pair in pairs]
print(results)
sys.exit(0 if all(all(x.values()) for x in results) else 1)

