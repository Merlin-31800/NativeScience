"""Only new synthetic inputs. Never mutate an old fixture or derive expected output via product."""
import sys,pathlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
from gates import *
from fontsize import src,model
test=qa/'e405/inputs-v2'
story=tmp/'dw001-wr-4c45c32d/story.docx'
multi=tmp/'dw001-engine-2a338b0e/multi.docx'
size=src/'size.docx'
three=test/'scope.docx'
edits=test/'edits.docx'
def make():
 test.mkdir()
 for name,body in [(three,'<w:p><w:r><w:t>首块独占甲</w:t></w:r></w:p><w:p><w:pPr><w:sectPr><w:type w:val="nextPage"/></w:sectPr></w:pPr><w:r><w:rPr><w:i/><w:sz w:val="26"/></w:rPr><w:t>中块限定乙</w:t></w:r></w:p><w:p><w:r><w:t>尾块独占丙</w:t></w:r></w:p>'),
 (edits,'<w:p><w:ins w:author="甲" w:id="41"><w:r><w:t>A</w:t></w:r></w:ins><w:del w:author="乙" w:id="42"><w:r><w:delText>B</w:delText></w:r></w:del></w:p>')]:
  a=package(R)[0];s=a[DOC].decode()
  a[DOC]=(s[:s.index('<w:p>')]+body+s[s.index('<w:sectPr>'):]).encode()
  with name.open('xb') as f:f.write(pack(a))
def inspect(f):
 a,x,g=package(f);d=x[DOC];body=d.find(W+'body')
 rows=[(k,z.tag[len(W):],z.get(W+'author'),z.get(W+'id'),''.join(z.itertext())) for k,e in x.items() for z in e.iter() if z.tag in [W+q for q in ('ins','del','rPrChange','pPrChange')]]
 return dict(file=f.relative_to(tmp.parent).as_posix(),sha256=sha(f),paragraphs=[''.join(p.itertext()) for p in body.findall(W+'p')],sections=len(list(d.iter(W+'sectPr'))),revisions=rows)
def validate():
 db={f.name:inspect(f) for f in (three,edits,R,size,story,multi,C)}
 s=db['scope.docx'];assert s['paragraphs']==['首块独占甲','中块限定乙','尾块独占丙'] and s['sections']==2
 p=package(three)[1][DOC].find(W+'body')[1]
 assert p.find('.//'+W+'i') is not None and p.find('.//'+W+'sz').get(W+'val')=='26' and p.find('.//'+W+'sectPr') is not None
 assert db['edits.docx']['revisions']==[(DOC,'ins','甲','41','A'),(DOC,'del','乙','42','B')]
 assert db['story.docx']['revisions']==[(DOC,'ins','甲','1','正文插入'),('word/header1.xml','ins','乙','2','页眉插入')]
 a,x,g=package(story);ref=one(x[DOC],'.//'+W+'headerReference')
 assert g[DOC,ref.get(REL+'id')]==('header','word/header1.xml')
 assert len(db['multi.docx']['revisions'])==15
 assert len([r for r in db['multi.docx']['revisions'] if r[0]=='word/header1.xml'])==2
 for f in (size,R):
  it=db[f.name]
  assert it['paragraphs']==['甲组：反应时间为 24 ms。乙组：反应时间为 24 ms。（复测）'] and it['sections']==1
  assert [m.start() for m in re.finditer('反应时间为 24 ms。',it['paragraphs'][0])]==[3,18]
 x=package(R)[1];styles=x['word/styles.xml']
 assert one(x[DOC],'.//'+W+'pStyle').get(W+'val')=='Normal'
 normal,=[z for z in styles if z.get(W+'styleId')=='Normal']
 assert all(z.find('.//'+W+'b') is None for z in (normal,x[DOC],styles.find(W+'docDefaults')))
 m=model(size);assert len(m)==34 and all(z[1]=='28' for z in m)
 assert [i for i,v in enumerate(m) if v[3]]==[8,9,10,11,23,24,25,26]
 assert all(v[4] for v in m[18:23]) and all(v[5]=='CC0022' for v in m[23:27])
 return db
if __name__=='__main__':
 if sys.argv[1:]==['--create-missing']:make()
 print(json.dumps(validate(),ensure_ascii=False,indent=2))
