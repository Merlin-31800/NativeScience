"""Read-only B4 audit. 1 = evidence inconsistency, 8 = observed gate failure."""
import hashlib,json,sys,struct,re
from pathlib import Path
from zipfile import ZipFile
from xml.etree import ElementTree as ET
assert __debug__
qa=Path(__file__).resolve().parents[1]
tmp=qa.parents[1]/'.tmp'
p=tmp/'dw001-ui-d83b6d29-bd0f6211/B4'
def sha(f):return hashlib.sha256(f.read_bytes()).hexdigest()
def get(f):return json.loads(f.read_bytes())
def verify(f,h):
    assert f.resolve()==f and sha(f)==h.lower(),f
verify(p/'landed.json','68838092626b84c43dd5da02fa3ea2a2650ef31c30c82611cd5f194544c6f474')
verify(p/'build.json','ed8b7b715fb9eeaea24b7501853287bf1a521856745a9de86383a5a40c8e466d')
verify(p/'sources.json','254702294b690758233e06e25641c3930afb2819ab67c88a38369c60fa3c652b')
m=get(p/'build.json')
d=get(p/'landed.json')
assert len(d)==25 and len(m['inputs'])==394
for n,v in d.items():verify(p/'working'/n,v['after'])
for n,h in {**get(p/'sources.json')['inputs'],**m['inputs'],**m['files']}.items():verify(p/n,h)
assert m['inputs']['working/src/renderer/src/components/word/file-actions.ts']=='dd88fdbd518ee266257be12c4083f7ec79b47223cef4186d19c18f7d543d81d9'
print('B4 verified',len(d),len(m['inputs']),m['files']['ui/entry.js'])
W='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
def doc(f,base=None):
    with ZipFile(f) as z:
        assert not z.testzip()
        names=[i.filename for i in z.infolist() if not i.is_dir()]
        assert len(set(names))==len(names)
        for n in names:
            if n.endswith(('.xml','.rels')):ET.fromstring(z.read(n))
        if base:
            with ZipFile(qa/'shared'/base) as src:
                assert set(names)=={i.filename for i in src.infolist() if not i.is_dir()}
                assert all(z.read(n)==src.read(n) for n in names if n!='word/document.xml')
        body=ET.fromstring(z.read('word/document.xml')).find(W+'body')
        text=lambda el:''.join(t.text or '' for t in el.iter(W+'t'))
        bold=[]
        for r in body.iter(W+'r'):
            b=r.find(W+'rPr/'+W+'b')
            if b is not None and b.get(W+'val') not in ('0','false','off'):bold.append(text(r))
        return '\n\n'.join(text(para) for para in body.findall(W+'p')),bold
plain=doc(qa/'shared/repeat.docx')[0]
changed=doc(qa/'expected/repeat-after.docx')[0]
source=sha(qa/'shared/repeat.docx')
assert plain[:18]+'耗时 24 ms。'+plain[30:]==changed
H,J=(doc(qa/'boundary'/('blocks-'+str(n)+'.docx'))[0] for n in (192,193))
issues=[]
def audit(token):
    assert re.fullmatch('[a-f0-9]{10}',token)
    f,=list((tmp/('dw001-qa-b4-'+token)).glob('r*/result.json'))
    root=f.parent
    r=get(f)
    w,mode=r['width'],r['mode']
    native=(root/'native.log').read_text()
    assert 'visible=0 foreground=0 tcp=0 udp=0 exit=0' in native and 'remainingBeforeJobClose=0' in native and 'desktopClosed=True' in native
    assert get(root/'checked.json')['exitCode']==0 and not r['errors'] and not r['fixture']['errors']
    for n,o in get(root/'inputs.json').items():verify(root/n,o['sha'])
    assert all(sha(root/'build'/n)==key for n,key,loaded in r['loaded'])
    assert all(loaded for n,key,loaded in r['loaded'] if n!='probe.cjs')
    for n,key in r['assets'].items():verify(root/'build/ui'/n,key)
    for n in ['entry.css','entry.js','index.html']:
        if mode=='reject' and n=='entry.js':
            original=(root/'build/entry.pristine').read_bytes()
            assert original==(p/'ui/entry.js').read_bytes()
            expected=original.replace(b'await decideSuggestion(e2, event, proposalId, "accept")',b'await decideSuggestion(e2, event, proposalId, "reject")').replace(br'"\u91C7\u7EB3\u5408\u6210\u5019\u9009"',b'"QA Reject"')
            assert expected==(root/'build/ui/entry.js').read_bytes()
        else:assert r['assets'][n]==m['files']['ui/'+n]
    work=root/r['work']
    assert not list(work.glob('.dw-*'))
    for case in work.glob('*.docx'):
        if (mode,case.name) in [('save','repeat.docx'),('race','base.docx')]:continue
        verify(case,sha(qa/('boundary' if case.name.startswith('blocks') else 'shared')/case.name))
    rec=r['shots'];s={k:v['s'] for k,v in rec.items()}
    for n,x in rec.items():
        assert x['s']['view']==[w,r['height'],1,'zh-CN',False]
        if x.get('png'):
            png=root/(n+'.png')
            verify(png,x['png'])
            assert struct.unpack('>II',png.read_bytes()[16:24])==(w,r['height'])
    writes=r['writes']
    ops=[x['op'] for x in writes]
    ok=['create','writeFile','sync','tx-prepare','tx-commit','tx-close']
    io=lambda op:[x for x in r['io'] if x['op']==op]
    keys=[x for x in r['keys'] if x[0]=='keydown' and x[2]]
    assert all(x[2] for x in r['keys'] if x[0]=='click')
    def same(n,t,b,dirty):
        assert (s[n]['text'],s[n]['bold'],s[n]['dirty'])==(t,b,dirty),n
    def unchanged(names):
        assert len({(rec[n]['hash'],rec[n]['mtime_ns'],rec[n]['writes']) for n in names})==1,names
    same('initial',plain,[],False)
    assert rec['initial']['hash']==source
    print(token,w,mode,sha(f),'frames',sum('png' in x for x in rec.values()),'temp',ops.count('writeFile'),'commits',len(io('commit')))
    if mode in ('ai','reject'):
        assert not ops and not io('save') and not io('commit')
        unchanged(rec)
        same('proposed',plain,[],False)
        assert r['suggest']['status']=='proposed' and not r['suggest']['changed']
        if mode=='reject':
            same('rejected',plain,[],False)
            assert r['reject']['status']=='rejected' and r['reject']['trusted'] and not r['reject']['changed']
            return
        for name,pm in [('forward',[19,31]),('reverse',[31,19])]:
            for n in [name,name+'Ribbon']:
                assert s[n]['pm']==s[n]['domPos']==pm and s[n]['dom']==plain[18:30]
            a=s[name+'Ribbon']['anchor']
            assert [a['from'],a['to'],a['direction'],a['generation'],a['revision'],a['sideRevision']]==[19,31,'forward' if pm[0]==19 else 'backward',1,0,0]
            assert a['text']==a['quote']==plain[18:30] and a['hash']==source and a['sliceHash']=='fb67bd3ab9ac94e2f6b29b1f51f6959322c03594969fdc4c5e8e991862f863fa'
        assert r['missing'] and r['cancel']['code']=='GRANT_DENIED' and not r['cancel']['changed']
        assert r['plan']['trusted'] and r['plan']['status']=='planned' and not r['plan']['changed']
        for n in ('cancel','plan','proposed'):same(n,plain,[],False)
        assert r['accepted']['trusted'] and r['accepted']['status']=='applied'
        same('accepted',changed,[],True)
        assert s['undo']['text']==plain and s['undo']['redo'] and r['undone']['revision']==2
        assert r['stale']['code']=='STALE_REVISION' and r['stale']['retained'] and not r['stale']['changed']
        assert s['stale']['text']==plain[:18]+'独立输入'+plain[30:]
        print('  plan DOM/PM',s['plan']['domPos'],s['plan']['pm'],'after undo dirty',s['undo']['dirty'])
    elif mode=='save':
        assert ops==ok and writes[-1]['code']==0 and len(io('save'))==len(io('commit'))==1
        assert sha(work/'repeat.docx')==io('commit')[0]['sha']==writes[1]['sha']==rec['saved']['hash']
        assert doc(work/'repeat.docx','repeat.docx')==(changed,['耗时'])
        for n in ('edit','beforeSave'):
            same(n,changed,[[19,'耗时']],True)
            assert s[n]['undo'] and rec[n]['writes']==0
        assert s['preZ2']['text']==plain and not s['preZ2']['bold']
        same('saved',changed,[[19,'耗时']],False)
        post=[x[1] for x in r['keys'][s['saved']['keyCount']:s['final']['keyCount']] if x[0]=='keydown' and x[2]]
        assert post and post[0]=='z' and 'y' in post
        unchanged([n for n in rec if n.startswith('post')]+['saved','final'])
        lastZ=[v for k,v in s.items() if k.startswith('postZ')][-1]
        if not (s['saved']['undo'] and s['postZ1']['dirty'] and not s['postZ1']['bold']
                and lastZ['text']==plain and not lastZ['bold'] and lastZ['dirty'] and lastZ['redo']
                and s['final']['text']==changed and s['final']['bold']==[[19,'耗时']] and not s['final']['dirty']):
            issues.append((token,'T08 undo/redo',[(n,s[n]['dirty'],s[n]['undo'],s[n]['bold']) for n in ['beforeSave','saved','postZ1','postY1']]))
        assert s['H']['text']==H and not s['H']['dirty'] and s['H']['editable']
        early=[x for x in keys if x[1]=='x']
        print('  X at',[(x[3],x[4],x[5],x[6]) for x in early])
        assert {x[3] for x in early if not x[4] and not x[5]}=={64,192}
        for n in s:
            if n.startswith('J'):assert s[n]['text']==J and s[n]['blocks']==193 and s[n]['editable'] and not s[n]['dirty']
        assert s['typedJ']['text']==J+'T' and s['typedJ']['dirty'] and s['undoJ']['text']==J
    elif mode=='race':
        assert ops==['create','writeFile','sync','inject','unlink']+ok*2
        assert [x['status'] for x in io('outcome')]==['failed','saved','saved'] and io('outcome')[0]['code']=='NO_SPACE'
        assert r['wrong']['code']=='WRONG_DOCUMENT' and not r['wrong']['changed'] and r['single']==dict(captured=True,blocks=2,authorized=False)
        assert r['jumpAt'][0] in [64,192] and r['jump']=='ready'
        base=doc(qa/'shared/base.docx')[0]
        same('jumped',base,[],False)
        assert not s['jumped']['undo'] and not s['jumped']['redo']
        same('failed',base+'A',[],True)
        assert s['failed']['undo'] and rec['changed']['hash']==rec['failed']['hash']==sha(qa/'shared/base.docx') and rec['changed']['mtime_ns']==rec['failed']['mtime_ns']
        for n in ('racing','retained','dirtyJump'):same(n,base+'AB',[],True)
        assert rec['racing']['writes']==9
        assert r['dirtyJump']==r['late']=='dirty'
        same('retry',base+'AB',[],False)
        for i,file in enumerate([root/'first-commit.docx',work/'base.docx']):
            assert doc(file,'base.docx')==(base+('A' if not i else 'AB'),[])
            assert sha(file)==io('commit')[i]['sha']
        for n in ('pending','afterLate'):same(n,doc(qa/'shared/external.docx')[0]+'K',[],True)
        unchanged(['external','pending','afterLate'])
    else:raise ValueError(mode)
for token in sys.argv[1:] or '73b68f02d6 b658f7cd42 5235f51a8d 4e3e0169c8 6076cf4f43 c965dce71d 08ec955550 98fb15d1fd'.split():audit(token)
for issue in issues:print('BLOCK',issue)
if issues:sys.exit(8)
