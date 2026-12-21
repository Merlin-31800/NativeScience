"""Read-only. Validate QA A screenshots, observed loaded assets, editor states and source documents."""
from pathlib import Path
from zipfile import ZipFile
from xml.etree import ElementTree as ET
import hashlib,json,struct,sys,re
assert __debug__
qa=Path(__file__).resolve().parents[1]
tmp=qa.parents[1]/'.tmp'
def sha(f):return hashlib.sha256(f.read_bytes()).hexdigest()
def j(f):return json.loads(f.read_bytes())
def text(name):
    f=qa/('boundary' if name.startswith('blocks') else 'shared')/(name+'.docx')
    with ZipFile(f) as z:
        assert not z.testzip()
        doc=ET.fromstring(z.read('word/document.xml'))
        return '\n\n'.join(''.join(t.text or '' for t in p.iterfind('.//{*}t')) for p in doc.findall('{*}body/{*}p'))
def check(token):
    assert re.fullmatch('dw001-qa-a-[0-9a-f]{10}',token)
    root,=list((tmp/token).glob('r*/result.json'))
    r=j(root)
    d=root.parent
    native=(d/'native.log').read_text()
    assert 'visible=0 foreground=0 tcp=0 udp=0 exit=0' in native and 'remainingBeforeJobClose=0' in native and 'desktopClosed=True' in native
    assert not r['errors'] and not r['fixture']['errors'] and j(d/'checked.json')['exitCode']==0
    for n,obj in j(d/'inputs.json').items():
        assert sha(d/n)==obj['sha'].lower(),n
    assert r['assets']['entry.js']=='5aa07c7ab1259f2ebf311eb3a7199b559bfb2696844e12a6a6a5a5c0ad6f858c'
    assert r['assets']['entry.css']=='6c33a01e549274de07f889d6549a6ba112ee21b6686cec28456c35bcb314e01d'
    for n,h in r['assets'].items():assert sha(d/'build/ui'/n)==h,n
    for item in r['loads']:
        n=item['name']
        assert item['sha']==sha(qa/('boundary' if n.startswith('blocks') else 'shared')/(n+'.docx'))
    for n,x in r['shots'].items():
        f=d/(n+'.png')
        assert x['sha']==sha(f) and struct.unpack('>II',f.read_bytes()[16:24])==(r['width'],r['height'])
        assert x['stable'] or n=='Jfirst'
        assert x['s']['view']==[r['width'],r['height'],1,'zh-CN',False]
    s={k:v['s'] for k,v in r['shots'].items()}
    before=text('repeat')
    for n in ['R','view','attempt','forward','reverse','forwardQueue','reverseQueue']:
        assert s[n]['text']==before and not s[n]['dirty'] and s[n]['editable']==(n not in ('view','attempt')),n
    for k,x in [('forward',[19,31]),('reverse',[31,19])]:
        assert s[k]['selection']==x and s[k]['selected']==before[18:30]
        a=s[k+'Queue']['anchors']
        assert a[0][0]==19 and a[-1][1]==31 and all(b[1]==c[0] for b,c in zip(a,a[1:])) and ''.join(v for _,_,v in a)==before[18:30]
    assert not s['clear']['anchors'] and not s['H']['anchors']
    assert r['late']=='dirty' and s['retained']['text']==s['pending']['text']==before+'合成迟到'
    assert s['retained']['dirty'] and s['retained']['file']=='repeat.docx'
    assert r['timeline'][0][1:4]==[64,False,False]
    for n,count in [('H',192),('Jend',193)]:
        assert s[n]['blocks']==count and s[n]['text']==text('blocks-'+str(count)) and s[n]['editable'] and not s[n]['dirty']
    print('OK',d.name,sha(root),len(r['shots']),s['R']['paper'],len(r['assets']))
for token in sys.argv[1:] or ['dw001-qa-a-8670ca0729','dw001-qa-a-f5a5385741']:check(token)
