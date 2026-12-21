"""Gate CMD-371 rendering and FMT-03-REDO independently. No application calls."""
import sys,pathlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from verify import *
tmp=ROOT.parents[3]/'.tmp'
def load(path):return [json.loads(s) for s in path.read_bytes().splitlines()]
failures=[]
def gate(ok,label):
    if not ok:failures.append(label)
def repeats(x):
    rows=x['rows']
    gaps=[i for i,r in enumerate(rows) if 'page-gap' in r['cls'].split()]
    check(len(gaps)==2,'expected three pages')
    check([r['cells'][0][0] for r in rows if r['content'].startswith('ROW')]==['ROW%03d'%i for i in range(1,76)],'body rows')
    expected=[[[v for v in cell[:3]] for cell in r['cells']] for r in rows[:2]]
    check(expected[0]==[['指标A',1,2],['组甲',2,1],['组乙',2,1]] and len(expected[1])==4,'source spans')
    for i in gaps:
        for ix in range(2):
            row=rows[i+1+ix]
            if 'page-repeat-header' not in row['cls'] or row['editable']:return False
            if [cell[:3] for cell in row['cells']]!=expected[ix]:return False
            if row['box'][1]+row['box'][3]>rows[i+2+ix]['box'][1]+0.1:return False
    return True
def header(w,token,cold):
    p=tmp/('dw001-qa-header7-'+token)/('r'+str(w))
    j=json.loads((p/'result.json').read_bytes());r=j['runs'][0]
    log=(p/'native.log').read_text()
    check('visible=0 foreground=0 tcp=0 udp=0 exit=0' in log and 'remainingBeforeJobClose=0' in log,'isolation')
    check(not j['errors'] and not r['end']['errors'] and r['cold']==cold and r['open']=='ready','guard')
    check(json.loads((p/'checked.json').read_bytes())['exitCode']==0 and r['assets']['entry.js'].startswith('d34c0e15a13a'),'loaded')
    check(sum(v['op']=='tx-commit' for v in j['writes'])==int(not cold),'commits')
    s={e['label']:e for e in r['steps']}
    check(not s['start']['dirty'] and not s['start']['undo'],'opened')
    if cold:
        check(not j['writes'] and repeats(s['start']),'cold')
    else:
        check(not repeats(s['start']),'negative baseline')
        for k,dis in [('disabled',True),('header',False)]:
            check(next(t[1] for t in s[k]['tools'] if t[0]=='重复标题行')==dis,'disabled')
        check(any(e[:2]==['click',True] and 'table-command-row' in (e[2] or '') for e in r['end']['events']),'gesture')
        for key,changed in [('on',True),('undo',False),('redo',True)]:
            check(s[key]['flags']==[changed]*2+[False]*75 and s[key]['dirty']==changed,'flags '+key)
        check(not repeats(s['undo']),'undo')
        for key in ['settled','beforeSavePage2','redoSettled']:
            if key in s:gate(repeats(s[key]),token+' repeat missing '+key)
        check(repeats(s['saved']) and not s['saved']['dirty'],'after save')
    check(repeats(s['page2']) and 120<s['page2']['rows'][30]['box'][1]<750,'visible')
    check(sha((p/(str(w)+'-page2.png')).read_bytes())==r['images']['page2']['hash'],'image')
    raw=(p/f'cases-{w}/wrap.docx').read_bytes()
    check(sha(raw)==s['page2']['hash'],'hash')
    return raw
def verify_pair(w,tok,cold):
    b=header(w,tok,False)
    check(b==header(w,cold,True),'pair')
    z=unpack((ROOT.parent/'long.docx').read_bytes());out=unpack(b);unchanged(z,out)
    a,b=[E.fromstring(x[D]).find(W+'body') for x in (z,out)]
    check([eq(n) for n in a[1:]]==[eq(n) for n in b[1:]],'control table')
    check([r.find('.//'+W+'tblHeader') is not None for r in b[0].findall(W+'tr')]==[True,True]+[False]*75,'flags XML')
    for doc in (a,b):
        check([(i,j,m.get(W+'val','continue')) for i,row in enumerate(doc[0].findall(W+'tr')) for j,cell in enumerate(row.findall(W+'tc')) for m in cell.iter(W+'vMerge')]==[(0,0,'restart'),(1,0,'continue')],'merge')
    for doc in (a,b):
        check([(i,j,x.get(W+'val'),x.get(W+'sz'),x.get(W+'space','0'),x.get(W+'color')) for i,row in enumerate(doc[0].findall(W+'tr')) for j,cell in enumerate(row.findall(W+'tc')) for x in cell.findall('.//'+W+'tcBorders/'+W+'bottom')]==[(1,3,'single','12','0','000000')],'cell override')
    for tag in ['tblGrid','tblBorders','tcW','gridSpan']:
        check([eq(n) for n in a[0].iter(W+tag)]==[eq(n) for n in b[0].iter(W+tag)],tag)
    check([txt(n) for n in a[0].iter(W+'tc')]==[txt(n) for n in b[0].iter(W+'tc')],'text')
    for n in b[0].iter(W+'trPr'):
        for h in n.findall(W+'tblHeader'):n.remove(h)
    gate(eq(a)==eq(b),tok+' strict XML beyond tblHeader')
    print(w,tok,cold,'pStyle',len(list(a[0].iter(W+'pStyle'))),len(list(b[0].iter(W+'pStyle'))))
def app():
    for n in ['60IB48','1QX9ss','KEWkAX','tiJkLu','uXjMYv','Imb0eF']:
        p=tmp/('dw001-qa-p11-'+n)
        main=load(p/'main.jsonl')
        q=[json.loads(e['output']) for e in main if isinstance(e.get('output'),str) and '"objectId"' in e['output']]
        s={e['k']:e for e in load(p/'states.jsonl')}
        if n=='60IB48':
            check(q[0]['fontSizePt']==16 and q[1]['status']=='already' and not q[1]['mutated'],'already')
            check(q[0]['paragraphs'][0]['indentFirstLine']['styleId']=='QBase','style')
        elif n=='1QX9ss':
            check((q[0]['fontSizePt'],q[1]['status'],q[2]['status'],q[3]['fontSizePt'])==(15,'preview','verified',16),'title')
            check(s['Y']['dirty'],'text control')
        elif n=='KEWkAX':
            check([a['font']['baseline']['value'] for a in q[0]['runs']]==[None,'superscript',None,None,None,'subscript'],'mixed')
        else:
            check(len(q)==4 and q[0]['text']==q[3]['text']=='' and q[0]['table']['headerRows']==2,'table')
            check(q[0]['table']['blockIndex']==(2 if n=='uXjMYv' else 0) and len(q[0]['table']['covered'])==3,'range')
            check(q[1]['status']=='preview' and not q[1]['mutated'] and q[2]['items'][0]['changed']==74,'write')
            check(q[3]['table']['cells'][0]['borders']['bottom']['value']['szEighths']==6,'border')
            check(s['selected']['doc']==s['Z']['doc']!=s['end']['doc']==s['Y']['doc']==s['beforeS']['doc'],'undo redo')
            check(s['end']['dirty'] and not s['Z']['dirty'] and s['selected']['hash']==s['beforeS']['hash'],'checkpoint')
            gate(s['Y']['dirty'] and s['beforeS']['dirty'],n+' redo clean')
            if n=='Imb0eF':
                check(not any(e['event']=='writeAudit' for e in main) and s['selected']['hash']==s['reopened']['hash'],'disk')
                gate(s['reopened']['doc']==s['Y']['doc'] or s['reopened']['undo'],'Imb0eF changes lost')
        print(n,len(q),'responses')
if __name__=='__main__':
    verify_pair(1440,'9a77e6ec8c','85a4c588d2')
    verify_pair(1280,'55a9282e03','0431ff4c8e')
    header(1440,'8aa90f5281',False)
    app()
    print('Violations',failures)
    sys.exit(int(bool(failures)))
