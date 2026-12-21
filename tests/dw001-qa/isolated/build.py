"""Build only manifest-pinned source inputs. Never read the active source or run the app."""
import os,sys,json,hashlib,subprocess,datetime
from pathlib import Path
P=Path(__file__).resolve().parents[3]
base=P/'.tmp/dw001-base-b5188c3012'
def sha(f):return hashlib.sha256(f.read_bytes()).hexdigest()
def check(ok,name):
    if not ok: raise ValueError(name)
def group(m):
    return hashlib.sha256(''.join(f'{m[n]}  {n}\n' for n in sorted(m)).encode()).hexdigest()
def save(name,obj):
    with (q/name).open('x',encoding='utf-8') as out: json.dump(obj,out,indent=1)
def run():
    manifest=base/'manifest.json'
    check(sha(manifest)=='bee796c95cdddbc6f5b1ba157d129b42a8d55ec93b37795fe93a5a67c2ed2900','manifest')
    m=json.loads(manifest.read_bytes())
    check(len(m)==1774,'count')
    orig=base/'original'
    check({f.relative_to(orig).as_posix() for f in orig.rglob('*') if f.is_file()}==set(m),'files')
    inputs={}
    times={}
    for n,r in m.items():
        f=orig/n
        check(f.is_relative_to(orig) and f.resolve()==f and f.stat().st_nlink==1,n)
        check((sha(f),f.stat().st_size)==(r['sha256'],r['size']),n)
        if f.stat().st_mtime_ns!=r['mtime_ns']: times[n]=[r['mtime_ns'],f.stat().st_mtime_ns]
        if n.startswith('src/') or n in ('electron.vite.config.ts','postcss.config.js','tailwind.config.js','package.json','tsconfig.json','tsconfig.node.json','tsconfig.web.json'):
            inputs[n]=r['sha256']
    for prefix,expected in [('','a723c046e43919b81e0fafaed1e70ca55f5b772d91386ac243bac38ef21879a3'),('src/','f376409bf5e81addc552ba664a6715c9e367c37fed3fcf60db38c373d92e75f5'),('out/','8cdb08ccb59909ac53a55e5f26d86d966df674f7c966fab3d3509f3394df7238')]:
        check(group({n:r['sha256'] for n,r in m.items() if n.startswith(prefix)})==expected,prefix)
    print('PASS 1774 originals + groups',len(inputs),flush=True)
    save('source-vs-copy-mtime.json',times)
    work=q/'base'
    for n,h in inputs.items():
        dst=work/n
        dst.parent.mkdir(parents=True,exist_ok=True)
        dst.write_bytes((orig/n).read_bytes())
        ns=m[n]['mtime_ns']
        os.utime(dst,ns=(ns,ns))
        check(sha(dst)==h and dst.stat().st_mtime_ns==ns,n)
    save('inputs.json',inputs)
    mods=P/'node_modules'
    exe=mods/'electron/dist/electron.exe'
    check(sha(exe)=='d6001225dce0df502929ab1ed85c5a9a24ce3e4ac86f6d2d7e4c9e55e5d146d3','electron')
    env={k:os.environ[k] for k in ['SystemRoot','SystemDrive','WINDIR']}
    tmp=q/'buildenv'
    tmp.mkdir()
    env.update({k:str(tmp) for k in 'HOME USERPROFILE APPDATA LOCALAPPDATA TMP TEMP TMPDIR XDG_CACHE_HOME'.split()})
    env.update(PATH=env['SystemRoot']+'\\System32',ELECTRON_RUN_AS_NODE='1',npm_config_offline='true')
    def call(args):
        return subprocess.run([exe,*args],env=env,cwd=work,creationflags=subprocess.CREATE_NO_WINDOW,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=180)
    deps={n:json.loads((mods/n/'package.json').read_bytes())['version'] for n in ('electron','electron-vite','esbuild','vite','react','@vitejs/plugin-react','@tiptap/core','jszip','jsdom','rollup')}
    save('tools.json',dict(exe=sha(exe),deps=deps,versions=json.loads(call(['-p','JSON.stringify(process.versions)']).stdout),at=datetime.datetime.now().isoformat()))
    res=call([mods/'electron-vite/bin/electron-vite.js','build'])
    (q/'build.log').write_bytes(res.stdout)
    check(res.returncode==0,'build')
    check(all(sha(work/n)==h for n,h in inputs.items()),'mutated inputs')
    out=work/'out'
    files={str(f.relative_to(out)):sha(f) for f in sorted(out.rglob('*')) if f.is_file()}
    save('seal.json',files)
    old={str(Path(n[4:])):r['sha256'] for n,r in m.items() if n.startswith('out/')}
    save('delta.json',{n:[old.get(n),files.get(n)] for n in sorted(old.keys()|files.keys()) if old.get(n)!=files.get(n)})
    print(len(files),sha(q/'seal.json'),deps)
if __name__=='__main__':
    import re
    check(re.fullmatch('dw001-qa-[a-z0-9-]+',sys.argv[1]),'new QA name')
    q=P/'.tmp'/sys.argv[1]
    check(q.resolve()==q,'reparse')
    q.mkdir()
    run()
