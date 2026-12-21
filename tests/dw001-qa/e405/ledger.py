"""Offline immutable records and drift checks, no application entry or writes."""
import sys,pathlib;sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from gates import *
from fontsize import verify,model,src
base=tmp/'dw001-mx-3a85edbe'
def compare(a,b):
 same=a.keys()&b.keys()
 return dict(shared=len(same),diff={k:[a[k],b[k]]for k in sorted(same)if a[k]!=b[k]},leftOnly=sorted(a.keys()-b.keys()))
def audit(root,d):
 return [k for k,v in d.items() if not (root/k).is_file() or sha(root/k)!=v.lower()]
versions={};sets={}
for n,size,pin in [('PAIR1',88,'67c83012'),('PAIR2',907,'7598cc16'),('PAIR3',909,'88911f82'),('PAIR4',910,'b08fbcce'),('PAIR5',911,'0a324fb4'),('backend1',62,'52f63982'),('backend2',71,'2ec70c9b'),('backend3',72,'5c20e0ab')]:
 root=base/n;f=root/'inputs.json';m=sets[n]=get(f)
 assert len(m)==size and sha(f).startswith(pin)
 a=versions[n]=dict(size=size,inputs=sha(f),bad=audit(root,m))
 b=root/'bundle.json'
 if b.is_file():
  a.update(bundle=sha(b),bundleCount=len(get(b)),bundleBad=audit(root/'bundle',get(b)))
for i,ref in [(2,'171134488'),(3,'171635837'),(4,'173012654')]:
 n='R'+str(i);root=tmp/'dw001-ed-1470c194'/n
 v=get(root/f'test-{ref}-verified.json');b=root/v['build'];h=get(b/'receipt.json');u=get(root/'inputs.json')
 d={k:a['sha'] for k,a in u['records'].items()};z=get(root/'build.json')
 assert sha(root/'inputs.json')==v['inputs'] and sha(b/'receipt.json')==v['receipt']
 sets[n]={k.replace(chr(92),'/'):v for k,v in h['before'].items()}
 versions[n]=dict(inputs=sha(root/'inputs.json'),count=len(d),bad=audit(root,d),before=len(h['before']),post=audit(root/'working',h['before']),drift=h['drift'],outputs={k:[len(a),audit(b/k,a)] for k,a in h['files'].items()},build=sha(root/'build.json'),loadedCount=len(z['inputs']),loadedBad=audit(root,z['inputs']|z['files']),deps=v['deps'],depsDrift=v['depsDrift'],selftest=sha(root/f'test-{ref}/result.json')==v['results'])
sets['FS2']=get(tmp/'dw001-qa-dx-fs2-12c507e0/seal.json')
delta={a+'-'+b:compare(sets[a],sets[b])for a,b in [('PAIR1','FS2'),('PAIR1','R2'),('R2','PAIR2'),('backend1','PAIR2'),('backend2','PAIR4'),('backend3','PAIR5'),('R3','PAIR2'),('R4','PAIR4')]}
assert delta['R2-PAIR2']['shared']==907 and len(delta['R2-PAIR2']['diff'])==6
for n,pair in [('mx-nbD0Dg','PAIR2'),('menu-UhKseW','PAIR2'),('menu-NY2jEf','PAIR3'),('menu-hR0QMR','PAIR5')]:
 delta[n]=compare(get(tmp/('dw001-'+n)/'inputs.json'),sets[pair])
def record(n,fn='result.json'):
 f,=tmp.glob('dw001-qa-*-'+n+'/r*/'+fn)
 return f,get(f)
mx={}
for n,fn in [('61b6193c78','partial.json'),('7d808c9935','result.json')]:
 p,d=record(n,fn);mx[n]={k:d[k]for k in ['seen','timeline','trace','writes','loaded']}
 for op in d['timeline']:
  pre,post=op['pre'],op['after'];assert pre['hash']==post['hash']==sha(R)
  if op['transport']!='rpc-23':assert pre['closed']==post['closed'] and pre['writes']==post['writes']
  else:assert post['closed']==sha(qa/'expected/repeat-after.docx')
  assert not post['extras']
assert [x[1] for x in mx['7d808c9935']['trace']]==['tool','cancelTool','tool','tool']
def sizes():
 from contextlib import redirect_stdout
 from io import StringIO
 report={}
 for n in ['600b582bd9','7cc54706be','552d727aa3','f7fc99ae7e']:
  p,d=record(n);f=p.parent/'cases-1440/size.docx';r=d['runs'][0]
  with redirect_stdout(StringIO()):verify(f)
  assert r['saved']['hash']==sha(f) and r['saved']['writes']==6
  for k in ['grow1','grow2','grow3','undo1','undo2','undo3','redo','saved']:
   z=r[k];assert z['pm']==[19,31]
   assert z['state']['dirty']==(not k.startswith('undo') and k!='saved')
   sz=[round(float(v[:-2])*0.75) for text,v in z['spans'] for _ in text]
   assert sz==[14]*18+[14 if k.startswith('undo') else 16]*12+[14]*4,(n,k,sz)
  report[n]=dict(hash=sha(f),ms=r['timing'],assets=d['assets']['entry.js'])
 for n,k in [('31721ebb55','600b582bd9'),('9ade9e89f9','552d727aa3')]:
  p,d=record(n);v=d['runs'][0];assert v['opened']['hash']==report[k]['hash'] and v['opened']['state']['editable']
  report[n]=v['timing']
 p=record('552d727aa3')[0].parent/'cases-1440/size.docx'
 a,x,_=package(p);runs=list(x[DOC].iter(W+'r'))
 negatives={'noChange':src/'size.docx','R3step':record('22085ed683')[0].parent/'cases-1440/size.docx'}
 for k,i in [('wrongTarget',1),('wrongSize',5),('outside',8),('neighbourPara',8)]:
  b,y,_=package(p);u=list(y[DOC].iter(W+'r'))[i]
  pr=u.find(W+'rPr')
  if pr is None:pr=ET.SubElement(u,W+'rPr')
  tag=pr.find(W+'sz')
  if tag is None:tag=ET.SubElement(pr,W+'sz')
  tag.set(W+'val','34' if i==5 else '32')
  if k=='wrongTarget':list(y[DOC].iter(W+'r'))[5].find(W+'rPr/'+W+'sz').set(W+'val','28')
  if k=='neighbourPara':
   y[DOC].find(W+'body').insert(1,ET.fromstring('<w:p xmlns:w="'+W[1:-1]+'"><w:r><w:t>多改</w:t></w:r></w:p>'))
  b[DOC]=ET.tostring(y[DOC]);negatives[k]=pack(b)
 for k,f in negatives.items():
  try:verify(f)
  except AssertionError:continue
  raise AssertionError('negative passed '+k)
 report['caught']=list(negatives)
 return report
out=dict(versions=versions,delta=delta,mx=mx,size=sizes())
print(json.dumps(out,ensure_ascii=False,indent=2))
