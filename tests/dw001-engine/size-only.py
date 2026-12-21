"""Independent strict comparison on synthetic copies. Run from the project root."""
from pathlib import Path
import hashlib
import json
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

root = Path(sys.argv[1]).resolve()
label = sys.argv[2]
assert root.parent == Path('.tmp').resolve() and root.name.startswith('dw001-engine-')
assert re.fullmatch('[a-zA-Z0-9_-]+', label)
part = 'word/document.xml'
w = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
title = '方法 Method 24'
size = '<w:sz w:val="30"/>'
twin = '<w:szCs w:val="26"/>'
space = ' xml:space="preserve"'


def run(properties, text=title, attr=''):
    return f'<w:r><w:rPr>{properties}</w:rPr><w:t{attr}>{text}</w:t></w:r>'


original = run(size)
variants = {
    'format': original,
    'both': run('<w:b/>' + size + twin),
    'spaces': run(size, '  方法 &amp; Method 24  ', space),
    'two': run(size, '甲') + run('<w:i/>' + size + twin, '乙'),
    'complex': run(size, '方法 عربى Method'),
    'rtl': run(size + twin + '<w:rtl/>', 'שלום'),
    'combined': original,
}


def sha(b):
    return hashlib.sha256(b).hexdigest()


def unpack(p):
    with zipfile.ZipFile(p) as z:
        assert z.testzip() is None and len(set(z.namelist())) == len(z.namelist())
        content = {k: z.read(k) for k in z.namelist()}
    for k, b in content.items():
        if k.endswith(('.xml', '.rels')):
            ET.fromstring(b)
    return content


if label == 'prepare':
    data = Path('tests/dw001-qa/layout/inputs/format.docx').read_bytes()
    assert sha(data) == '45330dd2c660528254bdf29460172bdc8f6affa93eed41db37afa80f9cfccbdf'
    dst = root / 'sizes'
    dst.mkdir()
    (dst / 'format.docx').write_bytes(data)
    src = unpack(dst / 'format.docx')
    assert src[part].count(original.encode()) == 1
    for name, variant in variants.items():
        if name == 'format':
            continue
        with zipfile.ZipFile(dst / (name + '.docx'), 'x', zipfile.ZIP_DEFLATED) as z:
            for k, b in src.items():
                z.writestr(k, b.replace(original.encode(), variant.encode()) if k == part else b)
    sys.exit()

out = root / label
report = {}
for name, variant in variants.items():
    src = unpack(root / 'sizes' / (name + '.docx'))
    saved = unpack(out / (name + '.docx'))
    assert src.keys() == saved.keys()
    assert [k for k in src if src[k] != saved[k]] == [part]
    xml = saved[part]
    old = ET.fromstring(src[part]).find(w+'body')
    new = ET.fromstring(xml).find(w+'body')
    assert len(old) == len(new)
    assert all(ET.tostring(a) == ET.tostring(b) for i, (a, b) in enumerate(zip(old, new)) if i != 1)
    assert list(old[1].itertext()) == list(new[1].itertext())
    assert len(new[1].findall(w+'r')) == len(old[1].findall(w+'r'))
    for r in new[1].findall(w+'r'):
        props = r.find(w+'rPr')
        assert props.find(w+'sz').get(w+'val') == '32'
        if name in ('complex', 'rtl'):
            assert props.find(w+'szCs').get(w+'val') == '32'
        if name == 'rtl':
            assert props.find(w+'rtl') is not None
        if name == 'combined':
            assert props.find(w+'color').get(w+'val').upper() == '224466'
    strict = name in ('format', 'both', 'spaces', 'two')
    expected = variant.replace('w:val="30"', 'w:val="32"').replace('w:val="26"', 'w:val="32"')
    exact = src[part].replace(variant.encode(), expected.encode()) == xml
    report[name] = dict(strict=strict, exact=exact, xml=sha(xml), partsChanged=[part],
                        target=ET.tostring(new[1], encoding='unicode'))
    print(name, ('PASS exact' if exact else 'FAIL exact') if strict else 'PASS text and properties')
(out / 'oracle.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), 'utf8')
assert all(not v['strict'] or v['exact'] for v in report.values()), 'strict size-only XML difference'
