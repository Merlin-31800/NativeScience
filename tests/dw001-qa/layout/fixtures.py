"""QA inputs only. No application imports or production serializer."""
import sys, pathlib
ROOT = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent))
from make import package, para, run, IMAGE, write_set, W, R, BytesIO, ZipFile, ZipInfo, png

def doc(body, styles='', image=False):
    with ZipFile(BytesIO(package(body))) as z:
        parts = {n:z.read(n) for n in z.namelist()}
    def append(name,end,fragment):
        parts[name] = parts[name].replace(end.encode(), (fragment+end).encode())
    append('word/styles.xml','</w:styles>',styles)
    if image:
        parts['word/media/marker.png']=png()
        append('word/_rels/document.xml.rels','</Relationships>',
               f'<Relationship Id="rImage" Type="{R}/image" Target="media/marker.png"/>')
    buf=BytesIO()
    with ZipFile(buf,'w') as z:
        for k,v in sorted(parts.items()):
            zi=ZipInfo(k,(2024,1,1,0,0,0));zi.create_system=0;zi.external_attr=32
            z.writestr(zi,v)
    return buf.getvalue()

def fmt():
    styles="""<w:style w:type="paragraph" w:styleId="QBase"><w:name w:val="QA Base"/>
<w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="120" w:after="240" w:line="360" w:lineRule="auto"/><w:ind w:left="240" w:firstLineChars="200"/><w:jc w:val="both"/></w:pPr>
<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="黑体"/><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="QTitle"><w:name w:val="QA Title"/><w:basedOn w:val="QBase"/></w:style>"""
    title='方法 Method 24'
    same=para(run(title),'QTitle')
    smaller=para('<w:r><w:rPr><w:sz w:val="30"/></w:rPr><w:t>'+title+'</w:t></w:r>','QTitle')
    def marked(text,prop):
        return '<w:r><w:rPr>'+prop+'</w:rPr><w:t>'+text+'</w:t></w:r>'
    mixed=('<w:p><w:pPr><w:pStyle w:val="QTitle"/><w:spacing w:after="0"/><w:ind w:left="0" w:firstLineChars="0"/><w:jc w:val="center"/></w:pPr>'
           +run('甲')+marked('[1]','<w:vertAlign w:val="superscript"/>')+run('乙')
           +marked('[1]','<w:b w:val="0"/><w:sz w:val="24"/>')+run('HbA')
           +marked('1c','<w:vertAlign w:val="subscript"/>')+'</w:p>')
    return doc(same+smaller+mixed+para(run('边界外不得返回')),styles)

def table(label):
    def cell(text,span=1,merge='',edge=''):
        prop=f'<w:tcW w:w="{span*1600}" w:type="dxa"/>'
        if span>1:prop+=f'<w:gridSpan w:val="{span}"/>'
        if merge:prop+=f'<w:vMerge w:val="{merge}"/>'
        if edge:prop+=f'<w:tcBorders><w:bottom w:val="single" w:sz="{edge}" w:color="000000"/></w:tcBorders>'
        return '<w:tc><w:tcPr>'+prop+'</w:tcPr>'+para(run(text))+'</w:tc>'
    def row(cells,h=False):
        return '<w:tr>'+('<w:trPr><w:tblHeader/></w:trPr>' if h else '')+cells+'</w:tr>'
    borders=''.join(f'<w:{key} w:val="single" w:sz="4" w:color="000000"/>' for key in ('top','left','bottom','right','insideH','insideV'))
    return ('<w:tbl><w:tblPr><w:tblW w:w="8000" w:type="dxa"/><w:tblCellSpacing w:w="0" w:type="dxa"/><w:tblBorders>'+borders
            +'</w:tblBorders></w:tblPr><w:tblGrid>'+'<w:gridCol w:w="1600"/>'*5+'</w:tblGrid>'
            +row(cell('指标'+label,merge='restart')+cell('组甲',2)+cell('组乙',2),True)
            +row(cell('',merge='continue')+''.join(cell(t,edge='12' if i==2 else '') for i,t in enumerate(['例数','比例','例数','比例'])),True)
            +row(''.join(cell(t) for t in [label+'一','3','5.0%','2','3.3%']))
            +row(''.join(cell(t) for t in [label+'二','4','6.7%','3','5.0%']))+'</w:tbl>')

def wrap():
    control=IMAGE.replace('id="1" name="Marker"','id="2" name="Control"')
    text='图旁观察文字必须沿图片左侧连续排布，越过底边后应恢复整行宽度。'
    return doc(para(run('仅改第一张图，保留对照图。',True))+para(IMAGE)
               +para(run(text*10))+para(run('此处是独立对照图。'))+para(control)
               +para(run('尾段 24 ms 不能更改。',True)),image=True)

if __name__=='__main__':
    write_set(ROOT/'inputs',{'format.docx':fmt(),'wrap.docx':wrap(),
        'adjacent.docx':doc(table('A')+table('B')),
        'gap.docx':doc(table('A')+'<w:p/>'+table('B'))})

