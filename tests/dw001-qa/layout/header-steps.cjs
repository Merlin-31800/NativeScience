  const capture=async label=>{
    await sleep(650)
    const z=await js(`(()=>{
      const t=document.querySelector('.ProseMirror table'),ed=__aidocs.editor
      const rows=[...t.tBodies[0].rows], box=n=>{const b=n.getBoundingClientRect();return [b.left,b.top,b.width,b.height]}
      const vals=rows.map(n=>({cls:n.className,box:box(n),content:n.textContent,editable:n.isContentEditable,cells:[...n.cells].map(x=>[x.textContent,x.colSpan,x.rowSpan,box(x)])}))
      const buttons=[...document.querySelectorAll('button,[role="tab"]')].filter(el=>el.getClientRects().length&&/重复标题行|表格布局|Table Layout|Repeat Header Rows/.test(el.innerText)).map(el=>[el.innerText,el.disabled,el.getAttribute('aria-pressed'),box(el)])
      return {rows:vals,tools:buttons,selected:[ed.state.selection.from,ed.state.selection.to],flags:ed.state.doc.child(0).content.content.map(n=>n.attrs.repeatHeader)}
    })()`)
    Object.assign(z,await state(),{label,hash:sha(fs.readFileSync(file('wrap')))})
    rec.steps.push(z);await shot(label)
    return z
  }
  const txt=s=>'[...document.querySelectorAll("button,[role=tab]")].find(n=>n.getClientRects().length&&n.innerText.trim()==='+JSON.stringify(s)+')'
  const cell=n=>'document.querySelector(".ProseMirror table").tBodies[0].rows['+n+'].cells[0]'
  const start=await capture('start')
  if(!rec.cold){
   await mouse(cell(2))
   await capture('body')
   await mouse(txt('表格布局'))
   const expose=async()=>{
    for(let i=0;i<5;i++){
     const x=await js('('+txt('重复标题行')+').getBoundingClientRect().right')
     if(x<width-28)return
     await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseWheel',x:750,y:77,deltaX:550,deltaY:0})
     await sleep(270)
    }
   }
   await expose()
   const disabled=await capture('disabled')
   await mouse(cell(0))
   if(!await js('!!('+txt('重复标题行')+')'))await mouse(txt('表格布局'))
   await expose()
   await capture('header')
   await mouse(txt('重复标题行'))
   const on=await capture('on')
   assert(on.dirty)
   await sleep(2250)
   await capture('settled')
   await js("document.querySelector('.ProseMirror table').tBodies[0].rows[30].scrollIntoView({block:'center'})")
   await capture('beforeSavePage2')
   await js("document.querySelector('.ProseMirror table').tBodies[0].rows[0].scrollIntoView({block:'center'})")
   await sleep(400)
   await key('Z');await capture('undo')
   await sleep(1800);await capture('undoSettled')
   await key('Y');await capture('redo')
   await sleep(1800);await capture('redoSettled')
   assert(await click('.qa-btn'))
   await settle()
   await capture('saved')
  }
  await js(`(()=>{const r=document.querySelector('.ProseMirror table tr.page-repeat-header')??document.querySelector('.ProseMirror table').tBodies[0].rows[42];r.scrollIntoView({block:'center'})})()`)
  await capture('page2')
