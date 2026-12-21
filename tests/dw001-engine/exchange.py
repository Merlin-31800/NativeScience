"""Synthetic images, independent XML/ZIP checks and third-party library round trip."""
from pathlib import Path
import io, json, sys, hashlib, zipfile, xml.etree.ElementTree as ET
import docx, PIL, PIL.Image
d = Path(sys.argv[1])
assert d.parent == Path('.tmp') and d.name.startswith('dw001-engine-')
out = d / sys.argv[2]
assert out.resolve().parent == d.resolve()
def parts(path):
    with zipfile.ZipFile(path) as z:
        assert z.testzip() is None
        assert len(set(z.namelist())) == len(z.namelist())
        files = {k: z.read(k) for k in z.namelist()}
        for k in files:
            if k.endswith(('.xml','.rels')): ET.fromstring(files[k])
        return files
def delta(src, dst):
    return sorted(k for k in set(src)|set(dst) if src.get(k)!=dst.get(k))
def png(image):
    stream=io.BytesIO()
    image.save(stream,format='PNG')
    return stream.getvalue()
def digest(data):
    return hashlib.sha256(data).hexdigest()
def write(name,data):
    with (out/name).open('xb') as f:f.write(data)
word='word/document.xml'
core='docProps/core.xml'
rel='_rels/.rels'
types='[Content_Types].xml'
image='word/media/marker.png'
if sys.argv[3]=='prepare':
    src=parts(d/'qa/shared/rich.docx')
    xml=src[word]
    s=xml.rindex(b'<w:p>',0,xml.index(b'<w:drawing>'))
    end=xml.index(b'</w:p>',s)+6
    copy=xml[s:end].replace(b'rImage',b'rOther').replace(b'marker.png',b'other.png').replace(b'id="1"',b'id="2"')
    src[word]=xml[:end]+copy+xml[end:]
    k='word/_rels/document.xml.rels'
    src[k]=src[k].replace(b'</Relationships>',b'<Relationship Id="rOther" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/other.png"/></Relationships>')
    img=PIL.Image.frombytes('RGB',(800,400),bytes([n%251 for n in range(800*400*3)]))
    src[image]=png(img)
    src['word/media/other.png']=png(PIL.Image.new('RGB',(32,16),'red'))
    write('small.png',png(img.resize((64,32))))
    with zipfile.ZipFile(out/'multi.docx','x',zipfile.ZIP_DEFLATED) as z:
        for k,v in src.items():z.writestr(k,v)
    src[core]=b'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title xml:lang="en">Old</dc:title><dc:creator>Author &amp; Co</dc:creator><cp:revision>41</cp:revision></cp:coreProperties>'
    src[rel]=src[rel].replace(b'</Relationships>',b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>')
    src[types]=src[types].replace(b'</Types>',b'<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>')
    with zipfile.ZipFile(out/'props.docx','x',zipfile.ZIP_DEFLATED) as z:
        for k,v in src.items():z.writestr(k,v)
    for file in ['active-title','active-rate','active-branches']:
        name=out/(file+'.docx')
        doc=docx.Document(name)
        run=doc.paragraphs[0].runs[-1]
        assert 'Report' in run.text
        run.text=run.text.replace('Report','Review')
        cell=doc.tables[0].cell(1,1).paragraphs[0].runs[0]
        assert cell.text=='24 ms'
        cell.text='25 ms'
        buf=io.BytesIO()
        doc.save(buf)
        write('exchange-'+file+'.docx',buf.getvalue())
else:
    report={'python':sys.version,'docx':docx.__version__,'pillow':PIL.__version__}
    def before(name):return parts(out/(name+'.docx'))
    src=before('multi')
    for name,original,expected in [('shrunk','multi',[image]),('props-edit','props',[core]),('props-del','props',[core]),('props-add','multi',[types,rel,core]),('props-mixed','props',[core,word])]:
        old=before(original)
        new=before(name)
        changes=delta(old,new)
        assert changes==sorted(expected),(name,changes)
        if name=='shrunk':
            assert PIL.Image.open(io.BytesIO(new[image])).size==(64,32)
            assert new[image]==(out/'small.png').read_bytes() and len(new[image])<len(old[image])
        elif name=='props-add':
            assert ET.fromstring(new[core]).find('{http://purl.org/dc/elements/1.1/}title').text=='New'
            assert any(x.get('Target')==core for x in ET.fromstring(new[rel]))
            assert any(x.get('PartName')=='/'+core for x in ET.fromstring(new[types]))
        elif name=='props-del':
            assert new[core]==old[core].replace(b'<dc:title xml:lang="en">Old</dc:title>',b'')
        else:
            assert new[core]==old[core].replace(b'>Old<',b'>A &amp; B &lt;$&amp;&gt;<')
        report[name]={k:digest(new[k]) for k in changes}
    for name in ['active-title','active-rate','active-branches']:
        orig=before(name)
        new=before('exchange-'+name)
        changes=delta(orig,new)
        report[name]={'thirdPartyDeltas':changes}
        lost=sorted(set(orig)-set(new))
        report[name].update(lostParts=lost,allPartsRetained=(set(orig)==set(new)))
        if lost:
            print('FAIL third-party package retention',name,lost)
            assert name=='active-branches' and lost==[core] and b'core.xml' not in orig[rel]
        assert not set(new)-set(orig)
        for k in new:
            if k==types:
                # Third-party encoders can map .xlsx via a default or via an override.
                def mapping(pkg):
                    root=ET.fromstring(pkg[types])
                    defaults={x.get('Extension'):x.get('ContentType') for x in root if x.get('Extension')}
                    overrides={x.get('PartName'):x.get('ContentType') for x in root if x.get('PartName')}
                    return {p:overrides.get('/'+p,defaults.get(p.split('.')[-1])) for p in pkg if p!=types}
                assert {k:v for k,v in mapping(orig).items() if k in new}==mapping(new)
            elif k.endswith(('.rels','.xml')):
                def tree(root):
                    return (root.tag,dict(root.attrib),(root.text or '').strip(),[tree(x) for x in root])
                expected=orig[k]
                if k==word:
                    head,mark,tail=expected.partition(b'<w:tbl>')
                    assert mark and b'>24 ms<' in head and b'>24 ms<' in tail
                    expected=head.replace(b'Report',b'Review',1)+mark+tail.replace(b'>24 ms<',b'>25 ms<',1)
                assert tree(ET.fromstring(expected))==tree(ET.fromstring(new[k])),k
            else:assert orig[k]==new[k],k
    write('exchange.json',json.dumps(report,indent=2).encode())
    print('exchange.json includes all package losses')
    if any(x.get('lostParts') for x in report.values() if isinstance(x,dict)):sys.exit(2)
