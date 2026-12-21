"""Run offline against archived failures and independent, memory-only assertions. No candidate claims."""
import sys,copy,os
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
from gates import *
from matrix import save
Q=tmp/'dw001-qa-49acc516b'
def run(out=None):
    items=[]
    def trial(id,label,fn,expected=None):
        try:fn()
        except AssertionError as exc:
            if not expected or str(exc)!=expected:raise
        else:check(not expected,label+' false pass')
        items.append(dict(id=id,source=label,assertion=expected or 'positive control'))
        print(id,label,expected or 'OK')
    check(sha(G)=='41476a1725d8da8e4627b167b05f1d922d929a11759fff549e2c3f2811535e28','G')
    check(sha(C)=='b12e566f41f45345cdb2627b652408d492218f86c7290b4b1b3b4b08f5cef5eb','C')
    check(sha(D)=='759ae2d97c016687a6fc4ff11a9d0203de8f0adeef7fb621ba3ca6b593136e96','D')
    check(sha(A)=='e2d96768377746dc48f1da51f4c47f5258e895d70e3ba7c35c79165c02556e11' and sha(B)=='b53c90a595bb2974caa092536ced6466c01c58d83329154f4c1fb175abb07290','AB')
    if out:
        # Only exercise the external-writer setup on a new disposable copy.
        case=out/'replace-only.docx'
        with case.open('xb') as f:f.write(raw(A))
        ns=1735689600000000000
        os.utime(case,ns=(ns,ns));a=case.stat()
        before=sha(case)
        case.write_bytes(raw(B));os.utime(case,ns=(ns,ns));b=case.stat()
        check(a.st_mtime_ns==b.st_mtime_ns==ns and a.st_size==b.st_size==3137 and before==sha(A) and sha(case)==sha(B),'mtime')
        save(out/'setup.json',dict(size=3137,mtime_ns=str(ns),before=before,after=sha(case),scope='external writer only'))
    for name in ['rbf84663','ra73ac72','rb612e3c']:
        r=get(Q/name/'pass.json')
        _,pre,ext,post=r['records']
        trial('SAVE-01',name,lambda:save01(pre,ext,post,Q/name/'result.docx',1),'B overwritten')
    trial('SAVE-01','synthetic protected state',lambda:save01(pre,ext,ext,B,0))
    trial('SAVE-01','synthetic cleared dirty',lambda:save01(pre,ext,{**ext,'dirty':False},B,0),'local state')
    for token in ['5235f51a8d','4e3e0169c8']:
        file,=(tmp/('dw001-qa-b4-'+token)).glob('r*/result.json')
        r=get(file)
        final=file.parent/r['work']/'repeat.docx'
        trial('SAVE-02',token,lambda:save02(r,final),'history reset')
    # Use existing pre-save Z/Y states as data only. Do not write a synthetic result file.
    m=copy.deepcopy(r)
    s=m['shots'];saved=s['saved'];saved['s']['undo']=True
    for suffix in ('Z1','Z2','Y1','Y2'):
        s['post'+suffix]={**saved,'s':copy.deepcopy(s['pre'+suffix]['s'])}
    s['postY2']['s']['dirty']=False
    s['next']=s['H']
    m['keys']=[['keydown',k,True] for k in 'zzyy']
    saved['s']['keyCount']=0;s['final']['s']['keyCount']=4
    trial('SAVE-02','synthetic four-step',lambda:save02(m,final))
    for key,value,err in [('writes',100,'implicit write'),('io',len(m['io'])+1,'implicit IPC')]:
        bad=copy.deepcopy(m);bad['shots']['postZ1'][key]=value
        bad['io'].append({'op':'save'})
        trial('SAVE-02','synthetic '+key,lambda:save02(bad,final),err)
    bad=copy.deepcopy(m);bad['shots']['postY1']['s']['dirty']=False
    trial('SAVE-02','cleared before checkpoint',lambda:save02(bad,final),'state postY1')
    bad=copy.deepcopy(m);bad['shots']['next']['s']['undo']=True
    trial('SAVE-02','history leaked',lambda:save02(bad,final),'cross-file history')
    for name in ['rf949eed','r16bc4cd']:
        trial('FID-01',name,lambda:fid01(G,Q/name/'result.docx','DW001测试 A 试验报告 Report'),'table tail')
    orig=package(G)[0]
    extra=b'<w:p><w:pPr><w:pStyle w:val="Normal"/><w:spacing w:before="120" w:after="240"/></w:pPr></w:p>'
    plus=pack({**orig,DOC:orig[DOC].replace(b'</w:tbl>',b'</w:tbl>'+extra)})
    if out:
        with (out/'rich-tail.docx').open('xb') as f:f.write(plus)
    for tag,src in [('zero',G),('attributed',plus)]:
        parts=package(src)[0]
        previous='试验报告 Report'
        for title in ['核一 Report','核二 Report']:
            parts[DOC]=parts[DOC].replace(previous.encode(),title.encode())
            trial('FID-01',tag+' '+title,lambda:fid01(src,pack(parts),title))
            previous=title
    for variant,k in [(b'','delete'),(extra.replace(b'240',b'200'),'attribute'),(extra*2,'duplicate')]:
        bad=pack({**parts,DOC:parts[DOC].replace(extra,variant)})
        trial('FID-01',k,lambda:fid01(plus,bad,title),'table tail')
    for label,f,kind,err in [('gold C2',rates/'rate-after.docx','C2',None),('lost C2',rates/'lost-neighbor.docx','C2','C2 formula/cache'),
        ('old try3',engine/'try3/chart.docx','D2','D2 formula/cache'),('old try4',engine/'try4/chart.docx','D2',None)]:
        trial('FID-02',label,lambda:fid02(kind,f),err)
    for src,kind,book in [(rates/'rate-after.docx','C2','word/embeddings/data.xlsx'),(engine/'try4/chart.docx','D2','word/embeddings/sample.xlsx')]:
        pkg=package(src)[0];wb=package(pkg[book])[0]
        cache={'C2':b'<v>5</v>','D2':b'<v>4</v>'}[kind]
        bad=pack({**pkg,book:pack({**wb,SHEET:wb[SHEET].replace(cache,b'<v>8</v>')})})
        trial('FID-02','wrong '+kind+' cache',lambda:fid02(kind,bad),kind+' formula/cache')
        bad=pack({**pkg,CHART:pkg[CHART].replace(b'>1.9<',b'>1.8<')})
        trial('FID-02','old chart '+kind,lambda:fid02(kind,bad),'B2 and cache')
        rel='xl/_rels/workbook.xml.rels'
        bad=pack({**pkg,book:pack({**wb,rel:wb[rel].replace(b'sheet1.xml',b'absent.xml')})})
        trial('FID-02','nested rel '+kind,lambda:fid02(kind,bad),'missing target')
        bad=pack({**pkg,'word/header1.xml':pkg['word/header1.xml']+b' '})
        trial('FID-02','side part '+kind,lambda:fid02(kind,bad),'unrelated part')
    print('OFFLINE',len(items),'controls, candidate runs 0')
    if out:save(out/'controls.json',dict(items=items,fixture=sha(plus),candidateRuns=0))
if __name__=='__main__':
    out=None
    if len(sys.argv)>1:
        assert re.fullmatch('dw001-qa-[a-z0-9-]+',sys.argv[1])
        out=tmp/sys.argv[1]
        assert out.resolve()==out
        out.mkdir()
    run(out)
