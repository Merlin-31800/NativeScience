fs.copyFileSync(path.join(here,'wrap.docx'),file('wrap'))
  rec.open=await open('wrap')
  assert.equal(rec.open,'ready')
  await sleep(700)
  rec.cold=process.env.QA_COLD==='1'
  const imageSel='.ProseMirror img'
  const inspect=async label=>{
   await sleep(250)
   const x=await js(`(()=>{
    const rect=r=>[r.x,r.y,r.width,r.height], row=e=>rect(e.getBoundingClientRect())
    const root=document.querySelector('.ProseMirror')
    const images=[...root.querySelectorAll('img')].map(e=>[row(e),e.naturalWidth,e.naturalHeight,e.parentElement.className])
    const lines=[]
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
    let n;while(n=walker.nextNode()){if(n.data.includes('图旁观察')){const r=new Range;r.selectNodeContents(n);lines.push(...[...r.getClientRects()].map(rect))}}
    const nodes=[];__aidocs.editor.state.doc.forEach(n=>{const a=n.attrs;nodes.push([n.type.name,a.imageWidthPx,a.imageHeightPx,a.imageWrap,a.imageAlign])})
    return {images,lines,nodes,selected:__aidocs.editor.state.selection.from,
    menu:[...document.querySelectorAll('.ctx-item, [role=tab], .ribbon-tab, input[type=number]')].filter(e=>e.getClientRects().length).map(e=>[e.tagName,e.innerText||e.parentElement.innerText,row(e)]),box:row(root)}
   })()`)
   Object.assign(x,await state(),{label,hash:sha(fs.readFileSync(file('wrap')))})
   rec.steps.push(x);await shot(label);return x
  }
  const start=await inspect('start')
  const deselect=async()=>{await mouse('document.querySelector(".ProseMirror p")');await sleep(850);return await inspect('plain')}

  const mouse=async (expr,button='left',hover=false)=>{
   const xy=await js('(()=>{const e='+expr+';if(!e)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,ok:e.contains(document.elementFromPoint(x,y))}})()')
   if(!xy?.ok){await inspect('blocked');throw Error('unavailable '+expr+' '+JSON.stringify(xy))}
   for(const type of hover?['mouseMoved']:['mouseMoved','mousePressed','mouseReleased'])await wc.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:xy.x,y:xy.y,button:type==='mouseMoved'?'none':button,clickCount:type==='mouseMoved'?0:1})
   await sleep(190)
  }
  if(rec.cold){assert(!start.dirty&&!start.undo&&start.images.length===2);await deselect();return}
  const marker='document.querySelector(".ProseMirror img")'
  const item=s=>'[...document.querySelectorAll(".ctx-item")].find(e=>e.innerText.includes('+JSON.stringify(s)+'))'
  await mouse(marker)
  await mouse(marker,'right')
  await inspect('context')
  await mouse(item('环绕文字'),'left',true)
  await inspect('options')
  await mouse(item('图片靠右'))
  const wrap=await inspect('square')
  assert.equal(wrap.nodes[1][3],'square-right')
  const number='[...document.querySelectorAll("label input[type=number]")].find(e=>e.parentElement.innerText.includes("宽度")&&e.getClientRects().length)'
  if(!await js('!!('+number+')'))await mouse('[...document.querySelectorAll("button")].find(e=>e.innerText.trim()==="图片格式")')
  await mouse(number)
  await key('A')
  await wc.debugger.sendCommand('Input.insertText',{text:'7'})
  const entered=await js('document.activeElement.value')
  assert.equal(entered,'7')
  for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:'Enter'})
  const w=await inspect('resized')
  assert.equal(w.nodes[1][1],265)
  assert.equal(w.nodes[1][3],'square-right')
  assert.deepEqual(w.nodes[4],start.nodes[4])
  assert(await click('.qa-btn'))
  await settle()
  const saved=await inspect('saved')
  assert(!saved.dirty && saved.hash!==start.hash)
  await deselect()
  assert.equal(writes.filter(i=>i.op==='tx-commit').length,1)

