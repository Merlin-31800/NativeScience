"""Independently check PAIR13's save failure retry, close guard, XML and cold open."""
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from verify import D, E, ROOT, W, check, eq, sha, tables, unchanged, unpack


def read(path):
    return json.loads(path.read_bytes())


def check_xml(original, result):
    before, after = map(unpack, (original, result))
    unchanged(before, after)
    old, new = (E.fromstring(parts[D]) for parts in (before, after))
    tables(old, False)
    table = new.find(W + 'body')[0]

    def edges(node, expected, keys):
        check(node is not None and len(node) == len(keys), 'edges missing')
        for key in keys:
            want = {W+'val': 'nil'}
            if key in expected:
                want = {W+'val': 'single', W+'sz': str(expected[key]), W+'color': '000000'}
            check(node.find(W+key).attrib == want, key + ' border')

    keys = ['top', 'bottom', 'left', 'right']
    edges(table.find('.//'+W+'tblBorders'), {'top': 12, 'bottom': 12}, keys+['insideH','insideV'])
    for i, row in enumerate(table.findall(W+'tr')):
        for cell in row.findall(W+'tc'):
            edges(cell.find('.//'+W+'tcBorders'), [{'top':12}, {'bottom':6}, {}, {'bottom':12}][i], keys)
    for tree in (old, new):
        for parent in tree.find(W+'body')[0].iter():
            for node in list(parent):
                if node.tag in (W+'tblBorders', W+'tcBorders'):
                    parent.remove(node)
    check(eq(old) == eq(new), 'non-border XML drift or neighboring table changed')


def semantics(node):
    if isinstance(node, list):
        return list(map(semantics, node))
    if isinstance(node, dict):
        # The importer snapshots the new source XML on reopen.
        return {k: semantics(v) for k,v in node.items() if k not in ('rawTcPr','originalStructure')}
    return node


def verify(run, cold):
    check(re.fullmatch(r'[\w-]{6}', run) and re.fullmatch(r'[a-f0-9]{10}', cold), 'invalid run')
    tmp = ROOT.parents[3]/'.tmp'
    a = tmp/('dw001-qa-p13-'+run)
    b = tmp/('dw001-qa-p13cold-'+cold)
    for root in (a,b):
        check(read(root/'checked.json')['exitCode'] == 0, 'harness incomplete')
        log = (root/'native.log').read_text()
        check('visible=0 foreground=0 tcp=0 udp=0 exit=0' in log and 'remainingBeforeJobClose=0' in log, 'isolation')
    initial = (ROOT/'adjacent.docx').read_bytes()
    saved = (a/'workspace/adjacent.docx').read_bytes()
    check(initial != saved == (b/'workspace/adjacent.docx').read_bytes(), 'cold input')
    check(read(b/'origin.json')['id'] == run, 'wrong pair')
    check_xml(initial, saved)
    r = read(a/'pass.json')
    check(r.get('shown') or r.get('blocked'), 'unguarded close')
    stages = {s['k']: s for s in r['trace']}
    original, edited = stages['selected']['doc'], stages['end']['doc']
    check(original != edited, 'no edit')
    for key in ['selected','end','Z','Y','beforeS','closed','failure','saved','savedZ','savedY']:
        stage = stages[key]
        modified = key not in ('selected','Z','savedZ')
        on_disk = key.startswith('saved')
        check(stage['doc'] == (edited if modified else original), key+' document')
        check(stage['dirty'] == (modified != on_disk), key+' dirty')
        check(stage['undo'] == modified and stage['redo'] == (key in ('Z','savedZ')), key+' history')
        check(stage['hash'] == sha(saved if on_disk else initial), key+' disk')
    main = [json.loads(s) for s in (a/'main.jsonl').read_bytes().splitlines()]
    writes = [s for s in main if s.get('event')=='ipc' and s.get('channel')=='docs:writing:save']
    check([s['ok'] for s in writes] == [False, True] and writes[0]['code']=='NO_SPACE', 'retry')
    check(sum(s.get('op')=='tx-commit' for s in main) == 1, 'expected one commit')
    reopened = read(b/'pass.json')['cold']
    check(reopened['editable'] and not any(reopened[k] for k in ('dirty','undo','redo')), 'new session')
    check(reopened['hash'] == sha(saved) and semantics(reopened['doc']) == semantics(edited), 'reopened content')
    print('PASS', run, cold, 'dialog' if r.get('shown') else 'blocked', sha(saved))


if __name__ == '__main__':
    verify(*sys.argv[1:])
