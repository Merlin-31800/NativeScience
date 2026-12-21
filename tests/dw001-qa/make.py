"""Hand-written OOXML. Does not read golden.json. Outputs only to a new directory."""
from pathlib import Path
from io import BytesIO
from zipfile import ZipFile, ZipInfo
from struct import pack
from zlib import crc32, compress
from xml.sax.saxutils import escape
import hashlib
import json

ROOT = Path(__file__).resolve().parent
W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
D = 'http://schemas.openxmlformats.org/drawingml/2006/'
P = 'http://schemas.openxmlformats.org/package/2006/'
NS = f'xmlns:w="{W}" xmlns:r="{R}" xmlns:wp="{D}wordprocessingDrawing" xmlns:a="{D}main" xmlns:pic="{D}picture"'
MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.'

def run(t, bold=False):
    return '<w:r>' + ('<w:rPr><w:b/></w:rPr>' if bold else '') + '<w:t>' + escape(t) + '</w:t></w:r>'

def para(runs, style='Normal'):
    return f'<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr>{runs}</w:p>'

def png():
    def chunk(k, v):
        return pack('>I',len(v)) + k + v + pack('>I',crc32(k+v))
    row = b'\0' + bytes([22,105,189])*16 + bytes([241,151,34])*16
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR',pack('>IIBBBBB',32,16,8,2,0,0,0))
            + chunk(b'IDAT',compress(row*16,0)) + chunk(b'IEND',b''))

STYLES = f"""<w:styles {NS}>
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="宋体"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style></w:styles>"""
IMAGE = f"""<w:r><w:drawing><wp:inline><wp:extent cx="609600" cy="304800"/><wp:docPr id="1" name="Marker"/>
<a:graphic><a:graphicData uri="{D}picture"><pic:pic>
<pic:nvPicPr><pic:cNvPr id="0" name="marker.png"/><pic:cNvPicPr/></pic:nvPicPr>
<pic:blipFill><a:blip r:embed="rImage"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="609600" cy="304800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"""

def rich_body():
    text = (run('中英混排 Sample A，') + '<w:commentRangeStart w:id="7"/>' + run('24 ms',True)
            + '<w:commentRangeEnd w:id="7"/><w:r><w:commentReference w:id="7"/></w:r>'
            + run('。') + '<w:hyperlink r:id="rLink">' + run('参见表一') + '</w:hyperlink>'
            + '<w:r><w:footnoteReference w:id="2"/></w:r>')
    def cell(t):
        content = run(t)
        if t == '组别 Group':
            content = '<w:bookmarkStart w:id="9" w:name="TableOne"/>' + content + '<w:bookmarkEnd w:id="9"/>'
        return '<w:tc><w:tcPr><w:tcW w:w="3600" w:type="dxa"/></w:tcPr>' + para(content) + '</w:tc>'
    table = ('<w:tbl><w:tblPr><w:tblW w:w="7200" w:type="dxa"/></w:tblPr>'
             '<w:tblGrid><w:gridCol w:w="3600"/><w:gridCol w:w="3600"/></w:tblGrid>'
             '<w:tr>' + cell('组别 Group') + cell('时间 Time') + '</w:tr><w:tr>' + cell('A') + cell('24 ms') + '</w:tr></w:tbl>')
    return para(run('试验报告 Report'),'Heading1') + para(text) + para(IMAGE) + table

def rels(rows):
    out = f'<Relationships xmlns="{P}relationships">'
    for key, kind, dst in rows:
        mode = ' TargetMode="External"' if kind == 'hyperlink' else ''
        out += f'<Relationship Id="{key}" Type="{R}/{kind}" Target="{dst}"{mode}/>'
    return out + '</Relationships>'

def package(body, rich=False, broken=False):
    files = {'_rels/.rels':rels([('rMain','officeDocument','word/document.xml')]), 'word/styles.xml':STYLES}
    types = {'document':'document.main','styles':'styles'}
    references = [('rStyles','styles','styles.xml')]
    hf = ''
    if rich:
        for kind, tag, label in [('header','hdr','页眉 Study 007'),('footer','ftr','页脚 End 007')]:
            key = 'r' + kind.title()
            hf += f'<w:{kind}Reference w:type="default" r:id="{key}"/>'
            files[f'word/{kind}1.xml'] = f'<w:{tag} {NS}>' + para(run(label)) + f'</w:{tag}>'
            types[kind+'1'] = kind
            references.append((key,kind,kind+'1.xml'))
        files['word/comments.xml'] = f'<w:comments {NS}><w:comment w:id="7" w:author="QA">' + para(run('请保留单位 ms')) + '</w:comment></w:comments>'
        files['word/footnotes.xml'] = (f'<w:footnotes {NS}>'
            '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>'
            '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
            '<w:footnote w:id="2">' + para('<w:r><w:footnoteRef/></w:r>'+run('仅限合成样本')) + '</w:footnote></w:footnotes>')
        for kind in ('comments','footnotes'):
            types[kind] = kind
            references.append(('r'+kind.title(),kind,kind+'.xml'))
        files['word/media/marker.png'] = png()
        if not broken:
            references.append(('rImage','image','media/marker.png'))
        references.append(('rLink','hyperlink','https://example.invalid/dw001#TableOne'))
    files['word/_rels/document.xml.rels'] = rels(references)
    files['word/document.xml'] = (f'<w:document {NS}><w:body>'+body+'<w:sectPr>'+hf+
        '<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>')
    files['[Content_Types].xml'] = (f'<Types xmlns="{P}content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Default Extension="png" ContentType="image/png"/>'
        + ''.join(f'<Override PartName="/word/{k}.xml" ContentType="{MIME}{v}+xml"/>' for k,v in types.items()) + '</Types>')
    buf = BytesIO()
    with ZipFile(buf,'w') as z:
        for k,v in sorted(files.items()):
            info = ZipInfo(k,(2024,1,1,0,0,0))
            info.create_system = 0
            info.external_attr = 32
            z.writestr(info,v)
    return buf.getvalue()

def write_set(folder, data):
    folder.mkdir(exist_ok=False)
    lock = {}
    for name, raw in sorted(data.items()):
        (folder/name).write_bytes(raw)
        lock[name] = {'bytes':len(raw),'sha256':hashlib.sha256(raw).hexdigest()}
    (folder/'files.json').write_bytes((json.dumps(lock,indent=2)+'\n').encode())

def shared():
    repeat = package(para(run('甲组：反应时间为 24 ms。乙组：反应时间为 24 ms。（复测）')))
    return {
        'repeat.docx': repeat,
        'cross.docx':package(para(run('观察：Control 组显示')+run('稳定',True))+para(run('差异',True)+run('可重复。保留尾注'))),
        'rich.docx':package(rich_body(),True),
        'base.docx':package(para(run('结果 Version A：24 ms。'))),
        'external.docx':package(para(run('结果 Version B：29 ms。'))),
        'missing-rel.docx':package(rich_body(),True,True),
        'bad-crc.docx':repeat.replace(b'24 ms',b'23 ms',1),
        'truncated.docx':repeat[:-22],
        'wrong-occurrence.docx':package(para(run('甲组：耗时 24 ms。乙组：反应时间为 24 ms。（复测）'))),
        'lost-bold.docx':package(para(run('观察：Control 组保持平稳'))+para(run('差别可复现。保留尾注'))),
    }

if __name__ == '__main__':
    write_set(ROOT/'shared',shared())
