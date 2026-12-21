"""Synthetic two-level header, 75 unique body rows, then a separate control table."""
from pathlib import Path
import hashlib,zipfile,io,re
here=Path(__file__).resolve().parent
b=(here/'inputs/gap.docx').read_bytes()
assert hashlib.sha256(b).hexdigest()=='bc7fdc33cb52b392519553f2be6a274e44c59efcdcf6ea7488f53ea9fc7faf46'
z=zipfile.ZipFile(io.BytesIO(b))
doc=z.read('word/document.xml').decode()
rows=list(re.finditer(r'<w:tr>.*?</w:tr>',doc,re.S))
assert len(rows)==8
head=re.sub(r'<w:tblHeader\s*/>','',doc[:rows[2].start()])
assert 'tblHeader' not in head
text=head+''.join(rows[2].group().replace('A一','ROW%03d'%i) for i in range(1,76))+doc[rows[3].end():]
assert text.count('ROW0')==75
buf=io.BytesIO()
with zipfile.ZipFile(buf,'w') as out:
    for k in z.namelist():out.writestr(zipfile.ZipInfo(k),text.encode() if k=='word/document.xml' else z.read(k))
raw=buf.getvalue()
target=here/'long.docx'
if target.exists():assert target.read_bytes()==raw
else:
    with target.open('xb') as f:f.write(raw)
print(hashlib.sha256(raw).hexdigest())
