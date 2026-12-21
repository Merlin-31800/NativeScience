"""Run with Python -I -B -S. Only writes in a new isolated case directory."""
import sys, hashlib, json, posixpath, zipfile, io, shutil, struct, warnings, runpy
from pathlib import Path

d = Path(sys.argv[1])
assert d.resolve().parent == Path('.tmp').resolve() and d.name.startswith('dw001-engine-')
q = d/'qa'
if not q.exists():
    q.mkdir()
    for folder in ['shared','boundary','expected']:
        shutil.copytree(Path('tests/dw001-qa')/folder,q/folder)
    for f in ['verify.py','golden.json','parts.json']:
        shutil.copyfile(Path('tests/dw001-qa')/f,q/f)
v = runpy.run_path(str(q/'verify.py'))
assert v['verify']() == json.loads((q/'parts.json').read_bytes())
assert v['digest']((q/'parts.json').read_bytes())=='39c75e7a9c5bb423d6c449e227dd8769f5cd458f9cf7f85a917b1fbdf885ce9f'
unpack, structure = v['unpack'], v['structure']
g = json.loads((q/'golden.json').read_bytes())
main = 'word/document.xml'
rels = 'word/_rels/document.xml.rels'
ct = '[Content_Types].xml'
wb = 'word/embeddings/sample.xlsx'
chart = 'word/charts/chart1.xml'
R = v['R']
P = 'http://schemas.openxmlformats.org/package/2006/relationships'
S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
def archive(parts):
    b = io.BytesIO()
    with zipfile.ZipFile(b,'w') as z:
        for name,raw in parts.items():
            z.writestr(zipfile.ZipInfo(name),raw,zipfile.ZIP_DEFLATED)
    return b.getvalue()
def graph(raw):
    xml, parts = unpack(raw)
    for name, root in xml.items():
        if not name.endswith('.rels'): continue
        ids = set()
        for r in root:
            assert r.get('Id') not in ids
            ids.add(r.get('Id'))
            if r.get('TargetMode') != 'External':
                assert posixpath.normpath(posixpath.join(posixpath.dirname(posixpath.dirname(name)),r.get('Target'))) in parts
        source = name.replace('_rels/','')[:-5]
        if source in xml:
            for node in xml[source].iter():
                for key, value in node.attrib.items():
                    if key.startswith('{'+R+'}'): assert value in ids
    return parts
def extra():
    p = unpack((q/'shared/rich.docx').read_bytes())[1]
    def insert(path,end,addition):
        assert end.encode() in p[path]
        p[path] = p[path].replace(end.encode(),addition.encode()+end.encode(),1)
    insert(ct,'</Types>',f'<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/><Override PartName="/{chart}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>')
    insert(rels,'</Relationships>',f'<Relationship Id="rChart" Type="{R}/chart" Target="charts/chart1.xml"/><Relationship Id="rSpare" Type="{R}/image" Target="media/spare.png"/><Relationship Id="rExtra" Type="urn:fixture" Target="../customXml/extra.xml"/>')
    p['word/media/spare.png']=p['word/media/marker.png']
    p['customXml/extra.xml']=b'<extra xmlns="urn:fixture"><unused/></extra>'
    p['docProps/core.xml']=b'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"><cp:revision>7</cp:revision></cp:coreProperties>'
    insert(main,'<w:t>中英混排 Sample A','<x:opaque xmlns:x="urn:fixture" x:value="unchanged"/>')
    insert(main,'<w:sectPr', f'''
<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
<w:ins w:id="8" w:author="QA"><w:p><w:r><w:t>Tracked</w:t></w:r></w:p></w:ins>
<w:p><w:del w:id="9" w:author="QA"><w:r><w:delText>old</w:delText></w:r></w:del><w:ins w:id="10" w:author="QA"><w:r><w:t>new</w:t></w:r></w:ins></w:p>
<w:p><w:r><w:drawing><wp:inline><wp:extent cx="5486400" cy="3200400"/><wp:docPr id="27" name="Chart"/><a:graphic><a:graphicData uri="{C}"><c:chart xmlns:c="{C}" r:id="rChart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
''')
    p[chart]=f'''<c:chartSpace xmlns:c="{C}" xmlns:r="{R}"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Speed</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:f>Sheet1!$A$2:$A$2</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Group</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>Sheet1!$B$2:$B$2</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="1"/><c:pt idx="0"><c:v>1.8</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart><c:externalData r:id="data"/></c:chartSpace>'''
    p['word/charts/_rels/chart1.xml.rels']=f'<Relationships xmlns="{P}"><Relationship Id="data" Target="../embeddings/sample.xlsx" Type="{R}/package"/></Relationships>'
    p[wb]=archive({
        ct:'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
        '_rels/.rels':f'<Relationships xmlns="{P}"><Relationship Id="doc" Type="{R}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        'xl/workbook.xml':f'<workbook xmlns="{S}" xmlns:r="{R}"><sheets><sheet name="Sheet1" sheetId="1" r:id="sheet"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels':f'<Relationships xmlns="{P}"><Relationship Id="sheet" Type="{R}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        'xl/worksheets/sheet1.xml':f'<worksheet xmlns="{S}"><sheetData><row r="1"><c r="B1" t="inlineStr"><is><t>Speed</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Group</t></is></c><c r="B2"><v>1.8</v></c><c r="D2"><f>2+2</f><v>4</v></c></row></sheetData></worksheet>'})
    return p
if sys.argv[2]=='prepare':
    target=q/'extra'
    target.mkdir()
    def emit(n,parts):
        (target/(n+'.docx')).write_bytes(archive(parts))
    p=extra()
    emit('branches',p)
    emit('signed',{**p,'_xmlsignatures/sig1.xml':'<Signature/>'})
    emit('xml',{**p,main:p[main].replace(b'</w:body>',b'</w:x>')})
    emit('path',{**p,'../bad.xml':'<bad/>'})
    emit('type',{**p,ct:p[ct].replace(b'document.main',b'not-docx.main')})
    emit('dangling',{**p,main:p[main].replace(b'rChart',b'rMissing')})
    raw=bytearray(archive(p))
    i=raw.index(b'PK\x01\x02')
    for offset in [i+24,22]: struct.pack_into('<I',raw,offset,3)
    (target/'size.docx').write_bytes(raw)
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        dup = target/'duplicate.docx'
        dup.write_bytes(archive(p))
        with zipfile.ZipFile(dup,'a') as z:z.writestr(main,p[main])
    graph(archive(p))
    sys.exit()
out=d/sys.argv[2]
diff={}
def read(name):return (out/(name+'.docx')).read_bytes()
def same_parts(name,source,expected):
    a=graph((q/(source+'.docx')).read_bytes())
    b=graph(read(name))
    diff[name]=[k for k in sorted(set(a)|set(b)) if a.get(k)!=b.get(k)]
    print(name,diff[name])
    assert set(diff[name])==set(expected)
    for k in expected: assert b[k]==expected[k],k
for n in ['cross','repeat']:
    a=read(n)
    assert structure(a)==g['edits'][n]['after']
    same_parts(n,'shared/'+n,{main:graph((q/('expected/'+n+'-after.docx')).read_bytes())[main]})
for n in [192,193]:
    src='boundary/blocks-'+str(n)
    rows=[[f'段落 {i:03} | Block {i:03}'] for i in range(1,n+1)]
    expected=graph((q/(src+'.docx')).read_bytes())[main].replace((rows[-1][0]+'</w:t>').encode(),(rows[-1][0]+' ✓</w:t>').encode())
    rows[-1][0]+=' ✓'
    assert structure(read('tail-'+str(n)))==rows
    same_parts('tail-'+str(n),src,{main:expected})
rich=g['rich']
rich['body'][1][0]='中英混排 Sample B，'
rich['table'][1][0]='B'
structure(read('rich'),rich)
for n,src in [('rich','shared/rich'),('branches','extra/branches')]:
    xml=graph((q/(src+'.docx')).read_bytes())[main].replace(b'Sample A',b'Sample B')
    if n=='rich':xml=xml.replace(b'<w:t>A</w:t>',b'<w:t>B</w:t>')
    same_parts(n,src,{main:xml})
before=graph((q/'extra/branches.docx').read_bytes())
after=graph(read('chart'))
same_parts('chart','extra/branches',{chart:before[chart].replace(b'>1.8<',b'>1.9<'),wb:after[wb]})
sheet='xl/worksheets/sheet1.xml'
book=graph(before[wb])
book[sheet]=book[sheet].replace(b'>1.8<',b'>1.9<')
assert graph(after[wb])==book
(out/'parts-diff.json').write_text(json.dumps(diff,indent=2))
print('PASS independent XML, CRC, graph, media and embedded sheet')