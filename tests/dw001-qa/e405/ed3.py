import sys,pathlib;sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from gates import *
for w,n in [(1440,'85751297c8'),(1280,'abca7c5f07')]:
 p=tmp/f'dw001-qa-r3-{n}/r{w}'
 d=get(p/'result.json')
 r,=d['runs'];assert not r['end']['errors'] and not d['errors']
 assert d['host'].startswith('34ca755c') and r['assets']['entry.js'].startswith('1d52957e') and r['preload']['bridge']
 assert (p/'checked.json').exists() and r['preload']['viewport']==[w,900 if w==1440 else 850,1]
 s={x['step']:x for x in r['steps']}
 start=word(R)[0];end=word(qa/'expected/repeat-after.docx')[0]
 target,=p.glob('cases-*/repeat.docx')
 assert word(target)==(end,['耗时']) and sha(target)==s['saved']['hash']
 assert [x['op'] for x in d['writes']]==['create','writeFile','sync','tx-prepare','tx-commit','tx-close']*3
 assert all(x['code']==0 for x in d['writes'] if x['op']=='tx-close')
 for name,t,b,dirty in [('saved',end,1,0),('postZ1',end,0,1),('postZ2',start,0,1),('postY1',end,0,1),('postY2',end,1,0),('final',end,1,0)]:
  a=s[name];assert (a['first'],a['bold'],a['dirty'],a['audit'],a['writes'])==(t,['耗时']*b,dirty,6,1)
  assert all(a[k]==s['saved'][k] for k in ('hash','mtime','io'))
 assert s['H']['blocks']==192 and s['settled']['blocks']==193
 for k,a,t in [('linesH','H',192),('lines','settled',193)]:
  assert r[k]==word(qa/f'boundary/blocks-{t}.docx')[0].split('\n\n')
  assert not s[a]['dirty'] and s[a]['editable'] and not s[a]['undo']
 x,=[v for v in r['end']['events'] if v[:3]==['keydown',True,'x']]

 assert word(p/'race.docx')[0]==word(A)[0]+'新'
 assert r['release'] and r['late']=='dirty' and r['K']==[[True,'K']] and r['validForConflict']
 assert s['reopened']['editable'] and not s['reopened']['dirty']
 for k in ['sentK','late','conflict','guardCancel','guardConflict']:
  t=s[k];assert t['editable'] and t['dirty'] and t['undo'] and t['first']==word(A)[0]+'K' and t['audit']==18
 assert r['original']==dict(hash=sha(A),size=3137,ns='1735689600000000000')
 assert r['external']==dict(r['original'],hash=sha(B))==r['finished']
 assert sha(next(p.glob('cases-*/base.docx')))==sha(B)
 assert not r['leaveConflict'] and r['cleanups']==1 and [v['res'] for v in r['guard']]==[False,False,True]
 assert len([x for x in r['io'] if x.get('action')=='release'])==1
 assert [x.get('code') for x in r['io'] if x['channel']=='docs:writing:save']==[None]*3+['EXTERNAL_MODIFIED']*2
 assert s['forgotten']['menu']=={'onDisk':False,'readOnly':True} and not s['forgotten']['editable']
 assert r['guard'][-1]['from']==r['afterGuard']
 print(w,n,'R3 SAVE-01 conflict, SAVE-02, late, release, discard verified')
