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
 b=tmp/'dw001-ed-1470c194/R7/build-ljSa1W'
 assert sha(b/'receipt.json')=='4cec8459d694642edc178ff531ddc41671ab9e421ef36d1438b7f4c807856dc2'
 h={folder+'/'+k.replace(chr(92),'/'):v for folder,files in get(b/'receipt.json')['files'].items()for k,v in files.items()}
 assert len(h)==73
 actual=get(p/'loaded.json')
 for k,v in h.items():
  f=p/'build'/k
  assert sha(f)==actual[k.replace('/',chr(92))].lower()
  if k not in ['main/index.js','main/agent-host.js']:assert sha(f)==v
  elif k=='main/index.js':
   text=(b/k).read_bytes().decode()
   for edit in get(p/'edits.json'):
    assert text.count(edit['from'])==edit['count']
    text=text.replace(edit['from'],edit['to'])
   assert text.encode()==f.read_bytes()
  else:assert f.read_bytes()==b"import '../guard.cjs';\r\n"+(b/k).read_bytes()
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
   if i==1:obj=q['objectId']
   assert obj and obj==q['objectId'] and q['revision']==int(i==4) and q['dirty']==(i==4)
   assert not q['truncated'] and q['nextOffset'] is None and q['total']==3 and q['storyId']=='body'
   assert q['restricted']==['displayFontUnavailable'] and not q['protected'] and q['direction']=='forward'
   for j,row in enumerate(q['runs']):
    f=row['font']
    assert f['fontSize']==dict(source='direct',value=v,unit='pt',direct=v,status='uniform')
    assert (f['eastAsia']['value'],f['latin']['value'])==('宋体','Calibri') and all(f[k]['source']=='docDefaults' for k in ('eastAsia','latin'))
    assert f['bold']['value']==(True if j==1 else None) and f['italic']['value']==(True if j==0 else None)
    assert f['color']['value']==('CC0022' if j==1 else None)
   assert q['text']=='反应时间为 24 ms。' and q['fontSizeStatus']==answer['status']=='uniform' and q['fontSizePt']==answer['pt']==v
   assert [(e['blockIndex'],e['from'],e['to'],e['source'],e['fontSizePt']) for e in q['runs']]==[(0,l,h,'direct',v)for l,h in [(19,24),(24,28),(28,31)]]
  else:
   params.update(ops=[dict(op='setFont',target={'scope':'selection'},fontSize=16)])
   if i==2:params['dryRun']=True
   assert answer['status']==('planned' if i==2 else 'applied')
   applied=i==3;value=16 if applied else 14
   q=json.loads(res['output']);item=only(q['items'])
   assert q['mutated']==q['dirty']==applied and q['saved'] is False
   assert item['objectId']==obj and item['field']=='fontSize' and item['op']=='setFont'
   assert item['before']['value']==14 and item['target']['value']==16 and item['actual']['value']==value
   assert (q['status'],item['matched'],item['changed'],item['skipped'])==(('verified',12,12,0) if applied else ('preview',12,0,12))
  assert ask['args']==params and res['mutated']==(i==3)
  assert frame['dirty']==frame['undo']==(i>=3)
  glyph(frame,i>=3)
  out.append(dict(tool=ask['name'],step=i,run=req['runId'],call=req['toolCallId'],transport=req['transport'],output=res['output'],wallReceiptMs=answer['elapsedMs'],clickToObservedFrameMs=round(frame['ms']-button['ms'],3)))
 catalogs=[v['names'] for v in ev if v['kind']=='catalog' and v['names']]
 assert catalogs and all(sorted(v)==['docx_apply_ops','docx_read_blocks']for v in catalogs)
 assert not any(v['kind']=='rejected'for v in ev)
 panel=only(s['end']['receipts'])
 assert panel['visible'] and panel['run']==z[0]['runId'] and only(panel['end'])[0]=='completed'
 assert [i[0]for i in panel['calls']]==[i['toolCallId']for i in z] and [i[1]for i in panel['calls']]==['read','preview','verified','read']
 hint='\n\n[Guidance: In your next response, briefly explain what you discovered from the output above and your next planned step before executing any further tools.]'
 for res,receipt in zip(o,r):
  raw=(res['output']+(hint if receipt['hint'] else '')).encode()
  assert sha(raw)==receipt['sha256'] and len(raw)==receipt['bytes']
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
 return dict(catalog=catalogs[0],panel=panel,steps=out,sha=sha(f),saveMs=round(s['S']['ms']-s['beforeS']['ms'],3),reopenMs=round(q['upperMs'],3))
if __name__=='__main__':
 d=validate(tmp/'dw001-qa-r7-82BWBC',tmp/'dw001-qa-r7cold-dbfa7ee4bb')
 print(json.dumps(d,ensure_ascii=False,indent=2))
