"""Narrow independent oracles for the sealed synthetic packages and monitored traces."""
from pathlib import Path
from io import BytesIO
from xml.etree import ElementTree as ET
from zipfile import ZipFile,ZipInfo
from hashlib import sha256
import json,posixpath,re
assert __debug__
qa=Path(__file__).resolve().parents[1]
tmp=qa.parents[1]/'.tmp'
engine=tmp/'dw001-engine-e1882fa6'
rates=tmp/'dw001-qa-rate-49acc516'
shared=qa/'shared'
R=shared/'repeat.docx'
G=shared/'rich.docx'
C=rates/'rate.docx'
D=engine/'qa/extra/branches.docx'
A,B=(shared/(n+'.docx') for n in ['base','external'])
def raw(f):return f if isinstance(f,bytes) else f.read_bytes()
def sha(f):return sha256(raw(f)).hexdigest()
def get(f):return json.loads(raw(f))
def check(test,key):
    if not test:raise AssertionError(key)
def pack(files):
    buf=BytesIO()
    with ZipFile(buf,'w') as z:
        for name,b in sorted(files.items()):z.writestr(ZipInfo(name,(2026,1,1,0,0,0)),b)
    return buf.getvalue()
W='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
REL='{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'
DOC='word/document.xml'
CHART='word/charts/chart1.xml'
SHEET='xl/worksheets/sheet1.xml'
def package(f):
    with ZipFile(BytesIO(raw(f))) as z:
        entries=[i for i in z.infolist() if not i.is_dir()]
        check(sum(x.file_size for x in entries)<16*1024*1024,'fixture size')
        check(z.testzip() is None,'CRC')
        data={i.filename:z.read(i) for i in entries}
        check(len(data)==len(entries),'duplicate part')
    xml={k:ET.fromstring(b) for k,b in data.items() if k.endswith(('.xml','.rels'))}
    types=xml['[Content_Types].xml']
    defaults={x.get('Extension') for x in types}
    override={x.get('PartName','').lstrip('/') for x in types}
    graph={}
    for n in data:
        check(posixpath.normpath(n)==n and not n.startswith(('/','..')) and '\\' not in n,'part path')
        check(n=='[Content_Types].xml' or n in override or n.split('.')[-1] in defaults,'content type')
        if not n.endswith('.rels'):continue
        folder=posixpath.dirname(posixpath.dirname(n))
        owner=posixpath.join(folder,posixpath.basename(n)[:-5])
        for e in xml[n]:
            key=(owner,e.get('Id'))
            check(key not in graph,'duplicate rel')
            target=e.get('Target')
            if e.get('TargetMode')!='External':
                target=posixpath.normpath(posixpath.join(folder,target)).lstrip('/')
                check(target in data,'missing target')
            graph[key]=(e.get('Type').split('/')[-1],target)
    for n,t in xml.items():
        for node in t.iter():
            for k,v in node.attrib.items():
                if k.startswith(REL):check((n,v) in graph,'missing rel id')
    return data,xml,graph
def one(t,path):
    found=t.findall(path)
    check(len(found)==1,'unique '+path)
    return found[0]
def exact(a,b,allowed):
    check(set(a)==set(b),'inventory')
    check({k for k in a if a[k]!=b[k]}==set(allowed),'unrelated part')
def tree(t):
    return (t.tag,sorted(t.attrib.items()),t.text if not len(t) else (t.text or '').strip(),(t.tail or '').strip(),[tree(c) for c in t])
def word(f):
    _,x,_=package(f)
    body=one(x[DOC],W+'body')
    text=lambda p:''.join(t.text or '' for t in p.iter(W+'t'))
    bold=[text(r) for r in body.iter(W+'r') if (b:=r.find(W+'rPr/'+W+'b')) is not None and b.get(W+'val') not in ('0','false','off')]
    return '\n\n'.join(text(p) for p in body.findall(W+'p')),bold
def fid01(src,out,title):
    a,x,_=package(src);b,y,_=package(out)
    exact(a,b,[DOC])
    def trail(t):
        body=list(one(t,W+'body'))
        tbl=body.index(one(t,W+'body/'+W+'tbl'))
        check(body[-1].tag==W+'sectPr','section')
        return [tree(p) for p in body[tbl+1:-1]]
    check(trail(x[DOC])==trail(y[DOC]),'table tail')
    before=one(x[DOC],W+'body/'+W+'p[1]/'+W+'r/'+W+'t')
    after=one(y[DOC],W+'body/'+W+'p[1]/'+W+'r/'+W+'t')
    check(before.text!=title and after.text==title,'title')
    before.text=title
    if title.strip()==title:
        for n in (before,after):n.attrib.pop('{http://www.w3.org/XML/1998/namespace}space',None)
    check(tree(x[DOC])==tree(y[DOC]),'unrelated document nodes')
    return len(trail(x[DOC]))
def inspectChart(f,kind,value):
    data,xml,graph=package(f)
    def link(g,source,role,target,ref=None):
        if ref is None:check(g.get((source,'rId1'))==(role,target) or (role,target) in [v for (s,k),v in g.items() if s==source],'root relationship')
        else:check(g.get((source,ref))==(role,target),'typed chart relationship')
    link(graph,'','officeDocument',DOC)
    link(graph,DOC,'chart',CHART,one(xml[DOC],'.//{*}chart').attrib[REL+'id'])
    obj=xml[CHART]
    embed='word/embeddings/'+('data' if kind=='C2' else 'sample')+'.xlsx'
    link(graph,CHART,'package',embed,one(obj,'{*}externalData').attrib[REL+'id'])
    book,parts,rels=package(data[embed])
    link(rels,'','officeDocument','xl/workbook.xml')
    sheet=one(parts['xl/workbook.xml'],'.//{*}sheet')
    check(sheet.get('name')=='Sheet1','Sheet1')
    link(rels,'xl/workbook.xml','worksheet',SHEET,sheet.attrib[REL+'id'])
    table=parts[SHEET]
    cells={c.get('r'):c for c in table.iterfind('.//{*}c')}
    check(len(cells)==len(table.findall('.//{*}c')),'duplicate cell')
    form,cache={'C2':('SUM(2,3)','5'),'D2':('2+2','4')}[kind]
    check(kind in cells and cells[kind].findtext('{*}f')==form and cells[kind].findtext('{*}v')==cache,kind+' formula/cache')
    if kind=='C2':check(cells['B3'].findtext('{*}v')=='2.4','B3')
    val=one(cells['B2'],'{*}v')
    series=one(obj,'.//{*}ser/{*}val/{*}numRef')
    check(series.findtext('{*}f')=='Sheet1!$B$2:$B$'+('3' if kind=='C2' else '2'),'series reference')
    first=one(series,'{*}numCache/{*}pt[@idx="0"]/{*}v')
    check(val.text==value and first.text==value,'B2 and cache')
    first.text=val.text='MASK'
    return data,book,embed,tree(obj),tree(table)
def fid02(kind,out):
    src={'C2':C,'D2':D}[kind]
    a,u,k,t,s=inspectChart(src,kind,'1.8')
    b,v,_,tt,ss=inspectChart(out,kind,'1.9')
    exact(a,b,[CHART,k]);exact(u,v,[SHEET])
    check(t==tt and s==ss,'other chart or sheet nodes')
def save01(pre,external,post,actual,output):
    check(pre['bytes']==external['bytes']==3137 and pre['ns']==external['ns'],'external metadata')
    check(pre['disk']==sha(A) and external['disk']==sha(B) and sha(A)!=sha(B),'external setup')
    check(pre['file']==external['file']==post['file'] and pre['dirty'] and pre['undo'],'path and initial history')
    check(post['disk']==sha(actual)==sha(B),'B overwritten')
    check(output==0,'target commit')
    check(post['dirty'] and post['undo'] and pre['text']==post['text'],'local state')
def save02(r,out):
    z=r['shots']
    orig=word(R)[0];changed=word(qa/'expected/repeat-after.docx')[0]
    check(word(out)==(changed,['耗时']),'saved text/bold')
    check(z['beforeSave']['s']['dirty'] and z['beforeSave']['s']['undo'],'pre-save history')
    saved=z['saved']
    check(saved['hash']==sha(out) and not saved['s']['dirty'],'saved point')
    check(saved['s']['undo'],'history reset')
    for name,text,bold,dirty in [('saved',changed,True,False),('postZ1',changed,False,True),('postZ2',orig,False,True),('postY1',changed,False,True),('postY2',changed,True,False),('final',changed,True,False)]:
        check(name in z,'missing '+name)
        rec=z[name];s=rec['s']
        check(s['text']==text and s['bold']==([[19,'耗时']] if bold else []) and s['dirty']==dirty,'state '+name)
        check(len(s['pm'])==2 and all(1<=n<=len(text)+1 for n in s['pm']),'selection '+name)
        check(all(rec[k]==saved[k] for k in ('writes','hash','mtime_ns')),'implicit write')
        check(not any(x['op'] in ('save','commit','outcome','saveAs','recovery','autosave') for x in r['io'][saved['io']:rec['io']]),'implicit IPC')
    check([x[1] for x in r['keys'][saved['s']['keyCount']:z['final']['s']['keyCount']] if x[0]=='keydown' and x[2]]==['z','z','y','y'],'trusted keys')
    check(not z['next']['s']['undo'] and not z['next']['s']['redo'] and z['next']['s']['file']!=saved['s']['file'],'cross-file history')
