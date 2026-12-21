"""Explicit post-edit controls, separate from inputs. Never run a text-replacement algorithm."""
from pathlib import Path
from runpy import run_path

mk = run_path(str(Path(__file__).with_name('make.py')))
p,r = mk['para'],mk['run']
mk['write_set'](mk['ROOT']/'expected',{
    'repeat-after.docx':mk['package'](p(r('甲组：反应时间为 24 ms。乙组：耗时 24 ms。（复测）'))),
    'cross-after.docx':mk['package'](p(r('观察：Control 组保持')+r('平稳',True))+p(r('差别',True)+r('可复现。保留尾注'))),
})
