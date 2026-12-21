"""Copy locked review fixtures into the independent run folder created by check.py."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
from io import BytesIO
import hashlib,json,sys,shutil
d=Path(sys.argv[1])
assert d.resolve().parent==Path('.tmp').resolve() and d.name.startswith('dw001-engine-')
out=d/'qa'/'fid'
out.mkdir()
src=Path('.tmp/dw001-qa-rate-49acc516')
def sha(b):return hashlib.sha256(b).hexdigest()
m=(src/'files.json').read_bytes()
assert sha(m)=='86c322f68ce4f30d8a2c3271558d1008285e6dbc49a3126f11072412a6270551'
for name,rec in json.loads(m).items():
    p=src/(name+'.docx')
    assert sha(p.read_bytes())==rec['sha256']
    shutil.copyfile(p,out/p.name)
pm=Path('.tmp/dw001-qa-49acc516b/r16bc4cd/ui-before.json').read_bytes()
assert sha(pm)=='fbf4f4d734aa831cebf4cf4894a0d71d7fb2037701853462bf62895cde25074d'
(out/'title.json').write_text(json.dumps(json.loads(pm)['pm']),encoding='utf8')
with ZipFile(d/'qa/shared/rich.docx') as z:
    rich={k:z.read(k) for k in z.namelist()}
for label,tail in [('zero',''),('original','<w:p/>'),('break','<w:p w:rsidR="00000001"><w:pPr><w:pageBreakBefore/><w:spacing w:after="240"/></w:pPr></w:p><w:p/>')]:
    with ZipFile(out/(label+'.docx'),'x',ZIP_DEFLATED) as z:
        for k,v in rich.items():
            if k=='word/document.xml':v=v.replace(b'</w:tbl><w:sectPr',b'</w:tbl>'+tail.encode()+b'<w:sectPr')
            z.writestr(k,v)
with ZipFile(out/'rate.docx') as z:
    parts={k:z.read(k) for k in z.namelist()}
wb='word/embeddings/data.xlsx'
sheet='xl/worksheets/sheet1.xml'
for label,before,after in [('formula-target',b'<v>1.8</v>',b'<f>0.9*2</f><v>1.8</v>'),('divergent',b'<v>2.4</v>',b'<v>2.5</v>')]:
    buf=BytesIO()
    with ZipFile(BytesIO(parts[wb])) as z, ZipFile(buf,'w') as result:
        for k in z.namelist():result.writestr(k,z.read(k).replace(before,after) if k==sheet else z.read(k))
    with ZipFile(out/(label+'.docx'),'x') as z:
        for k,v in parts.items():z.writestr(k,buf.getvalue() if k==wb else v)
