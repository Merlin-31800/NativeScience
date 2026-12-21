"""Independent fixed-fixture checks. No generator, product modules, network or external XML."""
import hashlib, json, posixpath, re, struct, zlib
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile, BadZipFile
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parent
W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PKG = '{http://schemas.openxmlformats.org/package/2006/relationships}'
CT = '{http://schemas.openxmlformats.org/package/2006/content-types}'
DRAW = '{http://schemas.openxmlformats.org/drawingml/2006/'
WP = DRAW+'wordprocessingDrawing}'
A = DRAW+'main}'

def check(ok, code):
    if not ok:
        raise ValueError(code)

def digest(raw):
    return hashlib.sha256(raw).hexdigest()

def get(folder, lock):
    table = json.loads((folder/'files.json').read_bytes())
    check(digest((folder/'files.json').read_bytes()) == lock,'lock')
    check(set(table)=={p.name for p in folder.glob('*.docx')},'inventory')
    docs = {}
    for key, meta in table.items():
        raw = (folder/key).read_bytes()
        check(meta=={'bytes':len(raw),'sha256':digest(raw)},'hash '+key)
        docs[key] = raw
    return docs

def unpack(raw):
    try:
        with ZipFile(BytesIO(raw)) as z:
            check(len(z.namelist()) == len(set(z.namelist())), 'duplicate')
            data = {}
            for info in z.infolist():
                item = z.read(info)
                check(len(item)==info.file_size and zlib.crc32(item)==info.CRC,'crc')
                data[info.filename] = item
    except BadZipFile as exc:
        raise ValueError('crc' if 'CRC' in str(exc) else 'zip') from exc
    x = {k:ET.fromstring(v) for k,v in data.items() if k.endswith(('.xml','.rels'))}
    return x,data

def values(e):
    return ''.join(t.text or '' for t in e.iter(W+'t'))

def one(e, path):
    items = e.findall(path)
    check(len(items)==1,'count '+path)
    return items[0]

def attr(e, path, name='val'):
    return one(e,path).attrib[W+name]

def structure(raw, rich=None):
    x,data = unpack(raw)
    kinds = {'document':'document.main','styles':'styles'}
    targets = {'styles':'word/styles.xml'}
    if rich:
        kinds.update(header1='header',footer1='footer',comments='comments',footnotes='footnotes')
        targets.update(header='word/header1.xml',footer='word/footer1.xml',
                       comments='word/comments.xml',footnotes='word/footnotes.xml',
                       image=rich['picture']['target'], hyperlink=rich['link']['target'])
    ct = x['[Content_Types].xml']
    check(ct.tag==CT+'Types','types')
    prefix = 'application/vnd.openxmlformats-officedocument.wordprocessingml.'
    check({i.get('PartName'):i.get('ContentType') for i in ct.findall(CT+'Override')} ==
          {'/word/'+k+'.xml':prefix+v+'+xml' for k,v in kinds.items()},'content types')
    check({i.get('Extension'):i.get('ContentType') for i in ct.findall(CT+'Default')}==
          {'xml':'application/xml','png':'image/png','rels':'application/vnd.openxmlformats-package.relationships+xml'},'defaults')
    check(set(data)=={'[Content_Types].xml','_rels/.rels','word/_rels/document.xml.rels',
                      *('word/'+k+'.xml' for k in kinds), *([rich['picture']['target']] if rich else [])},'parts')
    for name, expected, base in [('_rels/.rels',{'officeDocument':'word/document.xml'},''),
                                 ('word/_rels/document.xml.rels',targets,'word')]:
        ids, graph = {}, {}
        check(x[name].tag==PKG+'Relationships','relationship')
        for node in x[name]:
            kind = node.get('Type').removeprefix(R+'/')
            check(node.tag==PKG+'Relationship' and node.get('Id') not in ids and kind not in graph,'relationship')
            dst = node.get('Target')
            if kind=='hyperlink':
                check(node.get('TargetMode')=='External','relationship')
            else:
                dst = posixpath.normpath(posixpath.join(base,dst))
                check(dst in data and node.get('TargetMode','Internal')=='Internal','relationship')
            graph[kind], ids[node.get('Id')] = dst, kind
        check(graph==expected,'relationship')
    doc = x['word/document.xml']
    check(doc.tag==W+'document','document')
    body = one(doc,W+'body')
    for elem in doc.iter():
        for key,v in elem.attrib.items():
            if key.startswith('{'+R+'}'):
                check(v in ids,'relationship')
    styles = x['word/styles.xml']
    defaults = one(styles,W+'docDefaults/'+W+'rPrDefault/'+W+'rPr')
    fonts = one(defaults,W+'rFonts')
    actual = {'eastAsia':fonts.get(W+'eastAsia'),'ascii':fonts.get(W+'ascii'),'halfPoints':int(attr(defaults,W+'sz'))}
    check(actual==(rich['defaults'] if rich else {'eastAsia':'宋体','ascii':'Calibri','halfPoints':22})
          and fonts.get(W+'hAnsi')==actual['ascii'],'defaults')
    named = {i.get(W+'styleId'):i for i in styles.findall(W+'style')}
    check(set(named)=={'Heading1','Normal'} and named['Normal'].get(W+'default')=='1','styles')
    h = named['Heading1']
    check(attr(h,W+'basedOn')=='Normal' and attr(h,W+'pPr/'+W+'outlineLvl')=='0' and
          attr(h,W+'rPr/'+W+'sz')=='32' and h.find(W+'rPr/'+W+'b') is not None,'heading')
    sec = one(body,W+'sectPr')
    check((attr(sec,W+'pgSz','w'),attr(sec,W+'pgSz','h'))==('11906','16838'),'A4')
    paras = body.findall(W+'p')
    check([v.tag for v in body]==[W+'p']*len(paras)+([W+'tbl'] if rich else [])+[W+'sectPr'],'blocks')
    check([attr(p,W+'pPr/'+W+'pStyle') for p in paras]==
          (rich['paragraphStyles'] if rich else ['Normal']*len(paras)),'paragraph style')
    runs = []
    for p in paras:
        row = []
        for r in p.iter(W+'r'):
            t = values(r)
            if not t:
                check(rich and len(r)==1 and r[0].tag in (W+'drawing',W+'footnoteReference',W+'commentReference'),'empty run')
                continue
            check(len(r.findall(W+'t'))==1,'text')
            b = r.find(W+'rPr/'+W+'b')
            if b is not None:
                check(b.get(W+'val','1')=='1','bold')
            row.append({'b':t} if b is not None else t)
        runs.append(row)
    if rich:
        check(runs==rich['body'],'rich text')
        sides(x,data,body,ids,rich)
    return runs

def sides(x,data,body,ids,g):
    def ref(root, path, kind, key='id'):
        check(ids[one(root,path).attrib['{'+R+'}'+key]]==kind,'relationship')
    for kind in ['header','footer']:
        ref(body,W+'sectPr/'+W+kind+'Reference',kind)
        check(values(x['word/'+kind+'1.xml'])==g[kind],kind)
    c = g['comment']
    comment = one(x['word/comments.xml'],W+'comment')
    check((comment.get(W+'id'),comment.get(W+'author'),values(comment))==(c['id'],c['author'],c['text']),'comment')
    p = body.findall(W+'p')[1]
    a,b = [one(p,W+'commentRange'+k) for k in ('Start','End')]
    check(all(i.get(W+'id')==c['id'] for i in (a,b,one(p,'.//'+W+'commentReference'))),'comment id')
    check(''.join(map(values,list(p)[list(p).index(a)+1:list(p).index(b)]))==c['range'],'comment range')
    notes = {n.get(W+'id'):n for n in x['word/footnotes.xml']}
    f = g['footnote']
    check(set(notes)=={'-1','0',f['id']} and attr(p,'.//'+W+'footnoteReference','id')==f['id']
          and values(notes[f['id']])==f['text'],'note')
    one(notes[f['id']],'.//'+W+'footnoteRef')
    one(notes['-1'],'.//'+W+'separator')
    one(notes['0'],'.//'+W+'continuationSeparator')
    ref(p,W+'hyperlink','hyperlink')
    check(values(one(p,W+'hyperlink'))==g['link']['label'],'link')
    tab = one(body,W+'tbl')
    check([[values(cell) for cell in row.findall(W+'tc')] for row in tab.findall(W+'tr')]==g['table'],'table')
    cell = tab.find(W+'tr/'+W+'tc')
    check(attr(cell,'.//'+W+'bookmarkStart','name')==g['link']['bookmark']
          and attr(cell,'.//'+W+'bookmarkStart','id')==attr(cell,'.//'+W+'bookmarkEnd','id')
          and values(cell)==g['link']['bookmarkText'],'bookmark')
    img = g['picture']
    inline = one(body.findall(W+'p')[2],'.//'+WP+'inline')
    ref(inline,'.//'+A+'blip','image','embed')
    check(one(inline,WP+'docPr').get('name')==img['name'],'image name')
    for e in (one(inline,WP+'extent'),one(inline,'.//'+A+'xfrm/'+A+'ext')):
        check(e.attrib=={k:str(img[k]) for k in ('cx','cy')},'extent')
    raw = data[img['target']]
    check(raw[:8]==b'\x89PNG\r\n\x1a\n','png')
    i = 8
    chunks = {}
    while i<len(raw):
        size,k = struct.unpack_from('>I4s',raw,i)
        val = raw[i+8:i+8+size]
        check(zlib.crc32(k+val)==struct.unpack_from('>I',raw,i+8+size)[0],'png crc')
        chunks[k]=val
        i += size+12
    w,h = img['width'],img['height']
    check(list(chunks)==[b'IHDR',b'IDAT',b'IEND'] and struct.unpack('>IIBBBBB',chunks[b'IHDR'])==(w,h,8,2,0,0,0),'png header')
    check(zlib.decompress(chunks[b'IDAT'])==(b'\0'+bytes(img['leftRGB'])*(w//2)+bytes(img['rightRGB'])*(w//2))*h,'pixels')

def units(t):
    return len(t.encode('utf-16-le'))//2

def summarize(rows):
    texts, spans = [], []
    for i,row in enumerate(rows):
        text = ''
        for run in row:
            if isinstance(run,dict):
                spans.append([i,units(text),units(text+run['b'])])
                text += run['b']
            else:
                text += run
        texts.append(text)
    return texts,spans

def edit(runs,case):
    check(runs==case['before'],'source')
    texts,styles = summarize(runs)
    after,next_styles = summarize(case['after'])
    check(len(texts)==len(after)==case.get('paragraphBreaks',0)+1,'boundaries')
    check(styles==next_styles==case.get('boldBeforeAndAfter',[]),'bold spans')
    for scope in case['parts']:
        p = scope['p']
        left,old,right = (scope[k] for k in ('left','selected','right'))
        check(texts[p]==left+old+right and (units(left),units(left+old))==(scope['start'],scope['end']),'anchor')
        check(after[p]==left+scope['replace']+right,'post')
        if 'occurrences' in case:
            intervals = [[units(texts[p][:m.start()]),units(texts[p][:m.end()])]
                         for m in re.finditer(re.escape(old),texts[p])]
            check(intervals==case['occurrences'] and intervals[case['targetOrdinal']-1]==[scope['start'],scope['end']],'ordinal')
            check(all(t.count(case['preserve'][0])==len(case['preserve']) for t in (texts[p],after[p])),'units')

def post(runs,case):
    texts,bold = summarize(runs)
    expected,spans = summarize(case['after'])
    check(texts==expected,'target')
    check(bold==spans,'format')

def verify():
    edge = get(ROOT/'boundary','e44681cb98832be8dff3ed9ccf939b1e971f67777b75e854e1bb6726037c6dea')
    for n in [192,193]:
        rows = structure(edge[f'blocks-{n}.docx'])
        check(rows==[[f'段落 {j:03} | Block {j:03}'] for j in range(1,n+1)],'block index')
        print('PASS exact ordered paragraphs',n)
    gold = (ROOT/'golden.json').read_bytes()
    check(digest(gold)=='85ad8c1ca909b2b586cebde8bc03d84c86fafaaa1f1c91845bd689604938f06a','gold lock')
    g = json.loads(gold)
    files = get(ROOT/'shared','851b74a59429b8f293f14c3cf2720e6b801d49ad345c9f50097ad801dfa7ed6f')
    controls = get(ROOT/'expected','752f315a35c47649ca1e9dd5d8a11e49bfbf1ad802b278ae8a066fd7e32c9cca')
    for key,case in g['edits'].items():
        edit(structure(files[case['file']]),case)
        control = controls[key+'-after.docx']
        result = structure(control)
        post(result,case)
        check(result==case['after'],'post runs')
        before = unpack(files[case['file']])[1]
        after = unpack(control)[1]
        check(before.keys()==after.keys() and {k for k in before if before[k]!=after[k]}=={'word/document.xml'},'unexpected change')
        print('PASS anchor + styles',case['file'])
    structure(files[g['rich']['file']],g['rich'])
    print('PASS rich graph, styles, body, table, comments, notes, header/footer, hyperlink, PNG pixels')
    for name,t in g['versions'].items():
        check(structure(files[name])==[[t]],'version')
    a,b = files['base.docx'],files['external.docx']
    check(len(a)==len(b) and digest(a)!=digest(b),'version pair')
    print('PASS equal length distinct versions',len(a))
    for name,reason in g['negative'].items():
        try:
            rows = structure(files[name],g['rich'] if reason=='relationship' else None)
            if reason in ('target','format'):
                post(rows,g['edits']['repeat' if reason=='target' else 'cross'])
        except ValueError as exc:
            check(str(exc)==reason,'unexpected '+name+' '+str(exc))
            print('EXPECTED REJECTION',name,reason)
        else:
            raise ValueError('false pass '+name)
    parts = {}
    for name,raw in {**edge,**controls,**files}.items():
        if g['negative'].get(name) in ('crc','zip'):
            continue
        with ZipFile(BytesIO(raw)) as z:
            parts[name] = {i.filename: {'crc32':format(i.CRC,'08x'),'sha256':digest(z.read(i))}
                           for i in z.infolist()}
    return parts

if __name__=='__main__':
    verified = verify()
    raw = (ROOT/'parts.json').read_bytes()
    check(digest(raw)=='39c75e7a9c5bb423d6c449e227dd8769f5cd458f9cf7f85a917b1fbdf885ce9f','part lock')
    saved = json.loads(raw)
    check(verified==saved,'part inventory')
    print('PASS part inventory',len(verified),'readable ZIPs')
