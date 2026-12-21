"""Local PAIR11 negative control for existing-image wrapping. No agent permission issued."""
import sys,pathlib,tempfile,subprocess,shutil
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from verify import *
base=ROOT.parents[3]
src=base/'.tmp/dw001-mx-3a85edbe/PAIR11'
raw=(src/'inputs.json').read_bytes()
check(sha(raw)=='e7c7ace961de0505cef980687e7a39148b26906f441619093de7957058b6a6ff','manifest')
items=json.loads(raw)
check(len(items)==918,'count')
if sys.argv[1]=='--run':
    d=Path(tempfile.mkdtemp(prefix='dw001-qa-img-',dir=base/'.tmp'))
    for f,h in items.items():
        check((src/f).resolve().is_relative_to(src.resolve()) and (d/f).resolve().is_relative_to(d),'path')
        b=(src/f).read_bytes()
        check(sha(b)==h,f)
        if f.startswith('src/'):
            (d/f).parent.mkdir(parents=True,exist_ok=True)
            (d/f).write_bytes(b)
    layout=d/'tests/dw001-qa/layout'
    shutil.copytree(ROOT,layout/'inputs')
    shutil.copyfile(ROOT.parent/'wrap-op.ts',layout/'probe.ts')
    shutil.copyfile(ROOT.parent/'build.cjs',layout/'build.cjs')
    (d/'.tmp').mkdir()
    subprocess.run([sys.argv[2],layout/'build.cjs'],cwd=d,timeout=60,check=True)
    p,=(d/'.tmp').glob('dw001-qa-fmt-*')
else:p=Path(sys.argv[1])
m=json.loads((p/'manifest.json').read_bytes())
check(sha((p/'probe.cjs').read_bytes())==m['sha'] and all(items[k]==v for k,v in m['pins'].items() if k.startswith('src/')),'loaded')
z,tree=selfcheck()['wrap.docx']
check((p/'wrap.docx').read_bytes()==(ROOT/'wrap.docx').read_bytes(),'source')
rows=json.loads((p/'run.json').read_bytes())
c=json.loads((p/'cold.json').read_bytes())[0]
for q in rows:print(q['name'],str(q.get('err',q.get('result')))[:120])
a={q['name']:q for q in rows}
check(len(rows)==len(a)==13,'trace')
check(a['control-text']['result']=='text','text anchor')
check('NO_ANCHOR' in a['selected-image'].get('err','') or 'UNSUPPORTED_RANGE' in a['selected-image'].get('err',''),'image anchor changed')
for q in rows:
    if q['name']!='align-only':check(q['before']==q['after'],'unexpected side effect')
    if q['name'].startswith('unsupported-'):
        check(q['result']['ok'] is False and 'unknown field' in q['result']['error'],'field rejection')
align=a['align-only']
check(align['result']['ok'] and align['result']['results'][0]['changed']==1,'align')
out=unpack((p/'align.docx').read_bytes())
unchanged(z,out)
after=E.fromstring(out[D])
pic,control=images(after)
check(eq(control)==eq(images(tree)[1]) and txt(tree)==txt(after),'other content')
check(pic.tag==WP+'inline' and not list(after.iter(WP+'wrapSquare')),'unexpected square')
check(c['before']['images'][0]['align']=='right' and align['after']['images']==c['before']['images'],'alignment')
print('XML',pic.tag,pic.find(WP+'extent').attrib,'cold',c['before']['images'])
for k in ['inline','square','topAndBottom']:
    check('w' in a['new-'+k]['result'],'insert controls')
check(align['after']['undo']==align['before']['undo']+1 and c['before']['undo']==a['control-text']['before']['undo']==1,'headless load baseline')
check((pic.find(WP+'extent').get('cx'),pic.find(WP+'extent').get('cy'))==('2524125','1257300'),'geometry changed')
for k,mode in [('inline','inline'),('square','square-left'),('topAndBottom','topBottom'),('behind','behind'),('inFront','front'),('tight','tight-left')]:
    q=a['new-'+k]['result']
    check(q==dict(w=265,h=133,wrap=mode,x=None if k=='inline' else 1080000),'new-image model '+k)
check('error' in a['new-through']['result'],'through')
try:wrap_delta(tree,after)
except ValueError as err:check(str(err)=='not front anchor','wrong rejection')
else:raise ValueError('inline accepted as square')
print('Controls only. No existing-image AI acceptance.')
