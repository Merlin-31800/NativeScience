import sys,pathlib;sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from gates import *
src=tmp/'dw001-qa-size-input-12c507e0'
def model(data):
 a,x,_=package(data)
 assert x['word/styles.xml'].find('.//'+W+'rPrDefault/'+W+'rPr/'+W+'sz').get(W+'val')=='28'
 out=[]
 for run in x[DOC].iter(W+'r'):
  def prop(n):
   tag=run.find(W+'rPr/'+W+n)
   return tag.get(W+'val','1') if tag is not None else None
  out.extend([(c,prop('sz') or '28',prop('szCs'),prop('b'),prop('i'),prop('color')) for c in ''.join(run.itertext())])
 return out
def verify(data):
 original=model(src/'size.docx');changed=model(data)
 assert ''.join(t[0] for t in original)==word(R)[0]
 assert len(original)==len(changed)
 for i,(x,y) in enumerate(zip(original,changed)):
  assert x[1]=='28' and y[1]==('32' if 18<=i<30 else '28'),(i,x,y)
  assert x[0]==y[0] and x[3:]==y[3:],(i,x,y)
  assert y[2] in (None,y[1]),(i,'szCs',y)
 print('verified 12 selected characters, rest unchanged')
if __name__=='__main__':
 if len(sys.argv)==1:
  src.mkdir()
  a=package(R)[0];k='word/styles.xml';a[k]=a[k].replace(b'w:sz w:val="22"',b'w:sz w:val="28"')
  def run(text,pr=''):return '<w:r>'+('<w:rPr>'+pr+'</w:rPr>' if pr else '')+'<w:t xml:space="preserve">'+text+'</w:t></w:r>'
  sz='<w:sz w:val="28"/>'
  sent=run('反应时间为','<w:i/>'+sz)+run(' 24 ','<w:b/><w:color w:val="CC0022"/>'+sz)+run('ms。',sz)
  a[DOC]=re.sub('<w:r>.*?</w:r>',run('甲组：')+sent+run('乙组：')+sent+run('（复测）'),a[DOC].decode()).encode()
  f=src/'size.docx';f.write_bytes(pack(a));print(sha(f))
  try:verify(f)
  except AssertionError as err:print('unchanged negative rejected',err)
  else:raise AssertionError('false positive')
 else:verify(pathlib.Path(sys.argv[1]))
