"""Independent evidence audit. Fail on evidence mismatch, label known product failures separately."""
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile,BadZipFile
import json,sys,hashlib,posixpath,re,struct
here=Path(__file__).resolve().parent
base=here.parent
def check(ok,name):
    if not ok:raise ValueError(name)
def h(raw):return hashlib.sha256(raw).hexdigest()
def sha(path):return h(path.read_bytes())
def read(path):return json.loads(path.read_bytes())
check(re.fullmatch('dw001-qa-[a-z0-9-]+',sys.argv[1]),'id')
q=here.parents[2]/'.tmp'/sys.argv[1]
check(q.resolve()==q and sha(q/'seal.json')==sys.argv[2],'seal')
seal=read(q/'seal.json')
for n,key in seal.items():check(sha(q/'base/out'/n)==key,n)
W='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
R='{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'
def unroll(f):
    with ZipFile(f) as z:
        check(z.testzip() is None,'crc')
        data={i.filename:z.read(i) for i in z.infolist() if not i.is_dir()}
        check(len(data)==sum(not i.is_dir() for i in z.infolist()),'duplicate')
    xml={k:ET.fromstring(v) for k,v in data.items() if k.endswith(('.xml','.rels'))}
    dangling=[]
    for k,tree in xml.items():
        if not k.endswith('.rels'):continue
        src=posixpath.dirname(posixpath.dirname(k))
        ids=set()
        for i in tree:
            rid=i.get('Id')
            check(rid not in ids,'id')
            ids.add(rid)
            if i.get('TargetMode')!='External':
                dest=posixpath.normpath(posixpath.join(src,i.get('Target'))).lstrip('/')
                if dest not in data:dangling.append(dest)
        owner=posixpath.join(src,posixpath.basename(k)[:-5])
        if owner in xml:
            for node in xml[owner].iter():
                for a,val in node.attrib.items():
                    if a.startswith(R) and val not in ids:dangling.append(val)
    doc=xml['word/document.xml']
    paras=doc.findall(W+'body/'+W+'p')
    text=lambda p:''.join(t.text or '' for t in p.iter(W+'t'))
    return dict(parts={k:h(v) for k,v in data.items()},dangling=dangling,
                paragraphs=[text(p) for p in paras],bold=[[text(r) for r in p.iter(W+'r') if r.find(W+'rPr/'+W+'b') is not None] for p in paras],
                styles=[s.get(W+'val') for s in doc.iter(W+'pStyle')],
                ins=[(x.get(W+'author'),text(x)) for x in doc.iter(W+'ins')],
                tables=[[text(c) for c in row.findall(W+'tc')] for row in doc.iter(W+'tr')],
                branches={k:[h(ET.tostring(x)) for x in doc.iter(W+k)] for k in ['drawing','hyperlink','commentRangeStart','commentRangeEnd','commentReference','footnoteReference','bookmarkStart','bookmarkEnd','sectPr','tbl']})
def audit(folder):
    run=read(folder/'pass.json')
    mode,doc=run['mode'],run['doc']
    log=(folder/'native.log').read_text()
    check('visible=0 foreground=0 tcp=0 udp=0 exit=0' in log and 'remainingBeforeJobClose=0' in log and 'desktopClosed=True' in log,'native')
    prior_manifest=read(folder/'before.json')
    legacy='s' in prior_manifest
    final_manifest=read(folder/'after.json')
    check(all(final_manifest.get(n)==v for n,v in seal.items()),'source')
    if not legacy: check(prior_manifest==final_manifest,'source comparison')
    copy=read(folder/'copy.json')
    for k,v in copy.items():check(sha(folder/'build'/k)==v,k)
    changes=[k for k,v in seal.items() if copy.get(k)!=v]
    check(set(changes)=={'main\\agent-host.js','main\\index.js'},'patches')
    events=[json.loads(line) for line in (folder/'main.jsonl').read_text(encoding='utf-8').splitlines()]
    def ev(t):return [x for x in events if x['event']==t]
    check(len(ev('loaded'))==1 and ev('loaded')[0]['offscreen'] and not ev('loaded')[0]['visible'] and ev('preloadSelected')[0]['found'],'load')
    assets={Path(n).name:v for n,v in seal.items() if n.startswith('renderer\\')}
    fetched={x['asset']:assets[x['asset']] for x in ev('request') if x.get('asset') and x['asset'] in assets}
    check('index.html' in fetched and any(k.endswith('.js') for k in fetched) and any(k.endswith('.css') for k in fetched),'assets')
    prev=run['prior']
    src=q/prev/'result.docx' if prev else base/('boundary' if doc.startswith('blocks') else 'shared')/(doc+'.docx')
    result=folder/'result.docx'
    check(sha(src)==run['input'] and sha(result)==run['output'],'hash')
    shots={x['name']:x for x in run['shots']}
    states={}
    for k,s in shots.items():
        raw=(folder/(k+'.png')).read_bytes()
        item=read(folder/(k+'.json'))
        if k=='after' and legacy:
            states[k]=next(x for x in run['records'] if x['name']==k)
            check(h(raw)==s['hash'],'legacy image')
            continue
        states[k.removeprefix('ui-')]=item['s']
        view=item['ui']['viewport']
        check(h(raw)==s['hash'] and list(struct.unpack('>II',raw[16:24]))==view[:2] and view[4]==1,'frame')
    out=dict(mode=mode,doc=doc,prior=prev,view=view,images=len(shots),input=run['input'],output=run['output'],fetched=fetched,
             saves=[(x['channel'],x['ok']) for x in ev('ipc') if x['channel'] in ['docs:save','docs:save-as']],
             issues=[],checks=[],evidence={p.name:sha(p) for p in folder.iterdir() if p.is_file()})
    out['legacyCollision']=legacy
    def test(ok,label):out['checks' if ok else 'issues'].append(label)
    if doc in ('bad-crc','truncated'):
        try:unroll(result)
        except (BadZipFile,ValueError) as e:out['invalid']=str(e)
        else:raise ValueError('malformed control is valid')
        test(not states['negative'].get('file'),'拒开损坏件')
        return out
    a,b=unroll(src),unroll(result)
    out['parts']=b['parts']
    out['ins']=b['ins']
    out['dangling']=b['dangling']
    out['changed']=sorted(k for k in a['parts'].keys()|b['parts'].keys() if a['parts'].get(k)!=b['parts'].get(k)) if mode!='new' else None
    test(not b['dangling'],'无悬空关系')
    if doc=='missing-rel':
        test(not states['negative'].get('file'),'缺图关系不静默打开')
        return out
    texts=b['paragraphs']
    first='DW001测试 A '
    if mode=='new':
        test(states['cancel']['dirty'] and not states['cancel'].get('file') and states['cancel']['text']==first and run['records'][2]['disk'] is None,'取消首存保留无路径脏稿')
        test(texts==[first],'新建正文')
    if mode in ('save','pane','library'):
        old=a['paragraphs'][:]
        old[0]=('Pane ' if mode=='pane' else first)+old[0]
        test(texts==old,'只加前缀')
        out['extraParagraphs']=texts[len(old):]
        test(a['bold']==b['bold'][:len(old)] and a['styles']==b['styles'],'原段样式和粗体')
        test(out['changed']==['word/document.xml'],'只有正文部件变化')
        test(a['tables']==b['tables'] and a['branches']==b['branches'],'表图批注引用书签关系与分节')
    if mode in ('open','early'):
        actual=states['opened']['text']
        test(run['output']==run['input'] and all(t in actual for t in texts),'冷开正文与原字节')
        test(not any(s['dirty'] for s in states.values()),'未编辑不标脏')
        if doc.startswith('blocks'):
            test(len(texts)==states['opened']['blocks']==int(doc[-3:]) and actual.split('\n\n')==texts,'段数与逐段顺序')
    if mode=='format':
        expected=unroll(base/'expected/repeat-after.docx')['paragraphs']
        test(states['selection']['sel']==[19,31] and states['undo']['text']==a['paragraphs'][0] and states['redo']['text']==expected[0] and texts==expected,'第二处替换与撤销重做保存')
    if mode=='review':test(len(b['ins'])==1 and b['ins'][0][1]=='Review ','插入修订落盘')
    if mode.startswith(('accept','reject')):
        test(not b['ins'] and texts==([a['paragraphs'][0].removeprefix('Review ')] if mode.startswith('reject') else a['paragraphs']),'处理修订后净文本')
        test(states['undo']['redo'],'决定后快捷撤销可重做')
    if mode=='fail':test(run['input']==run['output'] and states['after']['dirty'] and states['after']['undo'] and out['saves']==[('docs:save',False)],'注入替换失败保留原件及脏态')
    if mode=='conflict':
        ext=sha(base/'shared/external.docx')
        check(run['records'][2]['disk']==ext and states['before']['ns']==states['external']['ns'] and states['before']['bytes']==states['external']['bytes']==3137,'setup')
        test(run['output']==ext and states['after']['dirty'],'冲突保护')
    if mode in ('dry','clean'):
        out['targetWrites']=[x['op'] for x in ev('fs-write') if 'case.docx' in x['file']]
        test(not out['targetWrites'],'主进程目标写调用为零')
        test(run['input']==run['output'] and not out['saves'] and all(states['before'].get(k)==states['after'].get(k) for k in states['before']) and bool(ev('tool')),'预演前后脏态历史与磁盘不变')
        test(bool(ev('mcp')),'实际经过活动编辑器')
    if mode=='ai':test(bool(ev('syntheticPrompt')) and '24 ms' in ev('syntheticPrompt')[0]['prompt'],'提示携带目标原文')
    if mode=='keys':test(not ev('absent'),'已查页签均可见')
    return out
rows={}
for f in sorted(q.glob('r???????/checked.json')):
    row=audit(f.parent)
    rows[f.parent.name]=row
    print(f.parent.name,row['mode'],row['doc'],row['prior'],row.get('changed',''),row['issues'])
print(len(rows),'runs',sum(r['images'] for r in rows.values()),'frames')
if len(sys.argv)>3:
    check(re.fullmatch('audit[0-9]+.json',sys.argv[3]),'output')
    with (q/sys.argv[3]).open('x',encoding='utf8') as out:json.dump(rows,out,ensure_ascii=False,indent=1)
