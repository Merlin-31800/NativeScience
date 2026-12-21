"""Check emitted component evidence, not product UI. Never infer success from process exit."""
import sys,pathlib,math
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from verify import *

p=Path(sys.argv[1]).resolve()
check(p.is_relative_to(ROOT.parents[3]/'.tmp') and p.name.startswith('dw001-qa-fmt-'),'path')
manifest=json.loads((p/'manifest.json').read_bytes())
check(sha((p/'probe.cjs').read_bytes())==manifest['sha'],'executable')
selfcheck()
for f,vv in manifest['inputs'].items():
    check(sha((p/f).read_bytes())==vv['sha256'],'input '+f)
    if (ROOT/f).exists():check((ROOT/f).read_bytes()==(p/f).read_bytes(),'original '+f)
def records(k):
    rows=json.loads((p/(k+'.json')).read_bytes())
    data={x['name']:x for x in rows}
    check(len(data)==len(rows) and all(math.isfinite(x['ms']) and x['ms']>=0 for x in rows),'trace')
    return data
r,c=records('run'),records('cold')
more='combo.docx' in manifest['inputs']
check(len(c)==5 and len(r)==(54 if more else 36),'incomplete')
if more:
    ver=sys.argv[2] if len(sys.argv)>2 else 'PAIR9'
    pin={'PAIR9':'835d21e8adaa','PAIR10':'6970716c04c6','PAIR12':'0224cf6dca77'}[ver]
    raw=(ROOT.parents[3]/'.tmp/dw001-mx-3a85edbe'/ver/'inputs.json').read_bytes()
    check(sha(raw).startswith(pin),'version')
    pair=json.loads(raw)
    if ver in ('PAIR10','PAIR12'):
        old=ROOT.parents[3]/'.tmp/dw001-qa-fmtsrc-rs8_4pla/.tmp/dw001-qa-fmt-q53fhe'
        check(all((old/k).read_bytes()==(p/k).read_bytes() for k in manifest['inputs']),'changed fixture')
    src={k:v for k,v in manifest['pins'].items() if k.startswith('src/')}
    check(len(src)==232 and all(pair.get(k)==v for k,v in src.items()),'source mismatch')
def package(k):
    return unpack((p/(k+'.docx')).read_bytes())
def compare(k,suffix='out'):
    z,o=package(k),package(k+'-'+suffix)
    unchanged(z,o)
    return E.fromstring(z[D]),E.fromstring(o[D])
issues=[]
def expect(ok,label):
    if not ok:issues.append(label)
def unchanged_state(v):
    return not v['changed'] and v['undo'][0]==v['undo'][1]
def receipt(k,status,reason,delta):
    e=r[k]; x=e['x']
    check(x['status']==status and x['mutated']==bool(delta) and x['saved'] is False,k)
    check(e['changed']==bool(delta) and e['undo'][1]-e['undo'][0]==int(bool(delta)),k+' state')
    check(x['items'] and all((i['status'],i['reason'],i['changed'])==(status,reason,delta) for i in x['items']),k+' items')
def font():
    for sample,pt in [(r,15),(c,16)]:
        a,b,d=[sample[k]['x'] for k in ('inherit','direct','mixed')]
        check([a['fontSizePt'],b['fontSizePt'],d['fontSizeStatus']]==[16,pt,'mixed'],'sizes')
        face=a['runs'][0]['font']
        check([face[k]['value'] for k in ('eastAsia','latin','bold')]==['黑体','Times New Roman',True],'families')
        check(face['fontSize']['source']=='paragraphStyle' and b['runs'][0]['font']['fontSize']['source']=='direct','source')
        para=[x['paragraphs'][0] for x in (a,b,d)]
        for i,z in enumerate(para):
            check([z[k]['value'] for k in ('spaceBefore','spaceAfter','lineSpacing','align','indentLeft')]==([120,240,1.5,'justify',240] if i<2 else [120,0,1.5,'center',0]),'paragraph')
        run=d['runs']
        check(d['text']=='甲[1]乙[1]HbA1c' and [(q['from'],q['to']) for q in run]==[(29,30),(30,33),(33,34),(34,37),(37,40),(40,42)],'ranges')
        check([q['font']['baseline']['value'] for q in run]==[None,'superscript',None,None,None,'subscript'] and run[3]['fontSizePt']==12 and run[3]['font']['bold']['value'] is False,'scripts')
        for k in ('inherit','direct','mixed'):check(unchanged_state(sample[k]),'read mutated')
        prefix='cold' if sample is c else 'run'
        expect(all((v['source'],v['unit'],v['value'],v.get('rawHundredths'),v.get('styleId'))==('paragraphStyle','char',2,200,'QBase') for v in [q['indentFirstLine'] for q in para[:2]]),prefix+' FMT-01-IND inherited source/unit')
        expect(para[2]['indentFirstLine']['unit']=='char' and para[2]['indentFirstLine']['direct']==0,prefix+' FMT-01-IND zero units')
        expect(para[2]['indentFirstLine']['value']==0 and para[2]['indentFirstLine']['source']=='direct',prefix+' FMT-01-IND zero missing')
    expect(r['readback']['x']['paragraphs'][0]['indentFirstLine']==c['direct']['x']['paragraphs'][0]['indentFirstLine'],'FMT-01-IND changed across reload')
    for k in ('already','repeat'):receipt(k,'already','ALREADY_MATCHES',0)
    receipt('preview','preview','DRY_RUN',0)
    receipt('commit','verified',None,12)
    check(r['readback']['x']['fontSizePt']==16 and r['commit']['x']['items'][0]['actual']['value']==16,'readback')
    src,out=compare('format')
    fmt(out,E.fromstring(package('format')['word/styles.xml']),True)
    check(not any(e.find('.//'+W+'ind') is not None for e in list(src.find(W+'body'))[:2]),'direct ind')
    b=out.find(W+'body')[1]
    b.find('.//'+W+'sz').set(W+'val','30')
    expect(eq(src)==eq(out),'strict single XML attribute diff')
    pr=b.find('.//'+W+'rPr')
    if pr.find(W+'szCs') is not None:
        check(v(pr,'szCs')=='32','cs')
        pr.remove(pr.find(W+'szCs'))
    b.find('.//'+W+'t').attrib.pop('{http://www.w3.org/XML/1998/namespace}space',None)
    check(eq(src)==eq(out),'outside size run')
def without_lines(tree):
    t=copy.deepcopy(tree)
    for n in t.find(W+'body')[0].iter():
        for e in list(n):
            if e.tag in (W+'tcBorders',W+'tblBorders'):n.remove(e)
    return eq(t)
def edges(k):
    a,b=compare(k)
    check(without_lines(a)==without_lines(b),k+' non-border drift')
    t=b.find(W+'body')[0]
    def line(e,side,sz):
        check((v(e,side),v(e,side,'sz'))==(('single',str(sz)) if sz else ('nil',None)),k+' '+side)
    for side in ('top','bottom','left','right','insideH','insideV'):
        line(t.find('.//'+W+'tblBorders'),side,12 if side in ('top','bottom') else None)
    for i,row in enumerate(t.findall(W+'tr')):
        for cell in row.findall(W+'tc'):
            base=cell.find('.//'+W+'tcBorders')
            for side in ('top','bottom','left','right'):
                line(base,side,12 if (i,side) in [(0,'top'),(3,'bottom')] else 6 if (i,side)==(1,'bottom') else None)
def grid(k):
    for sample,width in [(r,12),(c,6)]:
        e=sample[k+'-grid'];x=e['x'];g=x['table']
        check(unchanged_state(e) and x['text']=='' and x['runs']==[] and '指标' not in json.dumps(x,ensure_ascii=False),'cell text')
        check((g['rows'],g['cols'],g['headerRows'],len(g['cells']),g['issues'],g['missing'])==(4,5,2,17,[],[]),'grid')
        check({(v['row'],v['col'],v['masterRow'],v['masterCol']) for v in g['covered']}=={(0,2,0,1),(0,4,0,3),(1,0,0,0)},'coverage')
        cell=next(v for v in g['cells'] if (v['row'],v['col'])==(1,3))
        check(cell['borders']['bottom']['value']['szEighths']==width,'override')
    for suffix in ['bad']+(['stale'] if more else []):
        e=r[k+'-'+suffix];check(e['err']['msg']=='Error: STALE_RANGE' and unchanged_state(e),suffix)
    receipt(k+'-cross','unsupported','INVALID_GRID',0)
    receipt(k+'-preview','preview','DRY_RUN',0)
    receipt(k+'-apply','verified',None,74)
    receipt(k+'-repeat','already','ALREADY_MATCHES',0)
    edges(k)
    for j in (-1,4):
        ev=r[k+'-row'+str(j)]
        check(unchanged_state(ev) and ev['x']['ok'] is False and ev['x']['error'],'invalid row')
    if more:
        for op in ('undo','redo'):check(r[k+'-'+op]['x']=={'ok':True,'equal':True} and r[k+'-'+op]['changed'],op)
    for n in '013':
        for op in ('row','remove'):
            ev=r[k+'-'+op+n];check(ev['x']['ok'] and ev['changed'] and ev['undo'][1]==ev['undo'][0]+1,op)
        a,b=compare(k,'row'+n)
        src,ins=a.find(W+'body')[0],b.find(W+'body')[0]
        rows=ins.findall(W+'tr')
        check(len(rows)==5 and not txt(rows[int(n)+1]) and txt(src)==txt(ins),'insert')
        flags=[e.find('.//'+W+'tblHeader') is not None for e in rows]
        expect(flags==sorted(flags,reverse=True) and sum(flags)>=2,k+' row'+n+' discontinuous headers')
        expect(eq(src.find(W+'tblGrid'))==eq(ins.find(W+'tblGrid')),k+' row'+n+' widths')
        b.find(W+'body')[0]=src
        check(eq(a)==eq(b),'neighbor')
        check(eq(a)==eq(compare(k,'undo'+n)[1]),'compensating delete')
def special():
    check(r['para-only']['x']['text']=='方法 Method 24' and unchanged_state(r['para-only']),'paragraph text')
    x=r['combo-apply']['x']
    check(x['status']=='partial' and x['stop'] and not x['saved'] and r['combo-apply']['changed'],'partial')
    check([(v['field'],v['status'],v['changed'],v['reason']) for v in x['items']]==[('fontSize','verified',12,None),('bold','already',0,'ALREADY_MATCHES'),('color','unverified',0,'UNVERIFIED')],'item states')
    a,b=compare('combo')
    for doc,sz in [(a,'30'),(b,'32')]:
        pr=doc.find(W+'body')[1].find('.//'+W+'rPr')
        check(v(pr,'sz')==sz and pr.find(W+'b') is not None and pr.find(W+'color') is None,'combo xml')
    check(txt(a)==txt(b) and r['combo-after']['x']['fontSizePt']==16,'combo text')
    g=r['vertical-grid']['x']['table']
    check(not g['missing'] and not g['issues'] and len([e for e in g['covered'] if e['row']==1 and e['masterRow']==0])==5,'entire row')
    receipt('vertical-apply','verified',None,66)
    edges('vertical')
    check(r['missing-grid']['x']['table']['missing']==[{'row':1,'col':4}],'missing position')
    receipt('missing-apply','unsupported','INVALID_GRID',0)
    a,b=compare('missing')
    expect(eq(a)==eq(b),'FMT-03-MISSING explicit save changed XML after no-op')
    g=r['inherited-grid']['x']['table']
    for cell in g['cells']:
        row=cell['row'];end=row+cell['rowspan']
        for side,d in cell['borders'].items():
            width=12 if (side=='top' and row==0 or side=='bottom' and end==4) else 6 if side=='bottom' and end==2 else None
            check((d['value']['style'],d['value'].get('szEighths'))==(('single',width) if width else ('nil',None)),'preexisting line')
    q=r['inherited-apply']
    check(q['x']['items'][0]['before']['differentEdges']==0,'same lines')
    expect(unchanged_state(q) and q['x']['status']=='already' and not q['x']['dirty'] and q['x']['items'][0]['changed']==0,'FMT-03-EQ same borders write')
    a,b=compare('inherited')
    expect(eq(a)==eq(b),'FMT-03-EQ XML changed')
    for key in ('inherited','missing'):
        expect((p/(key+'.docx')).read_bytes()==(p/(key+'-out.docx')).read_bytes(),key+' byte drift')
font()
for k in ['adjacent','gap']:grid(k)
if more:special()
print(json.dumps(dict(bundle=manifest['sha'],run=len(r),cold=len(c),violations=issues),ensure_ascii=False,indent=2))
sys.exit(int(bool(issues)))
