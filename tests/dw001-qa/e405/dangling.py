"""Single fault in a fresh test input. All text, run formatting and other parts are original."""
import sys,pathlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from gates import *
original=qa/'layout/inputs/format.docx'
assert sha(original)=='45330dd2c660528254bdf29460172bdc8f6affa93eed41db37afa80f9cfccbdf'
data,x,_=package(original)
old=b'<w:pStyle w:val="QTitle"/>'
new=b'<w:pStyle w:val="DanglingSynthetic"/>'
assert b'DanglingSynthetic'not in data['word/styles.xml']
start=data[DOC].index(old,data[DOC].index(old)+len(old))
data[DOC]=data[DOC][:start]+data[DOC][start:].replace(old,new,1)
dest=tmp/'dw001-qa-dangling-6368b3fb9b60'/'format.docx'
if not dest.exists():
 dest.parent.mkdir()
 with dest.open('xb')as f:f.write(pack(data))
actual,doc,_=package(dest)
assert actual==data and doc[DOC].find(W+'body')[1].find('.//'+W+'pStyle').get(W+'val')=='DanglingSynthetic'
print(sha(dest))
