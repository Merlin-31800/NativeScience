"""Independent semantic assertions for chart, workbook and neighbouring formula. Optional candidate under an isolated QA directory."""
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile
from io import BytesIO
import posixpath,hashlib,json,sys
assert __debug__
tmp=Path(__file__).resolve().parents[3]/'.tmp'
folder=tmp/'dw001-qa-rate-49acc516'
def sha(b):return hashlib.sha256(b).hexdigest()
def unpack(b):
    with ZipFile(BytesIO(b)) as z:
        assert not z.testzip()
        files={i.filename:z.read(i) for i in z.infolist() if not i.is_dir()}
        assert len(files)==sum(not i.is_dir() for i in z.infolist())
    xml={n:ET.fromstring(v) for n,v in files.items() if n.endswith(('.rels','.xml'))}
    ts=xml['[Content_Types].xml']
    defaults={x.get('Extension') for x in ts if x.get('Extension')}
    overrides={x.get('PartName').lstrip('/') for x in ts if x.get('PartName')}
    assert all(n in overrides or n.split('.')[-1] in defaults for n in files)
    for n,t in xml.items():
        if not n.endswith('.rels'):continue
        src=posixpath.dirname(posixpath.dirname(n))
        assert len({x.get('Id') for x in t})==len(t)
        for r in t:
            if r.get('TargetMode')!='External':
                assert posixpath.normpath(posixpath.join(src,r.get('Target'))).lstrip('/') in files
    return files,xml
def verify(data,v,count,protection):
    files,xml=unpack(data)
    doc=xml['word/document.xml']
    assert len(doc.findall('{*}body/{*}p'))==count
    assert doc.find('.//{*}oMath/{*}r/{*}t').text=='x+y=5'
    assert len(doc.findall('.//{*}tbl'))==1 and len(doc.findall('.//{*}drawing'))==2
    if protection:
        p=xml['word/settings.xml'].find('{*}documentProtection')
        assert set(p.attrib.values())=={protection,'1'}
    c=xml['word/charts/chart1.xml']
    assert [x.text for x in c.iterfind('.//{*}f')]==['Sheet1!$B$1','Sheet1!$A$2:$A$3','Sheet1!$B$2:$B$3']
    assert [x.text for x in c.iterfind('.//{*}pt/{*}v')]==['Rate','Alpha','Beta',v,'2.4']
    book,trees=unpack(files['word/embeddings/data.xlsx'])
    assert trees['xl/workbook.xml'].find('.//{*}sheet').get('name')=='Sheet1'
    sheet=trees['xl/worksheets/sheet1.xml']
    cells={x.get('r'):x for x in sheet.iterfind('.//{*}c')}
    assert cells['B2'].find('{*}v').text==v and cells['B3'].find('{*}v').text=='2.4'
    assert 'C2' in cells and cells['C2'].findtext('{*}f')=='SUM(2,3)' and cells['C2'].findtext('{*}v')=='5','C2 formula lost'
    return files,book
m=(folder/'files.json').read_bytes()
assert sha(m)=='86c322f68ce4f30d8a2c3271558d1008285e6dbc49a3126f11072412a6270551'
results={}
for n,info in json.loads(m).items():
    b=(folder/(n+'.docx')).read_bytes()
    assert len(b)==info['size'] and sha(b)==info['sha256']
    try:results[n]=verify(b,'1.9' if n in ('rate-after','lost-neighbor') else '1.8',{'p100':100,'p1000':1000}.get(n,5),n if n in ('readOnly','trackedChanges') else None)
    except AssertionError as e:
        if n!='lost-neighbor' or str(e)!='C2 formula lost':raise
        print('EXPECTED REJECT',n,e)
    else:
        assert n!='lost-neighbor'
        print('OK',n,len(b),sha(b))
def compare(pair):
    for a,b,allowed in zip(results['rate'],pair,[{'word/embeddings/data.xlsx','word/charts/chart1.xml'},{'xl/worksheets/sheet1.xml'}]):
        assert a.keys()==b.keys()
        changes={n for n in a if a[n]!=b[n]}
        assert changes==allowed,changes
compare(results['rate-after'])
if len(sys.argv)>1:
    f=Path(sys.argv[1]).resolve()
    assert f.relative_to(tmp).parts[0].startswith('dw001-qa-') and f.suffix=='.docx'
    compare(verify(f.read_bytes(),'1.9',5,None))
    print('OK candidate core fields + unchanged part bytes, inspect changed XML separately')
