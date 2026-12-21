'use strict'
const fs=require('fs'),p=require('path')
module.exports=async({wc,root,check})=>{
 const wait=ms=>new Promise(r=>setTimeout(r,ms))
 const read=s=>wc.executeJavaScript(s)
 const shot=async label=>{
  check()
  const state=await read(`({visible:document.body.innerText.slice(0,850),buttons:[...document.querySelectorAll('button,input,textarea,[data-testid],[contenteditable]')].filter(e=>e.offsetWidth&&e.offsetHeight).map(e=>[e.dataset.testid,e.title,e.placeholder,e.className,e.innerText?.slice(0,17)]).slice(0,75)})`)
  fs.writeFileSync(p.join(root,label+'.json'),JSON.stringify(state,null,2))
  fs.writeFileSync(p.join(root,label+'.png'),(await wc.capturePage(undefined,{stayHidden:true})).toPNG())
 }
 await wait(2200)
 await shot('initial')
 const assert=require('node:assert/strict')
 const info={filePath:p.join(root,'workspace',process.env.QA_DOC)}
 const events=()=>fs.readFileSync(p.join(root,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
 const trace=[],record=async k=>{
  const s=await read('(()=>{const a=window.__aidocs,e=a?.editor,d=e?.state.doc;return {session:a?.boundSession?.(),text:e?.getText(),dirty:a?.hasUnsavedChanges?.(),file:a?.getFilePath?.()?.split(/[\\\\/]/).pop(),pm:e&&[e.state.selection.anchor,e.state.selection.head],dom:getSelection().toString(),undo:e?.can().undo(),redo:e?.can().redo(),editable:e?.isEditable,dialog:document.querySelector("dialog.dw-writing-confirm[open]")?.innerText,spans:[...document.querySelectorAll("[data-word-host] .ProseMirror p span")].filter(e=>!e.children.length).map(e=>[e.innerText,getComputedStyle(e).fontSize])}})()')
  const glyphs=await read('(()=>{const el=document.querySelector("[data-word-host] .ProseMirror p");if(!el)return [];const z=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);const v=[];while(z.nextNode()){const n=z.currentNode,s=getComputedStyle(n.parentElement);v.push([n.nodeValue,s.fontSize,s.fontWeight,s.fontStyle,s.color])}return v})()')
  const row={k,glyphs,ms:performance.now(),...s,hash:require('crypto').createHash('sha256').update(fs.readFileSync(info.filePath)).digest('hex')}
  trace.push(row);fs.appendFileSync(p.join(root,'states.jsonl'),JSON.stringify(row)+'\n');return row
 }
 const id=k=>'[data-testid="'+k+'"]',editor='[data-word-host] .ProseMirror'
 const click=async (sel,label,button='left')=>{
  check()
  const hit=await read('(()=>{const e=[...document.querySelectorAll('+JSON.stringify(sel)+')].find(e=>e.offsetWidth&&!e.disabled&&(!'+JSON.stringify(label||'')+'||e.innerText.trim()==='+JSON.stringify(label||'')+'));if(!e)return;if(!e.closest(".ctx-menu"))e.scrollIntoView({block:"nearest",inline:"nearest"});const r=e.getBoundingClientRect(),x=Math.round(r.left+Math.min(115,r.width/2)),y=Math.round(r.top+Math.min(15,r.height/2));return {x,y,hit:e.contains(document.elementFromPoint(x,y))}})()')
  assert(hit?.hit,'unavailable '+sel+' '+JSON.stringify(hit))
  fs.appendFileSync(p.join(root,'hits.jsonl'),JSON.stringify({sel,label,button,...hit,ms:performance.now()})+'\n')
  wc.sendInputEvent({type:'mouseMove',x:hit.x,y:hit.y})
  if(button!=='hover')for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,x:hit.x,y:hit.y,button,clickCount:1})
  if(sel.startsWith('dialog')){await read('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await record('nextFrame')}
  await wait(sel===id('word-open-file')?0:310)
 }
 const key=async(keyCode,modifiers=[])=>{for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode,modifiers});await wait(10)}

 const state=async label=>{
  await wait(310)
  const x=await read(`(()=>{const a=__aidocs,e=a.editor,d=e.state.doc,items=[];d.forEach(n=>{items.push(n.toJSON())});return {file:a.getFilePath()?.split(/[\\\\/]/).at(-1),dirty:a.hasUnsavedChanges(),editable:e.isEditable,undo:e.can().undo(),redo:e.can().redo(),items,tables:document.querySelectorAll('.ProseMirror table').length}})()`)
  fs.writeFileSync(p.join(root,label+'-pm.json'),JSON.stringify(x,null,2));await shot(label)
  return x
 }
 try{
  await click(id('nav-word'));await wait(900)
  await click(id('word-workbench-open-file'));await wait(650)
  const a=await state('open');assert.equal(a.file,process.env.QA_DOC);assert(a.editable&&!a.dirty&&!a.undo&&a.tables>=2)
  if(process.env.QA_COLD==='x'){
   const pos=Number(process.env.QA_ROW),up=[0,1,3].includes(pos),row=up?pos:pos-1
   const sel='.ProseMirror table.doc-table tr:nth-child('+(row+1)+') > :is(td,th):last-child p'
   await click(sel);await shot('cell')
   const label=up?'上方插入':'下方插入'
   if(process.env.QA_ROUTE==='ribbon'){
    await click('.ribbon-tab','表格布局');await shot('layout')
    await click('.table-tool-grid button',label)
   }else{
    await click(sel,'','right');await shot('ctx')
    await click('.ctx-label','插入','hover');await shot('submenu')
    await click('.ctx-submenu .ctx-label',label)
   }
   const v=await state('changed');assert(v.dirty&&v.undo)
   await key('Z',['control']);const z=await state('undo');assert(!z.dirty&&z.redo)
   await key('Y',['control']);const y=await state('redo');assert(y.dirty)
   await key('S',['control']);await wait(930);const saved=await state('saved');assert(!saved.dirty)
  }
  return {output:require('crypto').createHash('sha256').update(fs.readFileSync(info.filePath)).digest('hex')}
 }catch(e){await shot('blocked');throw e}
}
