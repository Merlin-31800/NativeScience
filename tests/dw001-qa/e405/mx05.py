"""Append the MX05 verification plan without altering any published or e405 record."""
from pathlib import Path
import sys,csv
sys.path.insert(0,str(Path(__file__).resolve().parent))
from matrix import *
CASES=[
('correct','写作请求 S1/R1 绑定正确且传输号不同，分派到目标一次'),
('transport','更换独立传输标识，第二个合法请求 S2/R2 不误拒，响应按传输号匹配'),
('wrongSession','S2 携带 S1/R1 的写作载荷'),
('missingCall','省略外层 toolCallId'),
('wrongRequest','同会话外层 R1、载荷 R2'),
('badCancel','取消的外层调用号与内层不一致'),
('crossCancel','会话 S2 取消 S1/R1，内外会话均为 S2'),
('correctCancel','S1/R1 取消仅触达第一个在途请求，S2/R2 继续'),
('lateCancel','S1/R1 已完成后再次取消，不能影响 S2/R2'),
('queue','同路径两个正常非写作调用顺序执行，队列最终清空'),
('nonWriting','无写作字段的普通读取仍按原协议完成')]
def extend():
    rows,old=inventory()
    name='写入边界-复核版-MX05.tsv'
    path=D/name
    assert h(path)=='c9f90b3a4f37cf951ea930c4b2853a8cd3e351c68fafaa90f74c41cf15a8ea48'
    oldLines=read(D/'写入边界-复核版.tsv').splitlines()
    lines=read(path).splitlines()
    assert lines[:-1]==oldLines and len(lines)==145
    extra=lines[-1].split('\t')
    assert extra[0]=='MX' and extra[2]=='src/main/host/AgentHostClient.ts'
    assert extra[6]==j(ROOT/'.tmp/dw001-base-b5188c3012/manifest.json')[extra[2]]['sha256']
    m=matrix(rows)
    f=ROOT/'.tmp/dw001-qa-e405-12c507e0/matrix.json'
    assert h(f)=='1ed94f7dc62cbde714e838aaaf2ff27eccea1c70d500a40c1c6501aa4a73e87e' and j(f)==m
    m['artifacts']={**PUB,name:h(path)}
    m['schema']='DW-001/e421/1'
    for row in m['cases']:
        if row['id'] in ('QA-05','AI-24'):
            row['MX05']=[dict(case=k,scenario=s,result='缺证',receiver=None,queue=None,dispatch=None,writes=None,fallback=None,evidence=None) for k,s in CASES]
    assert len(m['cases'])==1040 and sum('MX05' in c for c in m['cases'])==2
    print('MX05 only +1',extra[2],extra[6],file(extra[2]))
    return m,versions(old+[extra])
if __name__=='__main__':
    m,v=extend()
    if len(sys.argv)>1:
        assert re.fullmatch('dw001-qa-[a-z0-9-]+',sys.argv[1])
        out=ROOT/'.tmp'/sys.argv[1]
        assert out.resolve()==out
        out.mkdir()
        save(out/'matrix.json',m);save(out/'versions.json',v)
        print('matrix',h(out/'matrix.json'),'versions',h(out/'versions.json'))
    print('observed',[(k,b['count'],b['observed'][:10],len(b['drift'])) for k,b in v['boundary'].items()])
    print('drift',list(v['reviewDelta']))
