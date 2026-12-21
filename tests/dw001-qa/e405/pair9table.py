"""Full app real saves. Require original XML apart from specified borders in table A."""
import pathlib,sys
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from pair9proof import *
def border(b):
 return {e.tag[len(W):]:(e.get(W+'val'),e.get(W+'sz')) for e in b if e.get(W+'val') not in ['none','nil']}
def strip(t):
 for kind in ['tcPr','tblPr']:
  for pr in t.find(W+'body').find(W+'tbl').iter(W+kind):
   for child in list(pr):
    if child.tag in [W+'tcBorders',W+'tblBorders']:pr.remove(child)
 return ET.tostring(t)
def verify_table(f,doc):
 src=qa/'layout/inputs'/(doc+'.docx')
 b,y,_=package(src);a,x,_=package(f);exact(a,b,{DOC})
 body=x[DOC].find(W+'body')
 assert [v.tag[len(W):]for v in body]==['tbl']+(['p'] if doc=='gap' else [])+['tbl','sectPr']
 t,t2=body.findall(W+'tbl')
 assert [c.get(W+'w') for c in t.find(W+'tblGrid')]==['1600']*5
 assert len(t.findall('.//'+W+'tblHeader'))==2
 assert [v.get(W+'val')for v in t.iter(W+'vMerge')]==['restart','continue']
 assert [v.get(W+'val')for v in t.iter(W+'gridSpan')]==['2','2']
 assert border(one(t,W+'tblPr/'+W+'tblBorders'))==dict(top=('single','12'),bottom=('single','12'))
 assert [len(row.findall(W+'tc')) for row in t.findall(W+'tr')]==[3,5,5,5]
 for k,row in enumerate(t.findall(W+'tr')):
  for cell in row.findall(W+'tc'):
   borders=border(one(cell,W+'tcPr/'+W+'tcBorders'))
   assert borders==[dict(top=('single','12')),dict(bottom=('single','6')),{},dict(bottom=('single','12'))][k]
 assert strip(x[DOC])==strip(y[DOC])
def clean(v):
 if isinstance(v,list):return [clean(e)for e in v]
 if isinstance(v,dict):return {k:clean(x)for k,x in v.items() if k not in ('originalStructure','rawTcPr')}
 return v
for doc,rid,cid in [('adjacent','637ccc56d5','c899074ae6'),('gap','5804d57227','b787571ddf')]:
 p,c=[tmp/('dw001-qa-p9table-'+v)for v in [rid,cid]]
 f=p/'workspace'/(doc+'.docx')
 m=environment(p);m2=environment(c)
 assert [i['op']for i in m if i['event']=='writeAudit']==['create','writeFile','sync','tx-prepare','tx-commit','tx-close']
 assert not any(i['event']=='writeAudit'for i in m2)
 assert sha(f)==sha(c/'workspace'/f.name)==get(p/'pass.json')['output']==get(c/'pass.json')['output']
 verify_table(f,doc)
 stage=lambda root,label:get(root/(label+'-pm.json'))
 first=stage(p,'open');edited=stage(p,'changed')
 assert first['items']==stage(p,'undo')['items']!=edited['items']==stage(p,'redo')['items']
 assert clean(edited['items'])==clean(stage(c,'open')['items'])
 for label in ['cell','design','changed','undo','redo','saved']:assert (p/(label+'.png')).stat().st_size>10000
 for label in ['missing','wrong-border','width','other']:
  a,x,_=package(f);t,t2=x[DOC].find(W+'body').findall(W+'tbl')
  if label=='missing':a[DOC]=package(qa/'layout/inputs'/f.name)[0][DOC]
  else:
   if label=='width':t.find(W+'tblGrid')[0].set(W+'w','1605')
   if label=='wrong-border':t.findall(W+'tr')[1].find('.//'+W+'bottom').set(W+'sz','12')
   if label=='other':t2.find('.//'+W+'t').text='多改'
   a[DOC]=ET.tostring(x[DOC])
  try:verify_table(pack(a),doc)
  except AssertionError:continue
  raise AssertionError(label)
 print(doc,rid,cid,sha(f),'undo, redo, 2 headers, cold, 4 negative controls')
