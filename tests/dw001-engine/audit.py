"""Compare full paths/CRC/XML in independent Python using locked synthetic inputs only."""
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile
from io import BytesIO
import sys,json,hashlib,posixpath
assert __debug__
d=Path(sys.argv[1])
assert d.resolve().parent==Path('.tmp').resolve() and d.name.startswith('dw001-engine-')
out=d/sys.argv[2]
q=d/'qa'
w='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
def sha(b):return hashlib.sha256(b).hexdigest()
def read(b):
    with ZipFile(BytesIO(b)) as z:
        assert z.testzip() is None
        parts={k:z.read(k) for k in z.namelist()}
        assert len(parts)==len(z.namelist())
    for k,v in parts.items():
        if not k.endswith(('.xml','.rels')):continue
        root=ET.fromstring(v)
        if k.endswith('.rels'):
            base=posixpath.dirname(posixpath.dirname(k))
            assert len({r.get('Id') for r in root})==len(root)
            for r in root:
                if r.get('TargetMode')!='External':
                    assert posixpath.normpath(posixpath.join(base,r.get('Target'))).lstrip('/') in parts
    return parts
def doc(p):return read(p.read_bytes())
main='word/document.xml'
chart='word/charts/chart1.xml'
sheet='xl/worksheets/sheet1.xml'
def diff(a,b):return sorted(k for k in set(a)|set(b) if a.get(k)!=b.get(k))
def exact(a,b,changes):
    assert diff(a,b)==sorted(changes),diff(a,b)
    for k in changes: assert b[k]==changes[k],k
def cells(xml):
    return {c.get('r'):{'formula':c.findtext('{*}f'),'v':c.findtext('{*}v'),'label':c.findtext('{*}is/{*}t')} for c in ET.fromstring(xml).iterfind('.//{*}c')}
def workbook(a,b,rate):
    wb='word/embeddings/'+('data' if rate else 'sample')+'.xlsx'
    exact(a,b,{chart:a[chart].replace(b'>1.8<',b'>1.9<'),wb:b[wb]})
    old,new=read(a[wb]),read(b[wb])
    oldCells,newCells=cells(old[sheet]),cells(new[sheet])
    assert diff(oldCells,newCells)==['B2'],diff(oldCells,newCells)
    assert oldCells['B2']['v']=='1.8' and newCells['B2']['v']=='1.9'
    addr='C2' if rate else 'D2'
    assert (newCells[addr]['formula'],newCells[addr]['v'])==(('SUM(2,3)','5') if rate else ('2+2','4'))
    if rate:
        assert newCells['B3']['v']=='2.4'
        assert ET.fromstring(b[main]).find('.//{*}oMath/{*}r/{*}t').text=='x+y=5'
        gold=doc(q/'fid/rate-after.docx')
        assert b[chart]==gold[chart] and new==read(gold[wb])
    exact(old,new,{sheet:old[sheet].replace(b'>1.8<',b'>1.9<')})
    return {'parts':diff(a,b),'nested':diff(old,new),'before':oldCells,'after':newCells}
report={}
a=doc(q/'fid/rate.docx')
try:workbook(a,doc(q/'fid/lost-neighbor.docx'),True)
except AssertionError as err:assert 'C2' in str(err)
else:raise AssertionError('missed lost C2')
for mode in ['active','headless']:
    for name in ['rate','branches']:
        src=q/('fid/rate.docx' if name=='rate' else 'extra/branches.docx')
        key=mode+'-'+name
        report[key]=workbook(doc(src),doc(out/(key+'.docx')),name=='rate')
        print('FID-02',key,'B2 only, formulas and caches retained')
tail=b'<w:p></w:p>'
for name,count in {'title-zero':0,'title-original':1,'title-break':2,'title-nav':0,'title-active':1,'title-typed':1,
                   'title-styled':1,'title-old-pm':1,'title-marked-pm':0,'title-two':2,'active-title':0,
                   'headless-title':0,'active-cleared':1}.items():
    src=name[6:] if name in ['title-break','title-original'] else 'zero'
    a,b=doc(q/('fid/'+src+'.docx')),doc(out/(name+'.docx'))
    expected=a[main].replace('试验报告 Report'.encode(),'DW001测试 A 试验报告 Report'.encode())
    if src=='zero' and count:
        addition={'title-typed':b'<w:p><w:r><w:t xml:space="preserve">Kept</w:t></w:r></w:p>',
                  'title-styled':b'<w:p><w:pPr><w:pageBreakBefore/></w:pPr></w:p>'}.get(name,tail*count)
        expected=expected.replace(b'</w:tbl>',b'</w:tbl>'+addition)
    exact(a,b,{main:expected})
    body=list(ET.fromstring(b[main]).find(w+'body'))
    tags=[x.tag[len(w):] for x in body]
    assert tags==['p']*3+['tbl']+['p']*count+['sectPr']
    report[name]={'order':tags,'source':src,'parts':diff(a,b),'sha256':sha(b[main])}
    print('FID-01',name,tags)
for kind in ['bar','line','pie']:
    b=doc(out/('insert-'+kind+'.docx'))
    assert ET.fromstring(b[chart]).find('.//{*}'+kind+'Chart') is not None
    p=list(ET.fromstring(b[main]).find(w+'body'))
    assert len(p)==4 and p[1].find('.//{*}chart') is not None
    assert [''.join(t.text for t in p[i].iter(w+'t')) for i in [0,2]]==['观察：Control 组显示稳定','差异可重复。保留尾注']
    print('CMD-056',kind)
assert len(json.loads((out/'cold.json').read_bytes()))==20
assert all(c['ok'] for c in json.loads((out/'checks.json').read_bytes())['checks'].values())
(out/'audit.json').write_text(json.dumps(report,indent=2))
