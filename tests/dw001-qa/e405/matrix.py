"""Only read local sealed inventory. New snapshots never replace previous output."""
from pathlib import Path
from collections import Counter
from hashlib import sha256
import csv,json,re,sys
assert __debug__
ROOT=Path(__file__).resolve().parents[3]
D=ROOT/'docs/product/DW-001'
B=ROOT/'.tmp/dw001-ui-d83b6d29-bd0f6211/B4'
R=D/'reference/review'
UP='0688a85052a5e9143e2f25c38c61b73fb4a9a026'
PUB={'DOCX功能清单-复核版.md':'47560ff8f2fb126816114d904377b0d6a797833912fa5580581a3f2fccbe650f',
'DOCX功能清单-复核版.html':'09a9a2e455bff97ec8a92ff9b1ca8e752371fc957481ec1e8569fc9ddd625a05',
'写入边界-复核版.tsv':'03848fc1a173ca0244c36549b5f4d1aeeb9b320b46162c2b6e38909e54b095b7'}
MODULES={'存储与冲突':'FS','文档引擎与图表保真':'DX','功能区与快捷键':'RB','正文与分页':'ED','写作审阅界面':'WR','工具与权限':'TL'}
def h(p):return sha256(p.read_bytes()).hexdigest()
def j(p):return json.loads(p.read_bytes())
def read(p):return p.read_text(encoding='utf-8-sig')
def file(n):
    p=ROOT/n
    assert p.resolve()==p and p.is_relative_to(ROOT) and 'ee' not in p.parts and '..' not in p.parts,n
    return h(p) if p.is_file() else None
def digest(m):return sha256(''.join(f'{m[n]}  {n}\n' for n in sorted(m)).encode()).hexdigest()
def save(p,o):
    with p.open('x',encoding='utf8',newline='\n') as f:json.dump(o,f,ensure_ascii=False,indent=1)
def inventory():
    for n,key in PUB.items():assert h(D/n)==key,n
    md,html,tsv=[read(D/n) for n in PUB]
    blocks=md.split('## 待补候选')[0].split('\n### ')[1:]
    a=[]
    for block in blocks:
        t,*lines=block.splitlines()
        n,title=t.split(' · ',1)
        rest=[s[4:].split('**　',1) for s in lines if s.startswith('- **')]
        assert len(dict(rest))==len(rest)
        a.append({'编号':n,'功能':title,**dict(rest)})
    data,=re.findall('<script id=data type=application/json>(.*?)</script>',html,re.S)
    b=json.loads(data)
    assert a==b and len(a)==len(set(x['编号'] for x in b))==1040
    assert h(R/'review.json')=='0597f96bbe79c5d5fbd00a30557309a6dbdfb0d6b42f97396d79d46d31849bb9'
    index={x['id']:x for x in j(R/'review.json')}
    assert set(index)=={x['编号'] for x in b}
    for x in b:
        assert UP in x['版本'] or UP[:8] in x['版本']
        y=index[x['编号']]
        assert (y['title'],y['verdict'],y['priority'])==(x['功能'],x['复核'],x['优先级']),x['编号']
    files=list(csv.reader(tsv.splitlines(),delimiter='\t'))[1:]
    assert len(files)==len({r[2] for r in files})==143
    return b,files
def versions(files):
    assert h(R/'inputs.json')=='163c89ceeb969f47ab623112c8e333eba23567e64aeba328d594e54ed1eecead'
    inputs=j(R/'inputs.json')
    frozen=inputs['sha256']
    current={n:file(n) for n in set(frozen)|set(inputs['frozen'])|{r[2] for r in files}}
    changed=lambda m:{n:[a,current[n]] for n,a in sorted(m.items()) if current[n]!=a}
    assert h(B/'build.json')=='ed8b7b715fb9eeaea24b7501853287bf1a521856745a9de86383a5a40c8e466d'
    b4=j(B/'build.json')
    for n,key in {**b4['inputs'],**b4['files']}.items():assert h(B/n)==key,n
    b4src={n[8:]:key for n,key in b4['inputs'].items() if n.startswith('working/src/')}
    for n in b4src:
        if n not in current:current[n]=file(n)
    base=j(ROOT/'.tmp/dw001-base-b5188c3012/manifest.json')
    assert not changed({n:key for n,key in frozen.items() if n.endswith('base-b5188c3012/manifest.json')})
    boundaries={}
    for code in sorted({r[0] for r in files}):
        subset={r[2]:r[6] for r in files if r[0]==code}
        observed={n:current[n] for n in subset}
        boundaries[code]=dict(count=len(subset),frozen=digest(subset),observed=digest(observed),drift=changed(subset),
            b4Delta=changed({n:b4src[n] for n in subset if n in b4src}),b4Overlap=len(subset.keys()&b4src.keys()),
            files=[dict(path=n,baseline=base.get(n,{}).get('sha256'),frozen=k,observed=current[n],b4=b4src.get(n),handoff=next(r[8] for r in files if r[2]==n)) for n,k in subset.items()])
    return dict(reviewInputs=len(frozen),reviewDelta=changed(frozen),frozenDelta=changed(inputs['frozen']),
        upstreamInputs=sum(n.startswith('.tmp/dw001-upstream-0688a850/') for n in frozen),
        b4InputCount=len(b4src),b4Delta=changed(b4src),b4Files=b4['files'],boundary=boundaries)
# Explicit links are coverage hints. Each inventory ID remains independent.
PAIRS=['DOC-01 CMD-001','DOC-08 DOC-09 CMD-002 CMD-004 CMD-005 KEY-001 KEY-003 KEY-004 KEY-005 RB-312','QA-01 RB-318 RB-323','DOC-05 DOC-06 DOC-07','DOC-04','CMD-303 CMD-304','QA-02 RB-319','FID-01 FID-02','MODE-01 MODE-02 MODE-03','AI-04 AI-07','AI-17','AI-20 CMD-122','ACC-01 REJ-01','CMD-129 CMD-130','AI-14 AI-15','AI-23 R8-05','AI-10 AI-11 AI-22 R8-33','AI-24 AI-25 AI-26 QA-05 R8-06','LOAD-01 QA-03','LOAD-02 LOAD-03 LOAD-04 LOAD-05 QA-03','SAVE-02 DOC-08 DOC-09 REC-11','SAVE-01 DOC-10 DOC-11 REC-04 REC-05','REC-01 REC-02 REC-03','DOC-13 QA-04','PRO-03 PRO-05']
def matrix(rows):
    slots=[s.split('|')[1:6] for s in read(D/'qa/原版对照.md').splitlines() if re.match(r'^\| \d\d ',s)]
    assert len(slots)==len(PAIRS)==25
    pairs=[]
    for i,((name,action,u,l,_),ids) in enumerate(zip(slots,PAIRS),1):
        assert u.strip()==f'U{i:02d}' and l.strip()==f'L{i:02d}'
        assert set(ids.split())<={r['编号'] for r in rows},ids
        pairs.append(dict(group=i,name=name.strip(),action=action.strip(),ids=ids.split(),upstream=u.strip(),local=l.strip(),result='缺证'))
    cases=[]
    for x in rows:
        n=x['编号'];pre=n.split('-')[0]
        module=MODULES[x['主责']]
        track={'KEY':'keyboard','CTX':'context','CMD':'command','MN':'menu','RB':'ribbon','R8':'registry','QA':'integration'}.get(pre,pre)
        cases.append(dict(id=n,title=x['功能'],priority=x['优先级'],module=module,track=track,
           entry=x['入口'],acceptance=x['验收'],control=x['基准用例'],static=x['复核'],
           pairs=[v['group'] for v in pairs if n in v['ids']],evidence=[],attempts=[],batch=None,
           gate='范围外' if x['复核']=='范围外' else '缺证',upstream='缺证',local='未执行',parity='缺证'))
    return dict(schema='DW-001/e405/1',artifacts=PUB,upstream=UP,modules=MODULES,
        counts={k:dict(Counter(c[k] for c in cases)) for k in ['module','priority','static','track']},
        requirements={'batch':['sealSha256','moduleHashes','actualLoads','commit','fixtureSha256','context','isolationLog'],
         'local':['steps','focus','before','after','writes','expected','actual','source','artifactSha256','attempt','owner'],
         'ui':{'widths':[1440,1281,1280,1024,390],'capture':['theme','language','DPR','fontHashes','fallback','zoom','innerWidth','rect','scroll','hit','disabled','focus','screenshot']},
         'registry':['registration','session','request','grant','ref','anchor','liveCalls','headlessCalls','writeCount','cancel','stale','outOfScope'],
         'performance':{'sizes':[100,1000],'warmup':1,'valid':20,'report':['median','P95','worst','peakMemory','failures','canceled']}},
        pairs=pairs,cases=cases)
if __name__=='__main__':
    rows,files=inventory()
    m=matrix(rows);v=versions(files)
    print(m['counts'])
    print('inputs',v['reviewInputs'],'drift',len(v['reviewDelta']),'B4',v['b4Delta'])
    print('boundaries',[(k,b['count'],len(b['drift'])) for k,b in v['boundary'].items()])
    if len(sys.argv)>1:
        assert re.fullmatch('dw001-qa-[a-z0-9-]+',sys.argv[1])
        out=ROOT/'.tmp'/sys.argv[1]
        assert out.resolve()==out
        out.mkdir()
        save(out/'matrix.json',m);save(out/'versions.json',v)
        print('matrix',h(out/'matrix.json'),'versions',h(out/'versions.json'))
