"""Independent CRC, content, savepoint and cold-open checks. Read-only."""
import sys,pathlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from gates import *
def validate(n,w,run,cold):
 p=tmp/f'dw001-qa-r{n}-{run}/r{w}'
 cp=tmp/f'dw001-qa-cold{n}-{cold}/r{w}'
 d=get(p/'result.json');v=d['runs'][0];b=get(cp/'result.json')
 assert not d['errors'] and not b['errors']
 t=v['story'][0]['n'];count={'multi':15,'story':2}[t]
 assert t==('multi' if w==1440 else 'story')
 m=get(p/'build/build.json')
 for path,report in [(p,d),(cp,b)]:
  assert report['host']==m['files']['storage.cjs']==sha(path/'build/storage.cjs')
  assert report['runs'][0]['assets']['entry.js']==m['files']['ui/entry.js']==sha(path/'build/ui/entry.js')
  assert sha(path/'build/probe.cjs')==m['files']['probe.cjs']
  if path!=p or run!='38782869aa':
   assert get(path/'checked.json')['exitCode']==0
   log=(path/'native.log').read_text()
   assert 'visible=0 foreground=0 tcp=0 udp=0 exit=0' in log and 'remainingBeforeJobClose=0' in log
 q=p/f'cases-{w}';f=q/(t+'.docx');saved=q/'repeat.docx'
 a,x,g=package(f);base,orig,_=package(p/'build'/f.name)
 def rev(x):return [e for v in x.values() for e in v.iter() if e.tag in (W+'ins',W+'del',W+'rPrChange',W+'pPrChange')]
 assert len(rev(orig))==count and not rev(x)
 expected={DOC:'正文插入','word/header1.xml':'页眉插入'}
 if count==15:expected.update({DOC:'正文插入leadtextbox','word/header1.xml':'页眉插入stay','word/footer1.xml':'pagefooter','word/footnotes.xml':'beforefootnoteendneighbour','word/endnotes.xml':'beforeendnoteendneighbour'})
 exact(base,a,set(expected))
 for k,s in expected.items():assert ''.join(z.text or '' for z in x[k].iter(W+'t'))==s,k
 assert [(z['count'],z['dirty']) for z in v['story'][1:]]==[(count,False),(0,True),(count,False),(0,True),(0,False),(0,False)]
 orig=word(R)[0];changed='甲组：反应时间为 24 ms。乙组：耗时 24 ms。（复测）'
 assert word(saved)==(changed,['耗时'])
 s={i['step']:i for i in v['steps']}
 for k in ['pre','post']:
  for j,text,bold,dirty in [('Z1',changed,[],True),('Z2',orig,[],k=='post'),('Y1',changed,[],True),('Y2',changed,['耗时'],k=='pre')]:
   i=s[k+j]
   assert (i['first'],i['bold'],i['dirty'])==(text,bold,dirty)
   assert (i['writes'],i['audit'],i['hash'])==((0,0,sha(R)) if k=='pre' else (1,6,sha(saved)))
 assert not s['saved']['dirty'] and s['saved']['undo'] and s['saved']['hash']==sha(saved)
 assert all(not s[k]['first'] and not s[k]['undo'] and not s[k]['redo'] for k in ['released','badOpen','forgotten'])
 assert v['original']['ns']==v['external']['ns'] and v['original']['size']==v['external']['size']==3137
 assert v['original']['hash']==sha(A) and v['K']==[[True,'K']] and v['validForConflict']
 assert v['external']['hash']==sha(q/'base.docx')==sha(B)==v['afterConflict']
 assert sum(op.get('code')=='EXTERNAL_MODIFIED' for op in v['io'])==2
 assert all(s[k]['first']==word(A)[0]+'K' and s[k]['dirty'] and s[k]['undo'] and s[k]['audit']==24 for k in ['sentK','late','conflict','guardCancel','guardConflict'])
 assert v['cleanups']==1
 u={i['step']:i for i in v['pw']}
 assert u['wrong']['dialog'] and not u['cancel']['dialog'] and u['cancel']['file']==t+'.docx' and u['correct']['file']=='locked.docx'
 if n==5:
  y={i['name']:i for i in v['native']}
  assert y['stale']['file']=='rich.docx' and y['stale']['rel']==0
  assert y['dirty-close']['dialog'] and not y['cancel']['dialog'] and y['cancel']['dirty'] and y['cancel']['first']==changed+'D' and y['cancel']['rel']==0
  assert y['closed']['rel']==y['reopened']['rel']==1 and y['reopened']['first']==changed and y['reopened']['editable']
  assert y['closed']['layout']['tabs']==[t for t in y['owner']['layout']['tabs'] if t[0]!=y['owner']['layout']['owner']]
  assert u['pick-wrong']['dialog'] and u['pick-wrong']['file']=='repeat.docx' and not u['pick-correct']['dialog'] and u['pick-correct']['file']=='locked.docx'
 steps=b['runs'][0]['steps']
 assert [l['sha']for l in steps]==[sha(f),sha(saved)]
 assert all(not l['dirty'] and not l['undo'] and not l['redo'] and l['editable'] and not l['inventory']['count'] for l in steps)
 print(n,w,run,cold,sha(f),sha(saved),'terminal dirty',s['forgotten']['dirty'],'guard partial' if run=='38782869aa' else 'guard recorded')
if __name__=='__main__':
 for row in [(5,1440,'934ac623ea','056a30273a'),(5,1280,'3f93536424','5ea8b41323'),(4,1440,'797769bd13','949e41c351'),(4,1280,'38782869aa','db0a13059b')]:validate(*row)
