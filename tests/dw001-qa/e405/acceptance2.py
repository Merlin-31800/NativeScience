"""Read frozen acceptance v1; stop if inputs drift or real traces are absent."""
import sys,pathlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from prereqs import *
doc=tmp.parent/'docs/product/DW-001'
old=doc/'qa/三图独验矩阵.json'
assert sha(old)=='13715830f30d1a1ba82c6271102d2f8da3512c6b6d3f2ed41d52ca3068460389'
out=get(old);assert sha(doc/'三图验收补充.md')==out['pin']
assert sha(tmp/'dw001-qa-e421-12c507e0/matrix.json')=='ed83985cafce7d3a684927d99903454e88057015310cbc6e2db127e31035127a'
db=validate()
for f,h in zip((three,edits,R,size,story,multi,C),'9e074fb5d4e92157a0dcb8e04a52f48869f90036bea363d4a8dffb20ae7441a6 d87d4131e0be2ca2866d59077e1a49c947400c659d04f54b298ab1de7c28d9b9 4107710d6749f7d92f6aea5e1f8e1c6f5dad9fcec453be03f1d06ae425addcf1 f8cdad8a7fc8104d6427c4053fda5680f26cd647a45a0ca5819c6f1c33a45317 6342957034cd899c45df9927d384d1191556f9b53903c53ba541cf20eb1c044b c1a7a6057da996400d3d936f4a0949f7f82de16357636949e3f86195baa96a73 b12e566f41f45345cdb2627b652408d492218f86c7290b4b1b3b4b08f5cef5eb'.split(),strict=True):
 assert db[f.name]['sha256']==h
inspectChart(C,'C2','1.8')
out.update(prerequisites=db,previous=sha(old),version=2,scope='未送回环驱动，无工具实测。只允许独立输入副本。multi 仅六区域对照。',PRO07=['creator、lastModifiedBy、Manager、Company 非空不同初值逐一清空','已有批注与修订分别 author→Author、initials→A，缺初值不得判通过','people.xml 清 person，保自定义、正文、批注文本和锚点，解包和重开另验，未执行'])
T={int(t['id'][-2:]):t for t in out['tools']}
assert len(T)==33
path={'filePath':'<实际授权副本>'}
def blocks(n):return dict(path,startBlockIndex=n,endBlockIndex=n,includeFormatting=True)
def font(**kw):return dict(path,ops=[dict(op='setFont',target={'scope':'selection'},**kw)])
for i,t in T.items():
 t.update(sample=None,planned=[],prerequisite='待核前置，禁止执行',kind='read' if i in (1,2,7,10,18,25) else 'reject' if i in (31,32) else 'write',result='未执行')
def add(i,f,k,mode,request,expect):
 t=T[i];t['sample']=t['sample'] or f.name
 t['prerequisite']='见逐例输入与摘要。执行前须另核真实会话、权限及副本。'
 t['planned'].append(dict(key=k,kind=mode,sample=f.name,sha256=sha(f),arguments=request,oracle=expect,run=None))
add(1,three,'middle','read',path,'只授权中段，不含首块独占甲或尾块独占丙')
add(1,three,'whole','read',path,'另授权全稿，核三块索引及节界')
add(2,three,'secondBlock','read',blocks(1),'仅中块限定乙，斜体 13pt')
add(2,three,'pastEnd','reject',blocks(3),'越界，任何块都不得外泄')
add(5,R,'reverse','write',None,'反选 PM 31→19，仅改第二句。待绑定实际参数')
add(6,R,'boldPreview','preview',dict(font(bold=True),dryRun=True),'两处 ms 都无粗体，选第二处 PM [28,30)，零文稿、历史、磁盘变化')
add(6,R,'boldCommit','write',font(bold=True),'只有第二处 ms 加粗。重放不增笔')
for i,k,mode,args,oracle in [
 (2,'firstRead','read',blocks(0),'首块第二处 PM [19,31)，14pt'),
 (6,'sizePreview','preview',dict(font(fontSize=16),dryRun=True),'预演后仍14pt，稿、盘、历史和写入计数不变'),
 (6,'sizeCommit','write',font(fontSize=16),'另行明确确认，仅第二处 16pt，保存后 w:sz=32，邻字和底色、粗斜体保留'),
 (2,'secondRead','read',blocks(0),'同块同一第二处16pt。核保存及新进程冷开')]:
 add(i,size,k,mode,args,oracle+('，逐一核 text、fontSizePt、fontSizeStatus、runs' if i==2 else ''))
for k in ('空选','失效','锁定','越界','错会话','撤权'):
 add(6,size,k,'reject',font(fontSize=16),k+'拒绝且不改变文档、历史和磁盘')
add(7,story,'bodyHeader','read',path,'甲正文1、乙页眉2各一条插入，按部件和修订号比')
add(8,story,'keepYi','write',None,'仅接受正文甲1，页眉乙2保留插入。待绑定有效修订标识')
add(9,edits,'rejectYi','write',None,'拒乙42恢复B，甲41插入A仍在，撤销恢复两条。待绑定有效修订标识')
add(20,C,'cache','write',None,T[20]['expected']+'。待绑定实际图号')
out['sequence']=['firstRead','sizePreview','sizeCommit','secondRead']
out['required']='同会话同一副本。每步独立真实调用号，授权号各自匹配。保存和冷开须另有文件及进程证据。只读和预演均需零写观测，拒绝须有明确拒绝回包及零副作用，不能以非零退出作证。'
def classify(plan,run):
 if not run or not run.get('registeredCall'):return '未执行'
 if not all(run.get(k) for k in ('sourceLog','scope','permissionTrace','toolReturn','observations','historyBefore','historyAfter','diskBefore','diskAfter','memoryBefore','memoryAfter')):return '缺证'
 if not all(type(run.get(k)) is int for k in ('targetWrites','tempWrites')):return '缺证'
 m=plan['kind']
 if m=='reject':
  if not run.get('denial') or run.get('accepted') is not False:return '拒绝未证实'
 elif run.get('accepted') is not True:return '调用失败'
 if m!='write':
  if any(run[k+'Before']!=run[k+'After'] for k in ('memory','history','disk')) or run['targetWrites'] or run['tempWrites']:return '意外变更'
  if m=='read' and not run.get('fields'):return '无读回'
 elif not run.get('xmlDelta') or not run.get('coldReopen') or run['targetWrites']<=0:return '无实写或冷开'
 return '待核原始证据及逐项语义'
for t in T.values():
 for plan in t['planned']:
  assert classify(plan,{})==classify(plan,{'exit':1})=='未执行'
  assert classify(plan,{'registeredCall':'test-only','exit':1})=='缺证'
  plan['result']=classify(plan,plan['run'])
if __name__=='__main__':
 if sys.argv[1:]==['--emit']:print(json.dumps(out,ensure_ascii=False,indent=2))
 elif sys.argv[1:]==['--selfcheck']:print('7 pinned fixtures, 33 tools,',sum(len(t['planned']) for t in T.values()),'planned checks; zero tool runs')
 else:
  selected=sys.argv[1:] or [t['id']for t in T.values()]
  for k in selected:
   t=next(t for t in T.values() if t['id']==k);print(k,t['name'],t['result'],t['status'],t['prerequisite'])
   for p in t['planned']:print(p['key'],p['kind'],p['sample'],p['result'])
  sys.exit(1) # No driver or signed-off evidence is included in this revision.
