"""Independent synthetic package oracle. Use a fresh .tmp/dw001-engine-* directory."""
import sys,hashlib,zipfile,json,xml.etree.ElementTree as ET
from pathlib import Path
d=Path(sys.argv[1])
assert d.resolve().parent==Path('.tmp').resolve() and d.name.startswith('dw001-engine-')
out=d/sys.argv[2]
assert out.resolve().parent==d.resolve()
src=Path('.tmp/dw001-wr-4c45c32d/story.docx')
sha=lambda b:hashlib.sha256(b).hexdigest()
assert sha(src.read_bytes())=='6342957034cd899c45df9927d384d1191556f9b53903c53ba541cf20eb1c044b'
def read(p):
 with zipfile.ZipFile(p) as z:
  assert z.testzip() is None
  parts={k:z.read(k).decode() for k in z.namelist()}
  assert len(parts)==len(z.namelist())
  for v in parts.values():
   if v:ET.fromstring(v)
  return parts
body='word/document.xml'
head='word/header1.xml'
foot='word/footer1.xml'
fn='word/footnotes.xml'
en='word/endnotes.xml'
sample=read(src)
W='http://schemas.openxmlformats.org/wordprocessingml/2006/main'
R='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
when='2026-12-20T00:00:00Z'
def mark(k,id,who,text):
 return f'<w:{k} w:id="{id}" w:author="{who}" w:date="{when}">{text}</w:{k}>'
def run(t):return f'<w:r><w:t>{t}</w:t></w:r>'
def ins(i,t):return mark('ins',i,'乙',run(t))
def delete(i,t):return mark('del',i,'丙',f'<w:r><w:delText>{t}</w:delText></w:r>')
fmt=mark('rPrChange',7,'丁','<w:rPr><w:i/></w:rPr>')
ppr=mark('pPrChange',8,'戊','<w:pPr><w:jc w:val="right"/></w:pPr>')
multi=sample.copy()
multi[body]=multi[body].replace('<w:sectPr>',f'''<w:p><w:r><w:footnoteReference w:id="3"/></w:r><w:r><w:endnoteReference w:id="3"/></w:r></w:p><w:p><w:r><w:pict xmlns:v="urn:schemas-microsoft-com:vml"><v:shape id="box" style="position:absolute;width:240pt;height:80pt"><v:textbox><w:txbxContent><w:p><w:pPr><w:jc w:val="center"/>{ppr}</w:pPr>{run('lead')}{ins(9,'textbox')}{delete(10,'lost')}</w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p><w:sectPr><w:footerReference w:type="default" r:id="id3"/>''')
multi[head]=multi[head].replace('</w:hdr>',f'<w:p><w:r><w:rPr></w:rPr><w:t>stay</w:t></w:r>{delete(12,"stay-deleted")}</w:p></w:hdr>')
multi[foot]=f'<w:ftr xmlns:w="{W}"><w:p>{run("page")}{ins(2,"footer")}</w:p></w:ftr>'
for k,name,i in [(fn,'footnote',4),(en,'endnote',5)]:
 multi[k]=f'''<w:{name}s xmlns:w="{W}">
<w:{name} w:id="-1" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:{name}>
<w:{name} w:id="3"><w:p><w:r><w:{name}Ref/></w:r>{run("before")}{ins(i,name)}{delete(6,"removed")}<w:r><w:rPr><w:b/>{fmt}</w:rPr><w:t>end</w:t></w:r></w:p></w:{name}>
<w:{name} w:id="4"><w:p>{ins(i,"neighbour")}</w:p></w:{name}>
</w:{name}s>'''
for i,(k,name) in enumerate([(foot,'footer'),(fn,'footnotes'),(en,'endnotes')],3):
 r='word/_rels/document.xml.rels'
 multi[r]=multi[r].replace('</Relationships>',f'<Relationship Id="id{i}" Type="{R}/{name}" Target="{k[5:]}"/></Relationships>')
 t='[Content_Types].xml'
 multi[t]=multi[t].replace('</Types>',f'<Override PartName="/{k}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.{name}+xml"/></Types>')
if sys.argv[2]=='prepare':
 if not (d/'story.docx').exists():(d/'story.docx').write_bytes(src.read_bytes())
 with zipfile.ZipFile(d/'multi.docx','x',zipfile.ZIP_DEFLATED) as z:
  for k,v in multi.items():z.writestr(k,v)
else:
 report={}
 def check(name,base,k,old,new):
  pkg=read(out/(name+'.docx'))
  assert old and base[k].count(old)==1
  expected={**base,k:base[k].replace(old,new)}
  assert set(pkg)==set(expected)
  for path in expected:assert pkg[path]==expected[path],(name,path,pkg[path][:300])
  report[name]={'part':k,'sha':sha(pkg[k].encode())}
 for mode in ['accept','reject']:
  for base,tag in [(sample,'story'),(multi,'multi')]:
   check(tag+'-'+mode,base,head,ins(2,'页眉插入'),run('页眉插入') if mode=='accept' else '')
 check('footer',multi,foot,ins(2,'footer'),run('footer'))
 check('footnote',multi,fn,ins(4,'footnote'),'')
 check('endnote',multi,en,delete(6,'removed'),run('removed'))
 check('format',multi,fn,'<w:b/>'+fmt,'<w:i/>')
 check('textbox',multi,body,ins(9,'textbox'),run('textbox'))
 check('textbox-del',multi,body,delete(10,'lost'),'')
 check('textbox-format',multi,body,'<w:jc w:val="center"/>'+ppr,'<w:jc w:val="right"/>')
 for mode in ['accept','reject']:
  pkg=read(out/('all-'+mode+'.docx'))
  expected=sample.copy()
  expected[head]=expected[head].replace(ins(2,'页眉插入'),run('页眉插入') if mode=='accept' else '')
  expected[body]=expected[body].replace(mark('ins',1,'甲',run('正文插入')),'<w:r><w:t xml:space="preserve">正文插入</w:t></w:r>' if mode=='accept' else '')
  assert pkg==expected,mode
  report['all-'+mode]={'parts':[body,head]}
 if json.loads((out/'checks.json').read_bytes()).get('driver')=='ed':
  check('fs-header',multi,head,ins(2,'页眉插入'),run('页眉插入'))
  check('fs-footnote',multi,fn,ins(4,'footnote'),'')
 (out/'oracle.json').write_text(json.dumps(report,indent=2))
 print('exact packages',len(report))
