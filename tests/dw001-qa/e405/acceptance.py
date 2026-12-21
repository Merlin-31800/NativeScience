"""Read-only by default. A missing real tool run is a failing gate."""
import json,sys,hashlib,pathlib
root=pathlib.Path(__file__).resolve().parents[3]
doc=root/'docs/product/DW-001'
read=lambda f:json.loads(f.read_bytes())
m=read(root/'.tmp/dw001-qa-e421-12c507e0/matrix.json')
cases={v['id']:v for v in m['cases']}
source=doc/'三图验收补充.md'
pin=hashlib.sha256(source.read_bytes()).hexdigest()
if pin!='642e3c3c332fbb9a8809ab4a465975ff01a03205d0cbb1a01a08753c75a5cd70' or len(cases)!=1040:raise ValueError('inventory changed')
lines=source.read_text(encoding='utf8').splitlines()
mapping={
11:'QA-05 AI-19 AI-24 QA-04',13:'AI-19 AI-24 QA-05',
19:'R8-01 R8-02 R8-06 CMD-182 CMD-233 KEY-080 KEY-082 QA-05 SAVE-02',
20:'AI-02 AI-03 AI-04 AI-22 AI-24 DOC-05 R8-05',21:'AI-14 AI-15 R8-05 R8-06 SAVE-02 CMD-267 FID-01 FID-02',
22:'SAVE-01 SAVE-02 AI-11 AI-24 MN-005 QA-05',
24:'CMD-181 CMD-182 CMD-167 CMD-176 CMD-177 CMD-184 CMD-185 RUL-02 KEY-103 CMD-259 R8-04 CMD-380 CTX-049 CTX-051 CTX-052 R8-28 R8-29 CMD-301 CTX-004',
26:'QA-05',28:'QA-03',
32:'QA-04 FID-01 AI-06',34:'R8-04 R8-06 CMD-167 AI-26',35:'R8-02 R8-04 CTX-062 QA-04',36:'CMD-181 CMD-182 KEY-095 RUL-02 KEY-103 R8-06',37:'CMD-380 CMD-075 CMD-182 R8-06',38:'AI-06 CMD-294 CMD-301 R8-28',39:'CMD-075 CTX-062 R8-02',40:'AI-26 R8-01 R8-02 QA-04',
44:'R8-30 R8-33 AI-26',46:'CMD-279 CMD-023 CMD-078 R8-21 R8-22',47:'CMD-181 CMD-182 CMD-167 CMD-177 R8-06',48:'CMD-167 CMD-267 RUL-02 R8-03',49:'KEY-103 CMD-181 CMD-182 KEY-095 RUL-02 CMD-267 R8-24',50:'CMD-259 CMD-237 CMD-176 CMD-107 R8-03 R8-06',51:'CMD-052 CMD-075 CMD-380 CMD-377 R8-03',59:'CMD-052 CTX-052 CMD-377 CMD-380 R8-03',66:'R8-28 CMD-301 CMD-075 CMD-167 CMD-184 QA-04'}
notes={19:'R3 步进失败。R4 输入、按钮、快捷为 UI 层，实际工具字号读回、预演和同号授权缺证。',20:'WR1 固定返回的选区组件，未验新研究和双标签。',21:'WR1 组件及 ED 历史分层。',22:'FS2、R2、R3、R4 分版。',35:'域代码和关系独立解包与 Word 插件刷新各判一项。',66:'XML 图题位置与真实同页截图分判。仅可核仍需更大样本和验证，中段及给定图片待确认。'}
scene=[]
for i,ids in mapping.items():
 ids=ids.split()
 if not all(k in cases for k in ids):raise ValueError(ids)
 scene.append(dict(figure=1 if i<30 else 2 if i<42 else 3,line=i,ids=ids,criteria='\n'.join(lines[i-1:{51:57,59:64}.get(i,i)]),test=notes.get(i,'未实测组合场景'),e2e='缺证'))
tools=[]
for i in range(1,34):
 v=cases[f'R8-{i:02}']
 sample=('size.docx' if i in [1,2,6] else 'multi.docx' if 7<=i<=9 else 'rate.docx' if i in [19,20] else '待准备对应合成件')
 request={'filePath':'<授权副本>','inputRequirement':v['entry']}
 if i==6:request={'filePath':'<授权副本>','ops':[{'op':'setFont','target':{'scope':'selection'},'fontSize':16}],'dryRun':[True,False]}
 if i==2:request={'filePath':'<授权副本>','startBlockIndex':0,'endBlockIndex':0}
 tools.append(dict(id=v['id'],name=v['title'],sample=sample,planned=request,expected=v['acceptance'],negative=v['control'],registeredCall=None,scope=None,permission=None,batch=None,toolReturn=None,readFormat=None,edit=None,display=None,xml=None,reopen=None,evidence=[],timesMs={'cold':[],'warm':[],'frame':[],'save':[],'coldReopen':[],'total':[],'modelWait':[]},attempts=0,verified=0,status='外联禁止' if i in [31,32] else '缺真实同号授权链'))
out=dict(pin=pin,scenes=scene,tools=tools,uiOnly=read(doc/'qa/e421-ledger.json')['size'],checks=['实机入口及会话归属','注册调用号与业务号','明确权限及完整参数','活动稿版本','读回字段或实际编辑差异','临时及目标写入','独立解包','新进程冷开','无授权、错号、越界、撤权、失效、空选、锁定负例','模型输出内容与执行质量分判'])
if '--emit' in sys.argv:print(json.dumps(out,ensure_ascii=False,indent=2))
else:
 selected=sys.argv[1:] or list(t['id'] for t in tools)
 for k in selected:
  t=next(t for t in tools if t['id']==k)
  print(k,t['name'],t['status'],t['verified'],'/',t['attempts'])
 sys.exit(1 if any(not t['verified'] for t in tools if t['id'] in selected) else 0)
