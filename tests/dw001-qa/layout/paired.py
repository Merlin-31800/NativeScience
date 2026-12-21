"""Run a local component check against a sealed source snapshot. No UI, no grants."""
import sys,pathlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from verify import *
import tempfile,subprocess,shutil
E.register_namespace('w',W[1:-1])
def variant(name,base,edit):
    z=unpack((ROOT/(base+'.docx')).read_bytes())
    tree=E.fromstring(z[D])
    edit(tree.find(W+'body'))
    z[D]=E.tostring(tree,encoding='utf-8',xml_declaration=True)
    with zipfile.ZipFile(dest/(name+'.docx'),'x') as pkg:
        for k,b in z.items():pkg.writestr(k,b)
def mixed(body):
    p=body[1]
    p.find('.//'+W+'pStyle').set(W+'val','AbsentStyle')
    E.SubElement(p.find('.//'+W+'rPr'),W+'b')
def vertical(body):
    rows=body[0].findall(W+'tr')
    for i in (1,2):
        c=rows[i].findall(W+'tc')
        for j in range(1,5):
            E.SubElement(c[j].find(W+'tcPr'),W+'vMerge',{W+'val':'restart' if i==1 else 'continue'})
    # Make all five second-row cells continuations of distinct cells in row 0.
    rows[0].clear()
    for c in rows[1].findall(W+'tc'):
        cp=copy.deepcopy(c)
        cp.find('.//'+W+'vMerge').set(W+'val','restart')
        rows[0].append(cp)
        c.find('.//'+W+'vMerge').set(W+'val','continue')
        for t in c.iter(W+'t'):t.text=''
    for c in rows[2].findall(W+'tc')[1:]:
        pr=c.find(W+'tcPr'); pr.remove(pr.find(W+'vMerge'))
    rows[0].insert(0,copy.deepcopy(rows[1].find(W+'trPr')))
    next(rows[0].iter(W+'t')).text='首格'
def missing(body):
    row=body[0].findall(W+'tr')[1]
    row.remove(row.findall(W+'tc')[-1])
def inherited(body):
    t=body[0]
    for node in t.find('.//'+W+'tblBorders'):
        node.attrib.clear()
        if node.tag in (W+'top',W+'bottom'):
            node.attrib.update({W+'val':'single',W+'sz':'12',W+'color':'000000'})
        else:node.set(W+'val','nil')
    for i,row in enumerate(t.findall(W+'tr')[:2]):
        for j,c in enumerate(row.findall(W+'tc')):
            if i==0 and j>0:continue
            pr=c.find(W+'tcPr')
            old=pr.find(W+'tcBorders')
            if old is not None:pr.remove(old)
            E.SubElement(E.SubElement(pr,W+'tcBorders'),W+'bottom',{W+'val':'single',W+'sz':'6',W+'color':'000000'})
if __name__=='__main__':
    root=ROOT.parents[3]
    name=sys.argv[2] if len(sys.argv)>2 else 'PAIR9'
    pin={'PAIR9':'835d21e8adaa','PAIR10':'6970716c04c6','PAIR12':'0224cf6dca77'}[name]
    src=root/'.tmp/dw001-mx-3a85edbe'/name
    raw=(src/'inputs.json').read_bytes()
    check(sha(raw).startswith(pin),'pair')
    inputs=json.loads(raw)
    check(len(inputs)==918,'count')
    d=Path(tempfile.mkdtemp(prefix='dw001-qa-fmtsrc-',dir=root/'.tmp'))
    for k,h in inputs.items():
        check((src/k).resolve().is_relative_to(src.resolve()) and (d/k).resolve().is_relative_to(d),'path')
        b=(src/k).read_bytes()
        check(sha(b)==h,k)
        if k.startswith('src/'):
            (d/k).parent.mkdir(parents=True,exist_ok=True)
            (d/k).write_bytes(b)
    layout=d/'tests/dw001-qa/layout'
    dest=layout/'inputs'
    shutil.copytree(ROOT,dest)
    variant('combo','format',mixed)
    for case,fn in [('vertical',vertical),('missing',missing),('inherited',inherited)]:variant(case,'gap',fn)
    if name in ('PAIR10','PAIR12'):
        baseline=root/'.tmp/dw001-qa-fmtsrc-rs8_4pla/.tmp/dw001-qa-fmt-q53fhe'
        for k in ('combo','vertical','missing','inherited'):
            f=k+'.docx'
            check(unpack((dest/f).read_bytes())==unpack((baseline/f).read_bytes()),f)
            shutil.copyfile(baseline/f,dest/f)
    files=json.loads((dest/'files.json').read_bytes())
    for f in dest.glob('*.docx'):
        if f.name not in files:files[f.name]=dict(sha256=sha(f.read_bytes()),bytes=f.stat().st_size)
    (dest/'files.json').write_text(json.dumps(files),encoding='utf8')
    shutil.copyfile(ROOT.parent/'build.cjs',layout/'build.cjs')
    s=(ROOT.parent/'probe.ts').read_text(encoding='utf8')
    if name in ('PAIR10','PAIR12'):
        s=s.replace('formatSelection(ed,parts(ed.state.doc,a.from,a.to),i)','formatSelection(ed,parts(ed.state.doc,a.from,a.to),i,n=>first.parsed.blocks[n])')
    key=" fs.writeFileSync(cold?'cold.json'"
    check(s.count(key)==1,'probe')
    (layout/'probe.ts').write_text(s.replace(key,(ROOT.parent/'extra.ts').read_text(encoding='utf8')+'\n'+key),encoding='utf8')
    (d/'.tmp').mkdir()
    print(d,flush=True)
    subprocess.run([sys.argv[1],layout/'build.cjs'],cwd=d,check=True,timeout=85)
