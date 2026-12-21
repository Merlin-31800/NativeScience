import sys,pathlib;sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from gates import *
for w,n in [(1440,'7df5418b0f'),(1280,'e2cd250a1b')]:
 p=tmp/f'dw001-qa-r2-{n}/r{w}'
 d=get(p/'result.json')
 r,=d['runs'];assert not r['end']['errors'] and not d['errors']
 assert d['host'].startswith('9122dd03') and r['assets']['entry.js'].startswith('ce817b75') and r['preload']['bridge']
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
 assert x[3] in (64,192) and not x[4]
 assert word(p/'race.docx')[0]==word(A)[0]+'新'
 assert r['switch']=='dirty' and not r['closeDirty'] and r['release']
 for a in ['race','closeRefused','resaved','reopened','sentK']:
  assert s[a]['first']==word(A)[0]+'新输入' and s[a]['dirty']==(a in ['race','closeRefused'])
 assert not s['reopened']['editable'] and not r['validForConflict']
 assert ['keydown',True,'k',1,False] in r['end']['events']
 print(w,n,'SAVE-02 / LOAD verified, X at',x[3],'close-reopen FAIL, exclude SAVE-01')
