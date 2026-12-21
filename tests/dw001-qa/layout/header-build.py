from pathlib import Path
d=Path(__file__).resolve().parent
ps=(d/'wrap7.ps1').read_text(encoding='utf-8-sig').replace('wrap7','header7').replace('inputs\\wrap.docx','long.docx').replace('5f8e3ef653350c63288152e488f17ffcd819940b7f845629be5057027d8dd013','08a95db364584b7eca5133b7bb60f409d2fa8cf6a99684cf5d02cf448191651b')
js=(d/'wrap7.cjs').read_text(encoding='utf8')
mouse=js[js.index('  const mouse=async'):js.index('  if(rec.cold)')].replace("inspect('blocked')","capture('blocked')")
js=js[:js.index('  const imageSel=')]+mouse+(d/'header-steps.cjs').read_text(encoding='utf8')+js[js.rindex(' }finally{'):]
(d/'header7.ps1').write_text(ps,encoding='utf-8-sig')
(d/'header7.cjs').write_text(js,encoding='utf8')
