import sys,pathlib;sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from gates import *
P=tmp/'dw001-mx-3a85edbe/PAIR1'
F=tmp/'dw001-qa-dx-fs2-12c507e0'
assert sha(P/'inputs.json')=='67c83012cfb11ecdce99064908f662270e5353d77845b413eca9b4a96ed25a0f'
a,b=get(P/'inputs.json'),get(F/'seal.json')
assert len(a)==88 and len(b)==245 and len(a.keys()&b.keys())==66
for root,d in [(P,a),(F,b)]:
 for k,h in d.items():assert sha(root/k)==h
assert all(a[k]==b[k] for k in a.keys()&b.keys())
report={'unpaired':sorted(a.keys()-b.keys()),'runs':{}}
def getrun(n):
 p,=tmp.glob('dw001-qa-*-'+n+'/r*/result.json')
 d=get(p);r=p.parent
 l=(r/'native.log').read_text()
 assert 'visible=0 foreground=0 tcp=0 udp=0 exit=0' in l and 'remainingBeforeJobClose=0' in l and 'desktopClosed=True' in l
 assert not d['errors']
 base=F if 'fs2-' in str(r) else tmp/'dw001-qa-dx-12c507e0'
 assert d['core']==sha(base/'bin1/core.cjs')
 if d['shots']:assert d['assets']['entry.js']==sha(base/'bin1/entry.js')
 for k,s in d['shots'].items(): assert s['png']==sha(r/(k+'.png'))
 report['runs'][n]=[d['mode'],d['doc'],sha(p),d['core'],d['assets'],[x['op'] for x in d['writes']],{f.name:sha(f) for f in r.glob('*.out.docx')}]
 return d,r
for n in '145e568f66 de7cc0c503 482e7e4c24 a26ef4ff40'.split():
 d,r=getrun(n)
 save02(d,r/'repeat.out.docx')
 assert [w['op'] for w in d['writes']]==['create','writeFile','sync','tx-prepare','tx-commit','tx-close']
for n in '7898dfd261 de77d1f26a befb19f572 a9a28ade0f d12075d839 05c80acc11 16ff3b8223 416386bab9 ebf6351516 258935ac13 cd0b9a092e'.split():
 d,r=getrun(n);s=d['shots'];t=d['results']
 assert t['attempt']==False and t['copy'] and t['continue']
 assert t['external']==dict(sha=sha(B),ns=s['local']['mtime_ns'],size=A.stat().st_size)
 assert s['local']['hash']==sha(A) and s['conflict']['hash']==sha(B)==sha(r/'base.out.docx')
 assert any(x.get('code')=='EXTERNAL_MODIFIED' for x in d['io'])
 assert [x['n'] for x in d['writes'] if x['op']=='tx-prepare']==['copy.docx']*2
 assert [x['op'] for x in d['writes'][:s['conflict']['writes']]]==(['create','writeFile','sync','unlink'] if 'Late' in d['mode'] else [])
 for k in ['local','conflict','returned']:
  assert s[k]['s']['dirty'] and s[k]['s']['undo'] and s[k]['s']['ref']==dict(s['local']['s']['ref'],revision=2 if k=='returned' else 1)
 text=s['local']['s']['text']
 assert text==s['conflict']['s']['text'] and s['returned']['s']['text']==s['copy']['s']['text']==text+'Z'
 assert word(r/'copy.out.docx')[0]==text+'ZK'==s['continued']['s']['text']
 assert [x['hash'] for x in d['io'] if x['op']=='commit']==[s[k]['hash'] for k in ['copy','continued']]
for n,c in zip('1ce4a37f0f cfda99ef86 253a1194d2 4327cdb45d c51a30c48d 02c5f34620 708374c431'.split(),'1e08d56694 4a78e2a5fd d86f9fc642 2050813a48 1a857a341e c1ff85c540 102d5d4692'.split()):
 d,r=getrun(n);cold,q=getrun(c)
 for f in r.glob('*.out.docx'):
  name=f.name.split('.')[0]
  assert sha(f)==sha(q/(name+'-1.out.docx'))==cold['results'][name]['source']==cold['results'][name]['step1']['sha']
  if name.startswith(('rate','branches')):
   fid02('C2' if name.startswith('rate') else 'D2',f);continue
  title='核'+'一二'[int(name[-1])-1]+' Report'
  if name.startswith('typed'):
   a,x,_=package(f)
   body=one(x[DOC],W+'body');p=body[-2]
   assert body[-3].tag==W+'tbl' and p.tag==W+'p' and ''.join(p.itertext()).strip()=='X'
   body.remove(p);a[DOC]=ET.tostring(x[DOC]);f=pack(a)
  assert fid01(r/'tail.docx' if name.startswith('tail') else G,f,title)==int(name.startswith('tail'))
assert all(x==dict(open='CORRUPT_PACKAGE',commit='CORRUPT_PACKAGE',same=True,exists=False) for x in getrun('5c1192aeb5')[0]['results'].values())
assert len(report['runs'])==30
print(json.dumps(report,ensure_ascii=False))
