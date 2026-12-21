"""Checks physical artifacts, UI events, ownership, calls, receipts and cold bytes. No driver."""
import pathlib,sys
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from fontsize import *
from datetime import datetime
from contextlib import redirect_stdout
from io import StringIO
from statistics import median
def logs(d,n):return [json.loads(r)for r in (d/(n+'.jsonl')).read_bytes().splitlines()]
def only(rows):
 x,=rows;return x
def environment(p):
 b=tmp/'dw001-mx-3a85edbe/PAIR7b'
 assert sha(b/'bundle.json')=='467986774ed90983bcd0e9c78ad57ff28bf25c29e3db81f27d36e533d0a640c8'
 h=get(b/'bundle.json');assert len(h)==73
 actual=get(p/'loaded.json')
 for k,v in h.items():
  f=p/'build'/k
  assert sha(f)==actual[k.replace('/',chr(92))].lower()
  if k not in ['main/index.js','main/agent-host.js']:assert sha(f)==v
  elif k=='main/index.js':
   text=(b/'bundle'/k).read_bytes().decode()
   for edit in get(p/'edits.json'):
    assert text.count(edit['from'])==edit['count']
    text=text.replace(edit['from'],edit['to'])
   assert text.encode()==f.read_bytes()
  else:assert f.read_bytes()==b"import '../guard.cjs';\r\n"+(b/'bundle'/k).read_bytes()
 n=(p/'native.log').read_text()
 assert 'visible=0 foreground=0 tcp=0 udp=0 exit=0' in n and 'remainingBeforeJobClose=0' in n and 'desktopClosed=True' in n
 assert get(p/'checked.json')['exitCode']==0
 m=logs(p,'main');ag=logs(p,'agent')
 assert all(only(e for e in z if e['event']=='guard')['isolated']for z in [m,ag])
 assert all(e['event']not in ['blocked','fsDenied','fail'] for e in m)
 for e in ag:
  if e['event']=='blocked':assert e['program']=='git' and e['what']=='child.execFile'
  if e['event']=='fsDenied':assert not e['write'] and e['op']in ['lstatSync','existsSync']
  assert e['event']!='fail'
 v=only(e for e in m if e['event']=='loaded')
 assert v['offscreen'] and not any(v[k]for k in ['focus','visible','focusable']) and v['api']
 assert not list((p/'workspace').glob('.dw-*.tmp'))
 return m
def glyph(row,after):
 txt=''.join(x[0]for x in row['glyphs'])
 assert txt==word(R)[0]==row['text']
 for i,((_,sz,wt,style,color),(_,_,_,b,italic,clr)) in enumerate(zip([(c,*item[1:])for item in row['glyphs']for c in item[0]],model(src/'size.docx'),strict=True)):
  assert round(float(sz[:-2])*0.75)==(16 if after and 18<=i<30 else 14)
  assert (int(wt)>=600)==bool(b) and (style=='italic')==bool(italic) and color==('rgb(204, 0, 34)' if clr else 'rgb(0, 0, 0)')
def validate(p,cold):
 m=environment(p);coldlog=environment(cold)
 ev=logs(p,'events');u=logs(p,'states');hits=logs(p,'hits')
 assert ev[-1]['kind']=='closed' and ev[-2]['reason']=='sequence-ended'
 a=[v for v in ev if v['kind']=='issued'];r=[v for v in ev if v['kind']=='receipt']
 z=[v for v in m if v['event']=='mcp'];o=[v for v in m if v['event']=='mcp-result']
 auth=[v for v in m if v.get('channel')=='docs:writing:approve-tool' and v['event']=='ipc']
 ui=[v for v in hits if v['sel'].endswith('.ai-ask-confirm')]
 frames=[v for v in u if v['k']=='nextFrame']
 assert all(len(l)==4 for l in (a,r,z,o,auth,ui,frames))
 assert len({i['runId']for i in z})==1 and len({i['toolCallId']for i in a})==4
 s={v['k']:v for v in u}
 assert s['selected']['dom']=='反应时间为 24 ms。'
 first=only(e for e in m if e['event']=='sent');assert first['argc']==7 and first['anchor']==[19,31]
 assert len({v['transport']for v in z})==4
 out=[]
 for i,(ask,answer,req,res,allow,button,frame) in enumerate(zip(a,r,z,o,auth,ui,frames),1):
  assert ask['name']=='docx_'+req['command'] and req['transport']==res['transport']!=ask['toolCallId']
  assert req['toolCallId']==ask['toolCallId']==answer['toolCallId']==allow['requestId']
  assert first['sid']==req['sessionId']==s['selected']['session']
  assert allow['runId']==req['runId'] and allow['ok'] and allow['main'] and res['ok']
  dialog=s['confirm'+str(i)]['dialog']
  assert button['hit'] and all(v in dialog for v in [first['sid'],ask['name'],req['runId'],ask['toolCallId'],'[19, 31)'])
  assert s['confirm'+str(i)]['pm']==[19,31] and (p/f'confirm{i}.png').stat().st_size>10000
  params=dict(filePath=str(p/'workspace/size.docx'))
  if i in [1,4]:
   params.update(startBlockIndex=0,endBlockIndex=0,includeFormatting=True)
   q=json.loads(res['output']);v=14 if i==1 else 16
   assert q['text']=='反应时间为 24 ms。' and q['fontSizeStatus']==answer['status']=='uniform' and q['fontSizePt']==answer['pt']==v
   assert [(e['blockIndex'],e['from'],e['to'],e['source'],e['fontSizePt']) for e in q['runs']]==[(0,l,h,'direct',v)for l,h in [(19,24),(24,28),(28,31)]]
  else:
   params.update(ops=[dict(op='setFont',target={'scope':'selection'},fontSize=16)])
   if i==2:params['dryRun']=True
   assert res['output']==answer['status']==('planned' if i==2 else 'applied')
  assert ask['args']==params and res['mutated']==(i==3)
  assert frame['dirty']==frame['undo']==(i>=3)
  glyph(frame,i>=3)
  out.append(dict(tool=ask['name'],step=i,run=req['runId'],call=req['toolCallId'],transport=req['transport'],output=res['output'],wallReceiptMs=answer['elapsedMs'],clickToObservedFrameMs=round(frame['ms']-button['ms'],3)))
 original=sha(src/'size.docx')
 f=p/'workspace/size.docx'
 assert all(v['hash']==original for v in u[:-1]) and s['S']['hash']==sha(f)!=original
 for key in ['selected','after1','after2','after3','after4','Z','Y','S']:
  st=s[key];glyph(st,key in ['after3','after4','Y','S'])
  assert st['dirty']==(key in ['after3','after4','Y']) and st['redo']==(key=='Z') and st['undo']==(key in ['after3','after4','Y','S'])
 audit=[e for e in m if e['event']=='writeAudit']
 assert [e['op'] for e in audit]==['create','writeFile','sync','tx-prepare','tx-commit','tx-close']
 assert audit[3]['old']==original and audit[1]['sha']==audit[3]['sha']==sha(f) and audit[-1]['code']==0
 assert m.index(audit[0])>m.index(o[-1])
 assert only(e for e in m if e['event']=='ipc' and e['channel']=='docs:writing:save')['ok']
 with redirect_stdout(StringIO()):verify(f)
 q=get(cold/'pass.json');st=q['cold'];glyph(st,True)
 assert not any(e.get('channel')=='docs:writing:save' for e in coldlog)
 assert st['editable'] and not(st['dirty'] or st['undo'] or st['redo'])
 assert st['hash']==sha(f)==sha(cold/'workspace/size.docx')
 return dict(steps=out,sha=sha(f),saveMs=round(s['S']['ms']-s['beforeS']['ms'],3),reopenMs=round(q['upperMs'],3))
def negative(n,code):
 p=tmp/('dw001-qa-p7b-'+n);m=environment(p)
 r=only(i for i in logs(p,'events')if i['kind']=='receipt')
 assert only(i for i in m if i['event']=='mcp-result')['error']==code==r['status']
 assert r['toolCallId']==only(i for i in m if i['event']=='mcp')['toolCallId']
 st=logs(p,'states');assert len(st)>=4 and st[-1]['k']=='end'
 assert all(not(v['undo']or v['redo']or v['dirty'])and v['hash']==sha(src/'size.docx') and v['text']==word(R)[0]for v in st)
 if code=='GRANT_DENIED':assert only(i for i in logs(p,'hits')if i['sel'].endswith('ai-ask-cancel'))['hit']
 assert not any(i.get('channel')=='docs:writing:save' or (i['event']=='fs-write' and i['file'].startswith('workspace')) for i in m)
 return r
if __name__=='__main__':
 d=validate(tmp/'dw001-qa-p7b-wuhaL2',tmp/'dw001-qa-p7bcold-47373ca5e7')
 d.update(cancel=negative('00WN2p','GRANT_DENIED'),wrong=negative('hM9Odv','STALE_RANGE'))
 print(json.dumps(d,ensure_ascii=False,indent=2))
