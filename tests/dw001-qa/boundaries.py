"""Store exactly N top-level paragraphs, then a sectPr. No implied empty paragraph."""
from pathlib import Path
from runpy import run_path
mk = run_path(str(Path(__file__).with_name('make.py')))
items = {}
for size in (192,193):
    rows = [mk['para'](mk['run']('段落 %03d | Block %03d' % (i,i))) for i in range(1,size+1)]
    items[f'blocks-{size}.docx'] = mk['package'](''.join(rows))
mk['write_set'](mk['ROOT']/'boundary',items)
