"""Create only new synthetic chart controls in a fresh QA directory. Uses no product module."""
from pathlib import Path
from zipfile import ZipFile,ZipInfo
from io import BytesIO
import sys,json,re,hashlib
from xml.etree import ElementTree as ET
qa=Path(__file__).resolve().parents[1]
assert __debug__ and re.fullmatch('dw001-qa-[a-z0-9-]+',sys.argv[1])
out=qa.parents[1]/'.tmp'/sys.argv[1]
assert out==out.resolve()
out.mkdir()
def sha(b):return hashlib.sha256(b).hexdigest()
def pack(items):
    buf=BytesIO()
    with ZipFile(buf,'w') as z:
        for n,b in sorted(items.items()):z.writestr(ZipInfo(n,(2026,1,1,0,0,0)),b)
    return buf.getvalue()
schema='http://schemas.openxmlformats.org/'
rel=schema+'officeDocument/2006/relationships'
ch=schema+'drawingml/2006/chart'
ss=schema+'spreadsheetml/2006/main'
def link(role,target):
    return f'<Relationships xmlns="{schema}package/2006/relationships"><Relationship Id="rId1" Type="{rel}/{role}" Target="{target}"/></Relationships>'
def book(v,loss):
    f='' if loss else '<c r="C2"><f>SUM(2,3)</f><v>5</v></c>'
    return pack({
      '[Content_Types].xml':f'<Types xmlns="{schema}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
      '_rels/.rels':link('officeDocument','xl/workbook.xml'),
      'xl/workbook.xml':f'<workbook xmlns="{ss}" xmlns:r="{rel}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':link('worksheet','worksheets/sheet1.xml'),
      'xl/worksheets/sheet1.xml':f'<worksheet xmlns="{ss}"><sheetData><row r="1"><c r="B1" t="inlineStr"><is><t>Rate</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Alpha</t></is></c><c r="B2"><v>{v}</v></c>{f}</row><row r="3"><c r="A3" t="inlineStr"><is><t>Beta</t></is></c><c r="B3"><v>2.4</v></c></row></sheetData></worksheet>'})
def chart(v):
    return f'''<c:chartSpace xmlns:c="{ch}" xmlns:r="{rel}"><c:chart><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>
<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Rate</c:v></c:pt></c:strCache></c:strRef></c:tx>
<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$3</c:f><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>Alpha</c:v></c:pt><c:pt idx="1"><c:v>Beta</c:v></c:pt></c:strCache></c:strRef></c:cat>
<c:val><c:numRef><c:f>Sheet1!$B$2:$B$3</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="2"/><c:pt idx="0"><c:v>{v}</c:v></c:pt><c:pt idx="1"><c:v>2.4</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>
<c:axId val="1"/><c:axId val="2"/></c:barChart>
<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/><c:crossAx val="2"/></c:catAx>
<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="l"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart><c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>'''
src=(qa/'shared/rich.docx').read_bytes()
assert sha(src)=='41476a1725d8da8e4627b167b05f1d922d929a11759fff549e2c3f2811535e28'
with ZipFile(BytesIO(src)) as z:base={n:z.read(n) for n in z.namelist()}
def create(v='1.8',loss=False,count=5,protection=None):
    items=base.copy()
    def insert(n,before,s):
        assert items[n].count(before.encode())==1
        items[n]=items[n].replace(before.encode(),(s+before).encode())
    def part(n,kind,data):
        insert('[Content_Types].xml','</Types>',f'<Override PartName="/word/{n}" ContentType="application/vnd.openxmlformats-officedocument.{kind}"/>')
        items['word/'+n]=data
    def add(role,target):
        insert('word/_rels/document.xml.rels','</Relationships>',f'<Relationship Id="r{role}" Type="{rel}/{role}" Target="{target}"/>')
    add('chart','charts/chart1.xml')
    part('charts/chart1.xml','drawingml.chart+xml',chart(v))
    part('embeddings/data.xlsx','spreadsheetml.sheet',book(v,loss))
    items['word/charts/_rels/chart1.xml.rels']=link('package','../embeddings/data.xlsx')
    if protection:
        add('settings','settings.xml')
        part('settings.xml','wordprocessingml.settings+xml',f'<w:settings xmlns:w="{schema}wordprocessingml/2006/main"><w:documentProtection w:edit="{protection}" w:enforcement="1"/></w:settings>')
    body=f'''<w:p><w:r><w:drawing><wp:inline><wp:extent cx="3657600" cy="1828800"/><wp:docPr id="2" name="QA Rate"/><a:graphic><a:graphicData uri="{ch}"><c:chart xmlns:c="{ch}" r:id="rchart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
<w:p><m:oMath xmlns:m="{schema}officeDocument/2006/math"><m:r><m:t>x+y=5</m:t></m:r></m:oMath></w:p>'''
    body+=''.join(f'<w:p><w:r><w:t>测量行 {i:04d} | Rate 1.8，ΔT = 2.4 °C。</w:t></w:r></w:p>' for i in range(6,count+1))
    insert('word/document.xml','<w:sectPr',body)
    return pack(items)
manifest={}
for n,args in {'rate':{},'rate-after':dict(v='1.9'),'lost-neighbor':dict(v='1.9',loss=True),'readOnly':dict(protection='readOnly'),'trackedChanges':dict(protection='trackedChanges'),'p100':dict(count=100),'p1000':dict(count=1000)}.items():
    buf=create(**args)
    (out/(n+'.docx')).write_bytes(buf)
    manifest[n]=dict(sha256=sha(buf),size=len(buf),bodyParagraphs=args.get('count',5),B2=args.get('v','1.8'),C2=None if args.get('loss') else 'SUM(2,3)',protection=args.get('protection'))
(out/'files.json').write_text(json.dumps(manifest,indent=2),encoding='utf8')
print(sha((out/'files.json').read_bytes()))
