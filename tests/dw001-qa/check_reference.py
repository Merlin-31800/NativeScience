"""Read only the 17 pinned files supplied by research. This does not verify upstream execution."""
from pathlib import Path
from hashlib import sha256

folder = Path(__file__).resolve().parents[2]/'.tmp/dw001-upstream-0688a850'
manifest = (folder/'first.sha256').read_bytes()
if sha256(manifest).hexdigest() != 'f319068d97aa190deedfc71ed67cbcc9c49cb2a218ecafe71765dcb62df9681f':
    raise ValueError('unexpected reference manifest')
seen = set()
source = folder/'source'
for entry in manifest.decode().splitlines():
    expected,name = entry.split('  ',1)
    path = source/name
    if name in seen or path.resolve()!=path or not path.is_relative_to(source) or 'ee' in path.parts:
        raise ValueError('invalid reference path')
    seen.add(name)
    if sha256(path.read_bytes()).hexdigest()!=expected:
        raise ValueError(name)
if len(seen)!=17:
    raise ValueError('incomplete reference')
print('PASS reference sources 17/17 SHA256 vs first.sha256')
phased = 'apps/docs/src/renderer/phased-content.ts'
sha = 'df3f8a8659498b4a7a2d2cd01e53ce8d83871ebc43091745cc2945932cc32dbd'
if (source/phased).resolve()!=source/phased or sha256((source/phased).read_bytes()).hexdigest()!=sha:
    raise ValueError(phased)
if sha+'  '+phased not in (folder/'source.sha256').read_text(encoding='utf-8').splitlines():
    raise ValueError('phased source manifest')
print('PASS extra phased-content.ts vs source.sha256')
