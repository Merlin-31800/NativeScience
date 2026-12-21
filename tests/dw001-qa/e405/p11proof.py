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
def environment(p,version=11):
 b=tmp/('dw001-mx-3a85edbe/PAIR'+str(version))
 assert sha(b/'bundle.json')=={10:'e5eaaf52a82c54b7716a0d80c6791f9f6b6e31ab6c7357f0d5e3c3c997a61320',11:'a209dc170b3869376d0befec5c6386507e6c77752a917cf15b39e95aa262c17e'}[version]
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

def border(b):
 return {e.tag[len(W):]:(e.get(W+'val'),e.get(W+'sz')) for e in b if e.get(W+'val') not in ['none','nil']}
def strip(t,idx):
 for kind in ['tcPr','tblPr']:
  for pr in t.find(W+'body').findall(W+'tbl')[idx].iter(W+kind):
   for child in list(pr):
    if child.tag in [W+'tcBorders',W+'tblBorders']:pr.remove(child)
 return ET.tostring(t)
def verify_table(f,doc):
 src=qa/'layout/inputs'/(doc+'.docx')
 b,y,_=package(src);a,x,_=package(f);exact(a,b,{DOC})
 body=x[DOC].find(W+'body')
 assert [v.tag[len(W):]for v in body]==['tbl']+(['p'] if doc=='gap' else [])+['tbl','sectPr']
 idx=int(doc=='gap')
 t=body.findall(W+'tbl')[idx]
 assert [c.get(W+'w') for c in t.find(W+'tblGrid')]==['1600']*5
 assert len(t.findall('.//'+W+'tblHeader'))==2
 assert [v.get(W+'val')for v in t.iter(W+'vMerge')]==['restart','continue']
 assert [v.get(W+'val')for v in t.iter(W+'gridSpan')]==['2','2']
 assert border(one(t,W+'tblPr/'+W+'tblBorders'))==dict(top=('single','12'),bottom=('single','12'))
 assert [len(row.findall(W+'tc')) for row in t.findall(W+'tr')]==[3,5,5,5]
 for k,row in enumerate(t.findall(W+'tr')):
  for cell in row.findall(W+'tc'):
   borders=border(one(cell,W+'tcPr/'+W+'tcBorders'))
   assert borders==[dict(top=('single','12')),dict(bottom=('single','6')),{},dict(bottom=('single','12'))][k]
 assert strip(x[DOC],idx)==strip(y[DOC],idx)
def clean(v):
 if isinstance(v,list):return [clean(e)for e in v]
 if isinstance(v,dict):return {k:clean(x)for k,x in v.items() if k not in ('originalStructure','rawTcPr')}
 return v

def verify_title(f):
 a,x,_=package(f);b,y,_=package(qa/'layout/inputs/format.docx');exact(a,b,{DOC})
 r=x[DOC].find(W+'body')[1].find(W+'r')
 pr=r.find(W+'rPr')
 assert [e.tag[len(W):]for e in pr]==['sz','szCs']and [e.get(W+'val')for e in pr]==['32','32']
 pr.remove(pr[1]);pr[0].set(W+'val','30')
 assert r.find(W+'t').attrib.pop('{http://www.w3.org/XML/1998/namespace}space')=='preserve'
 assert ET.tostring(x[DOC])==ET.tostring(y[DOC])
def assess(rid,cid=None):
 p=tmp/('dw001-qa-p11-'+rid);m=environment(p)
 info=get(p/'launch.json');scenario=info['scenario'];f=Path(info['filePath'])
 assert f.parent==p/'workspace'and info['driver']=='14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1'
 a=logs(p,'states');s={v['k']:v for v in a};ev=logs(p,'events')
 issued=[v for v in ev if v['kind']=='issued'];receipts=[v for v in ev if v['kind']=='receipt']
 assert len(issued)==len(receipts)==len({i['toolCallId']for i in issued})>0
 assert [e['toolCallId']for e in issued]==[e['toolCallId']for e in receipts]
 assert ev[-1]['kind']=='closed'and ev[-2]['kind']=='stop'and not any(e['kind']=='rejected'for e in ev)
 cats=[e['names']for e in ev if e['kind']=='catalog'and e['names']]
 sent=only(i for i in m if i['event']=='sent')
 assert sent['sid']==s['selected']['session']
 sizes={k:len(v)for k,v in [('issued',issued),('receipt',receipts)]}
 neg={'MHfddZ':'GRANT_DENIED','oZ42fv':'WRONG_DOCUMENT','PmRn0R':'GRANT_DENIED','uAJsqy':'NO_PROGRESS'}.get(rid)
 if rid=='PmRn0R':assert sent['argc']==6 and sent['anchor']==[None,None]and len(cats[0])==76
 else:assert sent['argc']==7 and sent['anchor']==s['selected']['pm']and cats and all(sorted(v)==['docx_apply_ops','docx_read_blocks']for v in cats)
 assert all(v['name']in ['docx_apply_ops','docx_read_blocks']for v in issued)
 old=info['fixtureHash'];assert old==sha((src if f.name=='size.docx' else qa/'layout/inputs')/f.name)
 assert all(v['hash']==old for v in a if v['k']!='S')
 commands=[i for i in m if i['event']=='mcp'];out=[i for i in m if i['event']=='mcp-result']
 approve=[i for i in m if i['event']=='ipc'and i.get('channel')=='docs:writing:approve-tool']
 hits=[i for i in logs(p,'hits')if i['sel'].startswith('dialog')]
 frames=[v for v in a if v['k']=='nextFrame'];times=[]
 target=len(issued)-int(neg is not None)
 assert len(approve)==target and len(commands)==len(out)==len(hits)==len(frames)==target+int(rid=='MHfddZ')
 assert len({i['transport']for i in commands})==len(commands)
 outputs=[]
 for i,(req,res,h,frame)in enumerate(zip(commands,out,hits,frames)):
  call=issued[i];receipt=receipts[i]
  assert req['sessionId']==sent['sid']and req['transport']==res['transport']!=req['toolCallId']==call['toolCallId']
  assert call['name']=='docx_'+req['command']and call['args']['filePath']==str(f)
  dialog=s['confirm'+str(i+1)]['dialog']
  pm=sent['anchor']
  assert h['hit']and all(v in dialog for v in [req['runId'],req['toolCallId'],sent['sid'],call['name'],f'[{pm[0]}, {pm[1]})'])
  times.append(round(frame['ms']-h['ms'],3))
  if rid=='MHfddZ':
   assert h['sel'].endswith('cancel')and res['error']==neg
   continue
  assert h['sel'].endswith('confirm')and res['ok']and approve[i]['ok']and approve[i]['requestId']==req['toolCallId']and approve[i]['runId']==req['runId']
  assert sha(res['output'].encode())==receipt['sha256']
  outputs.append(json.loads(res['output']))
 table=scenario in ('adjacent','gap')
 panel=s['end']['receipts']
 if not table and rid!='PmRn0R':
  r=only(panel);end=only(r['end'])
  assert r['visible']and end[0]==('failed'if neg else 'completed')
  assert [c[0]for c in r['calls']]==[v['toolCallId']for v in commands]
  if commands:assert r['run']==commands[0]['runId']
 writes=[i for i in m if i['event']=='writeAudit'];issues=[]
 if neg:
  hint='\n\n[Guidance: In your next response, briefly explain what you discovered from the output above and your next planned step before executing any further tools.]'
  assert sha((neg+(hint if receipts[-1]['hint']else '')).encode())==receipts[-1]['sha256']
  if rid=='uAJsqy':assert issued[0]['args']==issued[1]['args']and neg in end[1]
  if rid=='oZ42fv':assert Path(issued[0]['args']['filePath']).name=='other.docx'
  if rid!='PmRn0R':assert [i['names']for i in ev[ev.index(issued[-1])+1:]if i['kind']=='catalog']==[[]]
 elif table:
  assert sent['anchor']==([0,117]if scenario=='adjacent'else[119,236]) and s['selected']['node']=='docTable'
  for i in [0,3]:
   x=outputs[i];t=x['table']
   assert not x['text']and not x['runs']and not x['truncated']and not t['missing']and not t['issues']
   assert (t['blockIndex'],t['rows'],t['cols'],t['headerRows'],len(t['covered']),len(t['cells']))==(0 if scenario=='adjacent'else 2,4,5,2,3,17)
   assert all(set(c)=={'row','col','rowspan','colspan','borders'}for c in t['cells'])
   assert '不发送单元格正文'in s['confirm'+str(i+1)]['dialog'] and receipts[i]['header']==(4 if not i else 6)
   assert not any(token in out[i]['output']for token in ('指标A','指标B','组甲','组乙','A一','B一','5.0%'))
 else:
  q=outputs[0];assert q['text']==s['selected']['dom']
  if scenario=='mixed':
   assert q['fontSizePt'] is None and q['fontSizeStatus']=='mixed'and q['paragraphs'][0]['indentFirstLine']['value']==0
   assert [x['fontSizePt']for x in q['runs']]==[16,16,16,12,16,16]
   assert q['runs'][3]['font']['bold']['value']is False
   assert [x['font']['baseline']['value']for x in q['runs']]==[None,'superscript',None,None,None,'subscript']
  else:
   assert q['text']=='方法 Method 24'and only(q['runs'])['font']['eastAsia']['value']=='黑体'
   if scenario=='format':
    assert q['fontSizePt']==16 and only(q['runs'])['source']=='paragraphStyle'
    x=outputs[1];assert x['status']=='already'and not x['mutated']and x['items'][0]['skipped']==12 and x['items'][0]['changed']==0
   else:assert scenario=='format15'and q['fontSizePt']==15 and only(q['runs'])['source']=='direct'and outputs[3]['fontSizePt']==16
 timing={}
 if len(issued)==4:
  assert outputs[0]['objectId']==outputs[3]['objectId']
  for i in [1,2]:
   x=outputs[i];it=only(x['items']);n=74 if table else 12
   assert it['objectId']==outputs[0]['objectId']and it['matched']==n and it['changed']==(0 if i==1 else n)and it['skipped']==(n if i==1 else 0)
   assert x['status']==('preview'if i==1 else'verified')and not x['saved']and x['mutated']==x['dirty']==(i==2)
  assert issued[1]['args']==dict(issued[2]['args'],dryRun=True)
  assert s['selected']['doc']==s['after1']['doc']==s['after2']['doc']==s['Z']['doc']!=s['Y']['doc']==s['end']['doc']==s['beforeS']['doc']
  assert not s['Z']['dirty']and s['Z']['redo']and s['end']['dirty']and s['Y']['undo']and not s['after2']['dirty']and not s['after2']['undo']
  if not s['Y']['dirty']or not s['beforeS']['dirty']:issues.append('FMT-03-REDO')
  if cid:
   assert s['S']['hash']==sha(f)!=old and not s['S']['dirty']
   assert [i['op']for i in writes]==['create','writeFile','sync','tx-prepare','tx-commit','tx-close']
   assert writes[1]['sha']==sha(f)and m.index(writes[0])>m.index(out[-1])
   c=tmp/('dw001-qa-p11cold-'+cid);cm=environment(c)
   assert not any(i['event']=='writeAudit'for i in cm)
   cold=get(c/'pass.json')['cold'];assert cold['editable']and not(cold['undo']or cold['redo']or cold['dirty'])
   assert sha(c/'workspace'/f.name)==sha(f)==cold['hash']
   timing=dict(save=round(s['S']['ms']-s['beforeS']['ms'],3),cold=round(get(c/'pass.json')['upperMs'],3))
   if table:
    verify_table(f,scenario);assert clean(cold['doc'])==clean(s['Y']['doc'])
   else:
    verify_title(f)
    assert cold['doc']['content'][0]==s['selected']['doc']['content'][0]
    if cold['doc']['content'][1]['attrs']['indentFirstLine']!=s['Y']['doc']['content'][1]['attrs']['indentFirstLine']:issues.append('indent-snapshot')
  else:
   assert rid=='Imb0eF'and not writes and sha(f)==old
   assert not any(i['event']=='unsaved'for i in m)
   assert s['closed'].get('file')is None and s['reopened']['doc']==s['selected']['doc']and not s['reopened']['undo']
   issues.append('discarded-without-prompt')
 else:
  assert old==sha(f) and not writes and all(not x['dirty']and not x['undo']and x['doc']==s['selected']['doc']for x in a)
 return dict(id=rid,scenario=scenario,cold=cid,run=commands[0]['runId']if commands else None,call=[i['toolCallId']for i in issued],receipt=[i['status']for i in receipts],negative=neg,clickFrameMs=times,receiptWallMs=[v['elapsedMs']for v in receipts],timing=timing,sha=sha(f),issues=issues)
if __name__=='__main__':
 assert __debug__
 result=[assess(*case)for case in [('60IB48',),('1QX9ss','9074b799e2'),('KEWkAX',),('tiJkLu','8c0ff55257'),('uXjMYv','b139d825a5'),('Imb0eF',),('oZ42fv',),('uAJsqy',),('MHfddZ',),('PmRn0R',)]]
 print(json.dumps(result,indent=2))
 sys.exit(int(any(x['issues']for x in result)))
