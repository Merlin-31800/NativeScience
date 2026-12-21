"""Offline QA oracle. Never drives the application or infers visual wrapping from XML."""
from pathlib import Path
import json,sys,hashlib,io,zipfile,xml.etree.ElementTree as E,struct,copy
ROOT=Path(__file__).resolve().parent/'inputs'
D='word/document.xml'
W='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
WP='{http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing}'
A='{http://schemas.openxmlformats.org/drawingml/2006/main}'
R='{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'
def sha(b):return hashlib.sha256(b).hexdigest()
def check(ok,code):
    if not ok:raise ValueError(code)
def unpack(raw):
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        check(len(z.namelist())==len(set(z.namelist())) and z.testzip() is None,'ZIP')
        files={k:z.read(k) for k in z.namelist()}
    for k,b in files.items():
        if k.endswith(('.xml','.rels')):E.fromstring(b)
    return files
def eq(e):
    return e.tag,sorted(e.attrib.items()),e.text if e.tag in (W+'t',W+'instrText') else (e.text or '').strip(),[eq(k) for k in e]
def txt(e):return ''.join(t.text or '' for t in e.iter(W+'t'))
def v(e,tag,attr='val'):
    n=e.find(W+tag)
    return n.get(W+attr) if n is not None else None
def fmt(doc,styles,after=False):
    pars=doc.find(W+'body').findall(W+'p')
    check([txt(p) for p in pars]==['方法 Method 24']*2+['甲[1]乙[1]HbA1c','边界外不得返回'],'text')
    bases={n.get(W+'styleId'):n for n in styles.findall(W+'style')}
    check(v(bases['QTitle'],'basedOn')=='QBase' and v(bases['QBase'],'basedOn')=='Normal','inheritance')
    base=bases['QBase'].find(W+'rPr')
    check(v(base,'sz')=='32' and base.find(W+'b') is not None and [v(base,'rFonts',k) for k in ('eastAsia','ascii','hAnsi')]==['黑体','Times New Roman','Times New Roman'],'font')
    pp=bases['QBase'].find(W+'pPr')
    def layout(n):return [v(n,'spacing',k) for k in ('before','after','line','lineRule')]+[v(n,'ind',k) for k in ('left','firstLineChars')]+[v(n,'jc')]
    check(layout(pp)==['120','240','360','auto','240','200','both'],'paragraph')
    check(layout(pars[2].find(W+'pPr'))==[None,'0',None,None,'0','0','center'],'zero')
    check(all(v(p.find(W+'pPr'),'pStyle')=='QTitle' for p in pars[:3]),'style')
    check(not list(pars[0].iter(W+'sz')),'first direct size')
    expected='32' if after else '30'
    check([r.get(W+'val') for r in pars[1].iter(W+'sz')]==[expected],'size')
    rs=pars[2].findall(W+'r')
    check([txt(r) for r in rs]==['甲','[1]','乙','[1]','HbA','1c'],'segments')
    check([v(r.find(W+'rPr'),'vertAlign') if r.find(W+'rPr') is not None else None for r in rs]==[None,'superscript',None,None,None,'subscript'],'scripts')
    plain=rs[3].find(W+'rPr')
    check(v(plain,'b')=='0' and v(plain,'sz')=='24','explicit false')
def tables(doc,gap):
    body=doc.find(W+'body')
    check([e.tag for e in body]==[W+'tbl']+([W+'p'] if gap else [])+[W+'tbl',W+'sectPr'],'table boundary')
    if gap:check(len(body[1])==0,'gap')
    for label,t in zip('AB',body.findall(W+'tbl'),strict=True):
        check(len(t.find(W+'tblGrid'))==5,'grid')
        rows=t.findall(W+'tr')
        cells=[r.findall(W+'tc') for r in rows]
        check([len(c) for c in cells]==[3,5,5,5],'row cardinality')
        check([[txt(c) for c in row] for row in cells]==[['指标'+label,'组甲','组乙'],['','例数','比例','例数','比例'],[label+'一','3','5.0%','2','3.3%'],[label+'二','4','6.7%','3','5.0%']],'table data')
        check([r.find('.//'+W+'tblHeader') is not None for r in rows]==[True,True,False,False],'header')
        borders=t.find('.//'+W+'tblBorders')
        check([(v(borders,k),v(borders,k,'sz')) for k in ('top','bottom','left','right','insideH','insideV')]==[('single','4')]*6,'base lines')
        grid=[]
        for i,row in enumerate(cells):
            logical=[]
            for c in row:
                pr=c.find(W+'tcPr');j=len(logical);span=int(v(pr,'gridSpan') or 1)
                merge=v(pr,'vMerge')
                check(merge=={(0,0):'restart',(1,0):'continue'}.get((i,j)),'merge')
                owner=(0,0) if merge=='continue' else (i,j)
                logical.extend([owner]*span)
                edge=pr.find(W+'tcBorders')
                if (i,j)==(1,3):check(edge is not None and (v(edge,'bottom'),v(edge,'bottom','sz'))==('single','12'),'override')
                else:check(edge is None,'unexpected border')
            grid.append(logical)
        check(grid==[[(0,0),(0,1),(0,1),(0,3),(0,3)],[(0,0),(1,1),(1,2),(1,3),(1,4)]]+[[(i,j) for j in range(5)] for i in (2,3)],'logical grid')
def images(d):
    body=d.find(W+'body')
    pics=list(body.iter(W+'drawing'))
    check(len(pics)==2 and all(e.find('.//'+A+'blip').get(R+'embed')=='rImage' for e in pics),'images')
    return [e[0] for e in pics]
def source_image(z,d):
    t,c=images(d)
    check([x.tag for x in (t,c)]==[WP+'inline']*2 and [e.find(WP+'docPr').get('name') for e in (t,c)]==['Marker','Control'],'input drawings')
    check([e.find(WP+'extent').get('cx') for e in (t,c)]==['609600']*2,'input width')
    check(struct.unpack('>II',z['word/media/marker.png'][16:24])==(32,16),'ratio')
    rel=E.fromstring(z['word/_rels/document.xml.rels'])
    check([e.get('Target') for e in rel if e.get('Id')=='rImage']==['media/marker.png'],'relationship')
    check(len(txt(d.find(W+'body')[2]))>250,'flow text')
def unchanged(z,after):
    check(set(z)==set(after),'part inventory')
    for k in z:
        if k!=D:check(z[k]==after[k],'part drift '+k)
def wrap_delta(before,doc):
    target,control=images(doc)
    check(eq(images(before)[1])==eq(control),'control changed')
    check(target.tag==WP+'anchor' and target.get('behindDoc') in ('0','false'),'not front anchor')
    wraps=[e for e in target if e.tag.startswith(WP+'wrap')]
    check(len(wraps)==1 and wraps[0].tag==WP+'wrapSquare' and wraps[0].get('wrapText') in ('bothSides','left','largest'),'not square')
    h=target.find(WP+'positionH')
    check(h is not None and h.findtext(WP+'align')=='right' and h.get('relativeFrom') in ('margin','column'),'right alignment unproven')
    size=target.find(WP+'extent')
    cx,cy=(int(size.get(k)) for k in ('cx','cy'))
    check(abs(cx-2520000)<=4763 and abs(cy-1260000)<=4763 and abs(cx-2*cy)<=9525,'extent or aspect')
    ext=target.find('.//'+A+'xfrm/'+A+'ext')
    check(ext is not None and (int(ext.get('cx')),int(ext.get('cy')))==(cx,cy),'transform')
    for tag in ['srcRect','stretch']:
        check([eq(x) for x in target.iter(A+tag)]==[eq(x) for x in images(before)[0].iter(A+tag)],'crop')
    check(eq(target.find(WP+'docPr'))==eq(images(before)[0].find(WP+'docPr')),'target identity')
    clone=copy.deepcopy(doc)
    drawing=next(clone.iter(W+'drawing'))
    drawing[0]=images(before)[0]
    check(eq(before)==eq(clone),'outside target')
    return cx,cy
def selfcheck():
    raw=(ROOT/'files.json').read_bytes()
    check(sha(raw)=='2b5c9a5a0fe09cf0406c5cadb0374a1e1cddeb5c41424cbdc4b21d0a29f6708e','manifest')
    sets={}
    for k,m in json.loads(raw).items():
        b=(ROOT/k).read_bytes()
        check(sha(b)==m['sha256'] and len(b)==m['bytes'],'source hash')
        z=unpack(b);d=E.fromstring(z[D]);sets[k]=(z,d)
        if k=='format.docx':fmt(d,E.fromstring(z['word/styles.xml']))
        elif k=='wrap.docx':source_image(z,d)
        else:tables(d,k=='gap.docx')
    def must_fail(code,fn,*args):
        try:fn(*args)
        except ValueError as e:
            if str(e)==code:return
            raise
        raise AssertionError('missed '+code)
    z,f=sets['format.docx'];styles=E.fromstring(z['word/styles.xml'])
    must_fail('size',fmt,f,styles,True)
    f2=copy.deepcopy(f);next(f2.iter(W+'vertAlign')).set(W+'val','baseline')
    must_fail('scripts',fmt,f2,styles)
    tb=sets['adjacent.docx'][1]
    must_fail('table boundary',tables,tb,True)
    tc=copy.deepcopy(tb);next(tc.iter(W+'gridSpan')).set(W+'val','1')
    must_fail('logical grid',tables,tc,False)
    tc=copy.deepcopy(tb);next(tc.iter(W+'vMerge')).set(W+'val','continue')
    must_fail('merge',tables,tc,False)
    tc=copy.deepcopy(tb);next(tc.iter(W+'tcBorders'))[0].set(W+'sz','4')
    must_fail('override',tables,tc,False)
    _,before=sets['wrap.docx']
    must_fail('not front anchor',wrap_delta,before,before)
    trial=copy.deepcopy(before);a,c=images(trial)
    a.tag=WP+'anchor';a.set('behindDoc','0')
    E.SubElement(a,WP+'wrapSquare',wrapText='bothSides')
    E.SubElement(E.SubElement(a,WP+'positionH',relativeFrom='column'),WP+'align').text='right'
    for e in [a.find(WP+'extent'),a.find('.//'+A+'xfrm/'+A+'ext')]:
        e.set('cx','2520000');e.set('cy','1260000')
    wrap_delta(before,trial)
    for reason,tag,attr,val in [('not square','wrapSquare','wrapText','right'),('extent or aspect','extent','cy','1000000'),('right alignment unproven','positionH','relativeFrom','character')]:
        test=copy.deepcopy(trial);images(test)[0].find(WP+tag).set(attr,val)
        must_fail(reason,wrap_delta,before,test)
    c.find(WP+'extent').set('cx','2520000')
    must_fail('control changed',wrap_delta,before,trial)
    print('4 fixture preflights, 11 in-memory negative checks. No product executions.')
    return sets
if __name__=='__main__':
    s=selfcheck()
    if sys.argv[1:]:
        kind,file=sys.argv[1:]
        check(kind in ('wrap','format'),'usage: wrap|format output.docx')
        z,before=s[kind+'.docx'];out=unpack(Path(file).read_bytes());unchanged(z,out)
        doc=E.fromstring(out[D])
        if kind=='wrap':print('XML subset, extent EMU:',wrap_delta(before,doc))
        else:
            fmt(doc,E.fromstring(out['word/styles.xml']),True)
            next(doc.iter(W+'sz')).set(W+'val','30')
            check(eq(before)==eq(doc),'unexpected format diff')
            print('Only second title direct size changed from 30 to 32 half-points.')

