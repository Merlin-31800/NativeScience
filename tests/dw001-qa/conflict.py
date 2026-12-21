"""Offline rehearsal. Never accepts a destination path. --pause is for a future isolated test."""
import os, sys, json, hashlib, uuid
from pathlib import Path

def check(ok):
    if not ok:
        raise ValueError('unsafe target, external interference or invariant mismatch')

def sha(raw):
    return hashlib.sha256(raw).hexdigest()

def snapshot(path):
    meta = path.stat()
    return dict(bytes=meta.st_size,mtime_ns=meta.st_mtime_ns,sha256=sha(path.read_bytes()))

def main():
    root = Path(__file__).resolve().parent
    a,b = [(root/'shared'/name).read_bytes() for name in ['base.docx','external.docx']]
    check(sys.argv[1:] in ([],['--pause']))
    check(len(a)==len(b)==3137)
    check(sha(a)=='e2d96768377746dc48f1da51f4c47f5258e895d70e3ba7c35c79165c02556e11')
    check(sha(b)=='b53c90a595bb2974caa092536ced6466c01c58d83329154f4c1fb175abb07290')
    temp = root.parents[1]/'.tmp'
    check(temp.resolve()==temp)
    folder = temp/('dw001-qa-'+uuid.uuid4().hex)
    folder.mkdir(exist_ok=False)
    path = folder/'working.docx'
    with path.open('xb') as out:
        out.write(a)
    stamp = 1735689600123456700
    os.utime(path,ns=(stamp,stamp))
    before = snapshot(path)
    check(before['sha256']==sha(a) and before['bytes']==len(a))
    print('Isolated copy:',folder.relative_to(temp.parent)/path.name,flush=True)
    if '--pause' in sys.argv:
        check(input('After opening only this copy, type SWAP to simulate external edit: ')=='SWAP')
    check(path.resolve()==path and path.stat().st_nlink==1 and snapshot(path)==before)
    with path.open('r+b') as out:
        check(os.fstat(out.fileno()).st_nlink==1 and out.read()==a)
        out.seek(0)
        check(out.write(b)==len(b))
        out.flush()
        os.fsync(out.fileno())
    os.utime(path,ns=(stamp,before['mtime_ns']))
    after = snapshot(path)
    check(after==dict(before,sha256=sha(b)))
    record = {'path':path.name,'before':before,'after':after}
    with (folder/'pair.json').open('x',encoding='utf-8') as out:
        json.dump(record,out,indent=2)
    print(json.dumps(record))
    print('PASS same path/size/mtime_ns, new SHA256')

if __name__=='__main__':
    main()
