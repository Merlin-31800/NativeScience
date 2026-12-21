# Independent OOXML baseline and oracle. Works only on synthetic DX copies.
import shutil,sys,zipfile,hashlib,re,json,xml.etree.ElementTree as ET
from pathlib import Path
d=Path(sys.argv[1])
assert re.fullmatch(r'[a-zA-Z0-9_-]+',sys.argv[2])
assert d.resolve().parent==Path('.tmp').resolve() and d.parent==Path('.tmp') and d.name.startswith('dw001-engine-')
doc='word/document.xml'
def sha(b):return hashlib.sha256(b).hexdigest()
def package(p):
 with zipfile.ZipFile(p) as z:
  assert z.testzip() is None
  return {n:z.read(n) for n in z.namelist()}
def para(t):return '<w:p><w:r><w:t>'+t+'</w:t></w:r></w:p>'
def cell(t='',span=1,v='',extra='',props=''):
 s=f'<w:gridSpan w:val="{span}"/>' if span!=1 else ''
 if v:s+=f'<w:vMerge w:val="{v}"/>'
 return '<w:tc><w:tcPr>'+s+props+'</w:tcPr>'+para(t)+extra+'</w:tc>'
def row(cs,h=False):return '<w:tr><w:trPr>'+('<w:tblHeader/>' if h else '')+'</w:trPr>'+cs+'</w:tr>'
def table(rs,n=3):return '<w:tbl><w:tblPr><w:tblStyle w:val="DxChild"/><w:tblBorders><w:left w:val="nil"/><w:insideV w:val="single" w:sz="7"/></w:tblBorders><w:tblLook w:firstRow="1"/><w:tblCaption w:val="标识"/></w:tblPr><w:tblGrid>'+'<w:gridCol w:w="1500"/>'*n+'</w:tblGrid>'+rs+'</w:tbl>'
if sys.argv[2]=='prepare':
 z=package('tests/dw001-qa/shared/rich.docx')
 xml=z[doc].decode()
 picture=re.search('<w:drawing.*?</w:drawing>',xml,re.S)[0]
 fld='<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>'
 style='<w:style w:type="table" w:styleId="DxParent"><w:tblPr><w:tblBorders><w:top w:val="double" w:sz="16"/><w:bottom w:val="single" w:sz="8"/></w:tblBorders></w:tblPr></w:style><w:style w:type="table" w:styleId="DxChild"><w:basedOn w:val="DxParent"/><w:tblStylePr w:type="firstRow"><w:tcPr><w:tcBorders><w:right w:val="dashed" w:sz="5"/></w:tcBorders></w:tcPr></w:tblStylePr></w:style>'
 z['word/styles.xml']=z['word/styles.xml'].replace(b'</w:styles>',style.encode()+b'</w:styles>')
 small=table(row(cell('内')),1)
 sample=table(row(cell('甲',1,'restart')+cell('合计',2,props='<w:tcBorders><w:top w:val="single" w:sz="0"/></w:tcBorders>'),True)+row(cell('',1,'continue')+cell('左')+cell('右'),True)+row(cell()*3)+row(cell('1',extra=fld)+cell('2',extra='<w:p><w:r>'+picture+'</w:r></w:p>')+cell('3',extra=small+'<w:p/>')))
 covered=table(row(cell('全',3,'restart'),True)+row(cell('',3,'continue'),True)+row(cell('a')+cell('b')+cell('c')))
 for name,body in dict(pair=sample+covered,first=sample+para('题注'),last=para('题注')+sample,full=covered,ragged=table(row(cell()*3)+row(cell()*2)),orphan=table(row(cell('',1,'continue')+cell()*2))).items():
  z[doc]=(xml.split('<w:body>')[0]+'<w:body>'+body+'<w:sectPr/></w:body></w:document>').encode()
  with zipfile.ZipFile(d/(name+'.docx'),'x',zipfile.ZIP_DEFLATED) as out:
   for k,b in z.items():out.writestr(k,b)
 qa=Path('tests/dw001-qa/layout/inputs')
 rb=Path('.tmp/dw001-rb-fee394f9/fmt.docx')
 anchored=Path('.tmp/dw001-qa-wrap6-2afccd91e3/r1440/cases-1440/wrap.docx')
 assert sha(rb.read_bytes()).startswith('344a45ac756c') and sha(anchored.read_bytes()).startswith('ed775c8956')
 for src,n in [(rb,'fmt'),(rb,'fmtFull'),(anchored,'anchor')]+[(qa/(n+'.docx'),n) for n in ('wrap','gap','adjacent')]:
  with (d/(n+'.docx')).open('xb') as f:f.write(src.read_bytes())
 def variant(src,name,replace):
  with zipfile.ZipFile(d/(src+'.docx')) as z,zipfile.ZipFile(d/(name+'.docx'),'x',zipfile.ZIP_DEFLATED) as out:
   for k in z.namelist():
    b=z.read(k)
    if k=='word/document.xml':b=replace(b.decode()).encode()
    out.writestr(k,b)
 # Explicit legal gap on the final row, different from a missing physical cell.
 tail='<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>'+cell('B')+cell('C')+'</w:tr>'
 variant('first','skip',lambda s:s.replace('</w:tbl>'+para('题注'),tail+'</w:tbl>'+para('题注')))
 variant('wrap','attr',lambda s:s.replace('<a:blip r:embed="rImage"/>','<a:blip r:embed="rImage"><a:extLst><a:ext uri="synthetic"/></a:extLst></a:blip>',1))
 for n in ['fmt','fmtFull','gap','adjacent','skip']:
  shutil.copyfile(d/(n+'.docx'),d/('ed-'+n+'.docx'))
 for n,src in [('insert','adjacent'),('delete','adjacent'),('complex','first')]:
  shutil.copyfile(d/(src+'.docx'),d/(n+'.docx'))
 fixture=Path('.tmp/dw001-qa-fmtsrc-rs8_4pla/.tmp/dw001-qa-fmt-q53fhe/inherited.docx')
 missing=fixture.with_name('missing.docx')
 assert sha(missing.read_bytes()).startswith('d79bb675')
 shutil.copyfile(missing,d/'missing.docx')
 assert sha(fixture.read_bytes()).startswith('da4529a42ee4')
 shutil.copyfile(fixture,d/'inherited.docx')
 shutil.copyfile(qa/'format.docx',d/'format.docx')
 shutil.copyfile(d/'wrap.docx',d/'transition.docx')
 for src in ('gap','adjacent'):
  for row_index in (0,1,3):
   shutil.copyfile(d/(src+'.docx'),d/(src+'-row'+str(row_index)+'.docx'))
 sys.exit()

out=d/sys.argv[2]
w='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
def compare(name,src):
 a=package(d/(src+'.docx'));b=package(out/(name+'.docx'))
 assert set(a)==set(b)
 diff=[k for k in a if a[k]!=b[k]]
 assert diff==[doc],(name,diff)
 for k,v in b.items():
  if k.endswith(('.xml','.rels')):ET.fromstring(v)
 return a[doc],b[doc]
def tables(s):return ET.fromstring(s).find(w+'body').findall(w+'tbl')
def mask(s):
 return re.sub(rb'<w:(tblBorders|tcBorders)\b[^>]*>.*?</w:\1>',b'',s,flags=re.S)
def edge(el,k,width):
 v=el.find(w+k)
 assert v is not None
 if width:
  assert (v.get(w+'val'),v.get(w+'sz'),v.get(w+'color'))==('single',str(width),'000000'),(k,v.attrib,width)
 else:assert v.get(w+'val') in ('none','nil'),(k,v.attrib)
def widths(t):return [int(n.get(w+'w'))for n in t.find(w+'tblGrid')]
audit={}
for name in ['first','last','pair','full','adjacent','gap','fmt','fmtFull','ed-adjacent','ed-gap','ed-fmt','ed-fmtFull']:
 a,b=compare(name,'fmt' if name=='fmtFull' else name)
 assert mask(a)==mask(b),(name,'unrelated bytes')
 ts=tables(b)
 at={'fmt':8,'fmtFull':9}.get(name.removeprefix('ed-'),0)
 assert [i for i,(f,g) in enumerate(zip(tables(a),ts)) if ET.tostring(f)!=ET.tostring(g)]==[at]
 t=ts[at];rs=t.findall(w+'tr')
 assert [i for i,r in enumerate(rs) if r.find(w+'trPr/'+w+'tblHeader') is not None]==[0,1]
 tb=t.find(w+'tblPr/'+w+'tblBorders')
 for k in ('top','left','bottom','right','insideV','insideH'):edge(tb,k,12 if k in ('top','bottom') else 0)
 stats=[0,0,0,0];fills=0
 for i,r in enumerate(rs):
  col=0
  for c in r.findall(w+'tc'):
   props=c.find(w+'tcPr')
   span=props.find(w+'gridSpan')
   col+=int(span.get(w+'val')) if span is not None else 1
   if props.find(w+'shd') is not None:fills+=1
   cb=props.find(w+'tcBorders')
   for j,k in enumerate(('top','left','bottom','right')):
    width=12 if (k=='top' and i==0) or (k=='bottom' and i==len(rs)-1) else 6 if k=='bottom' and i==1 else 0
    edge(cb,k,width)
    stats[j]+=bool(width)
  assert col==len(widths(t))
 if name.removeprefix('ed-') in ('adjacent','gap'):assert widths(t)==[1600]*5
 if name.removeprefix('ed-')=='fmt':assert fills==8
 audit[name]=dict(hash=sha(b),masked=sha(mask(b)),grid=widths(t),fills=fills,lines=stats,physical=sum(len(r.findall(w+'tc')) for r in rs),partsChanged=[doc])
for n in ['rb-OC1fIW','rb-QtTPTh','rb-request']:
 p=d/(n+'.docx')
 if p.exists():
  ts=tables(package(p)[doc]);t=ts[8 if n=='rb-request' else 0]
  audit[n]=dict(sha=sha(p.read_bytes()),grid=widths(t),fills=len(t.findall('.//'+w+'shd')),top=[len(r.findall('.//'+w+'top'))for r in t.findall(w+'tr')])

for name in ('anchor','attr','wrap'):
 a,b=compare(name,name)
 ext=rb'<(?:wp:extent|a:ext)\s+cx="(\d+)" cy="(\d+)"/>'
 old=re.findall(ext,a)
 current=re.findall(ext,b)
 assert len(old)==len(current)==4
 assert current[:2]==[(b'2520000',b'1260000')]*2 and current[2:]==old[2:]
 assert re.sub(ext,b'-',a,count=2)==re.sub(ext,b'-',b,count=2),name
 audit[name]=dict(hash=sha(b),target=[2520000,1260000],control=[int(v) for v in current[2]],partsChanged=[doc])
for name,rows in [('insert',5),('delete',3)]:
 a,b=compare(name,name)
 assert ET.tostring(tables(a)[1])==ET.tostring(tables(b)[1])
 t=tables(b)[0]
 assert widths(t)==[1600]*5
 assert len(t.findall(w+'tr'))==rows and len(t.findall('.//'+w+'tblHeader'))==2
 assert len(t.findall('.//'+w+'vMerge'))==2 and len(t.findall('.//'+w+'gridSpan'))==2
 audit[name]=dict(rows=rows,grid=widths(t),partsChanged=[doc])
for src in ['gap','adjacent']:
 for at in [0,1,3]:
  n=src+'-row'+str(at)
  a,b=compare(n,n)
  orig=tables(a);changed=tables(b)
  assert len(changed)==len(orig)==2
  assert ET.tostring(orig[1])==ET.tostring(changed[1])
  assert re.findall(rb'<w:tblGrid\b.*?</w:tblGrid>',a,re.S)==re.findall(rb'<w:tblGrid\b.*?</w:tblGrid>',b,re.S)
  rows=changed[0].findall(w+'tr')
  flags=[r.find(w+'trPr/'+w+'tblHeader') is not None for r in rows]
  assert flags==[True,True,at==0,False,False],(n,flags)
  assert widths(changed[0])==[1600]*5
  assert len(changed[0].findall('.//'+w+'vMerge'))==2+int(at==0)
  assert len(changed[0].findall('.//'+w+'gridSpan'))==2
  assert list(orig[0].itertext())==list(changed[0].itertext())
  audit[n]=dict(headers=flags,widths=widths(changed[0]),gridBytesEqual=True,partsChanged=[doc])
a,b=compare('transition','transition')
draw=rb'<w:drawing>.*?</w:drawing>'
assert re.sub(draw,b'',a,count=1,flags=re.S)==re.sub(draw,b'',b,count=1,flags=re.S)
assert b'<wp:anchor' in b and b'<wp:wrapSquare' in b and b'cx="2520000" cy="1260000"' in b
audit['transition']=dict(anchorParagraphUnchanged=True,controlUnchanged=True)
assert (out/'inherited.docx').read_bytes()==(d/'inherited.docx').read_bytes()
assert [len(t.findall('.//'+w+'tcBorders')) for t in tables(package(d/'inherited.docx')[doc])]==[6,1]
audit['inherited']=dict(exactOriginal=True,cellBorders=6,partsChanged=[])
assert (out/'missing.docx').read_bytes()==(d/'missing.docx').read_bytes()
audit['missing']=dict(exactOriginal=True,partsChanged=[])
(out/'oracle.json').write_text(json.dumps(audit,indent=2))
print('verified',len(audit))
