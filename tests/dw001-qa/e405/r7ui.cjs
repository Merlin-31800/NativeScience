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
 const mode=fs.readFileSync(p.join(root,"variant.txt"),"utf8")
 const info=JSON.parse(fs.readFileSync(p.join(root,'launch.json')))
 const events=()=>fs.readFileSync(p.join(root,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
 const trace=[],record=async k=>{
  const s=await read('(()=>{const a=window.__aidocs,e=a?.editor,d=e?.state.doc;return {session:a?.boundSession?.(),text:e?.getText(),dirty:a?.hasUnsavedChanges?.(),file:a?.getFilePath?.()?.split(/[\\\\/]/).pop(),pm:e&&[e.state.selection.anchor,e.state.selection.head],dom:getSelection().toString(),undo:e?.can().undo(),redo:e?.can().redo(),editable:e?.isEditable,dialog:document.querySelector("dialog.dw-writing-confirm[open]")?.innerText,spans:[...document.querySelectorAll("[data-word-host] .ProseMirror p span")].filter(e=>!e.children.length).map(e=>[e.innerText,getComputedStyle(e).fontSize])}})()')
  const glyphs=await read('(()=>{const el=document.querySelector("[data-word-host] .ProseMirror p");if(!el)return [];const z=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);const v=[];while(z.nextNode()){const n=z.currentNode,s=getComputedStyle(n.parentElement);v.push([n.nodeValue,s.fontSize,s.fontWeight,s.fontStyle,s.color])}return v})()')
  const receipts=await read('Array.from(document.querySelectorAll(".dw-receipt[data-run]"),e=>({run:e.dataset.run,visible:!!e.offsetWidth,end:Array.from(e.querySelectorAll("[data-end]"),x=>[x.dataset.end,x.innerText]),calls:Array.from(e.querySelectorAll("article[data-call][data-status]"),x=>[x.dataset.call,x.dataset.status,x.innerText])}))')
  const row={k,receipts,glyphs,ms:performance.now(),...s,hash:require('crypto').createHash('sha256').update(fs.readFileSync(info.filePath)).digest('hex')}
  trace.push(row);fs.appendFileSync(p.join(root,'states.jsonl'),JSON.stringify(row)+'\n');return row
 }
 const id=k=>'[data-testid="'+k+'"]',editor='[data-word-host] .ProseMirror'
 const click=async sel=>{
  check()
  const hit=await read('(()=>{const e=[...document.querySelectorAll('+JSON.stringify(sel)+')].find(e=>e.offsetWidth&&!e.disabled);if(!e)return;if(e.closest("dialog")) e.scrollIntoView({block:"nearest",inline:"nearest"});const r=e.getBoundingClientRect();if(e.matches(".ProseMirror")){for(let yy=r.top+2;yy<Math.min(r.bottom,innerHeight);yy+=7)for(let xx=Math.max(r.left,0)+10;xx<Math.min(r.right,innerWidth);xx+=13)if(e.contains(document.elementFromPoint(xx,yy)))return{x:Math.round(xx),y:Math.round(yy),hit:true}}const x=Math.round(r.left+Math.min(115,r.width/2)),y=Math.round(r.top+Math.min(15,r.height/2));return {x,y,hit:e.contains(document.elementFromPoint(x,y))}})()')
  assert(hit?.hit,'unavailable '+sel+' '+JSON.stringify(hit))
  fs.appendFileSync(p.join(root,'hits.jsonl'),JSON.stringify({sel,...hit,ms:performance.now()})+'\n')
  for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,x:hit.x,y:hit.y,button:'left',clickCount:1})
  if(sel.startsWith('dialog')){await read('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await record('nextFrame')}
  await wait(310)
 }
 const key=async(keyCode,modifiers=[])=>{for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode,modifiers});await wait(10)}
 const choose=async(start=18,rev=false)=>{
  await click(editor);await key('Home',['control'])
  for(let i=0;i<start+(rev?12:0);i++)await key('Right')
  for(let i=0;i<12;i++)await key(rev?'Left':'Right',['shift'])
  await wait(220)
 }
 try{
  await click(id('workspace-new'));await click('.ns-ws-dialog .ns-ws-line button');await shot('project')
  await click('.ns-ws-dialog form .ns-ws-primary');await wait(1350);await shot('workspace')
  await click('button.m-auto');await wait(1000);await shot('newChat')
  await click(id('desktop-right'));await click(id('new-tab-card-word'));await wait(720)
  await click(id('word-open-file'));await wait(950);await shot('opened')
  if(mode.startsWith('multi')){
   const other=await record('firstFile');assert.equal(other.file,'other.docx')
   await click(id('desktop-right'));await wait(350);await shot('third')
   await click(id('new-tab-card-word'));await wait(750);await shot('thirdWord')
   await click(id('word-open-file'));await wait(850);await shot('secondFile')
   assert.equal(await read('document.querySelectorAll("[data-testid=word-pane]").length'),2)
   await read('document.querySelector("[data-word-host] .ProseMirror p").scrollIntoView({inline:"center",block:"nearest"})');await wait(300)
  }
  await choose(18,(mode==='reverse'||mode==='multiRev'))
  const selected=await record('selected')
  assert.deepEqual(selected.pm,(mode==='reverse'||mode==='multiRev')?[31,19]:[19,31]);assert.equal(selected.file,'size.docx')
  assert.equal(selected.dom,'反应时间为 24 ms。')
  assert(selected.session,'missing session');await shot('selection')
  if(mode.startsWith('multi')){await read('document.querySelector("[data-testid^=composer-drop-] textarea").scrollIntoView({inline:"center",block:"nearest"})');await wait(300)}
  await click('[data-testid^="composer-drop-"] textarea')
  await wc.insertText(info.prompt);await wait(260);await shot('draft');await record('draft')
  await click('button[title="发送"]');await record('sent')
  if(['stop','reselect','multiClose','multiSession'].includes(mode)){
   for(let i=0;i<40&&!events().some(e=>e.kind==='held');i++)await wait(40)
   assert(events().some(e=>e.kind==='held')&&!events().some(e=>e.kind==='issued'))
   if(mode==='multiClose'||mode==='multiSession'){
    if(mode==='multiClose'){
     const tab=await read('Array.from(document.querySelectorAll("[data-testid^=close-tab-tab_]")).at(-1).dataset.testid')
     await click(id(tab))
     assert.equal(await read('document.querySelectorAll("[data-testid=word-pane]").length'),1)
    }else{
     await click('button.ns-new')
     await click('button.m-auto');await wait(600)
     const active=await read('Array.from(document.querySelectorAll("[data-testid^=composer-drop-]")).filter(x=>x.offsetWidth).map(x=>x.dataset.testid)')
     fs.writeFileSync(p.join(root,'active.json'),JSON.stringify(active))
     assert(active.length===1&&active[0]!=='composer-drop-'+selected.session)
    }
    await shot('depart');await record('depart')
   }else if(mode==='reselect'){
    await choose(3);const changed=await record('reselect')
    assert.deepEqual(changed.pm,[4,16]);await shot('changed')
   }else{await shot('inflight');await click('button[title*="停止"]');await record('stopped')}
   fs.writeFileSync(p.join(root,'release-test-model'),'1',{flag:'wx'})
  }
  if(['multiClose','multiSession'].includes(mode)){
   await wait(2800);await shot('late')
   const d=await record('late')
   assert(!d.dialog&&!d.dirty&&d.hash===info.fixtureHash)
   assert(!d.receipts.some(x=>x.visible&&x.calls.some(y=>y[1]==='read')))
   return {trace,mode}
  }
  const ids=new Set()
  for(let j=0;j<(mode==='stop'?15:85);j++){
   const item=events().filter(e=>e.kind==='issued').at(-1)
   if(events().some(e=>e.kind==='stop'))break
   if(item&&!ids.has(item.toolCallId)&&await read('!!document.querySelector("dialog.dw-writing-confirm[open][data-tool]")')){
    const d=await record('confirm'+item.step);await shot('confirm'+item.step)
    assert(d.dialog.includes(item.toolCallId)&&d.dialog.includes(selected.session)&&d.dialog.includes('[19, 31)')&&d.dialog.includes(item.name),'target binding')
    ids.add(item.toolCallId)
    await click('dialog.dw-writing-confirm[open] '+(info.scenario==='reject'?'.ai-ask-cancel':'.ai-ask-confirm'))
    await record('after'+item.step)
   }
   await wait(115)
  }
  await wait(400);await shot('end');await record('end')
  const e=events()
  if(mode==='stop'){assert(!ids.size);return {trace,mode}}
  if(mode==='reselect'&&!ids.size){assert(e.some(x=>x.kind==='receipt'&&['GRANT_DENIED','STALE_RANGE','NO_ANCHOR'].includes(x.status)));return {trace,mode}}
  assert(e.some(x=>x.kind==='stop'&&x.reason===(info.scenario==='sequence'?'sequence-ended':'single-call')),'receipt not verified')
  const receipts=e.filter(x=>x.kind==='receipt')
  if(info.scenario==='read')assert(receipts.length===1&&receipts[0].status==='uniform'&&receipts[0].pt===14&&ids.size===1,'read result')
  if(info.scenario==='reject')assert(ids.size===1&&receipts.length===1&&['CANCELED','GRANT_DENIED'].includes(receipts[0].status),'no refusal click')
  if(info.scenario==='wrong-block')assert(receipts.length===1&&['INVALID_INPUT','STALE_RANGE','NO_ANCHOR'].includes(receipts[0].status),'wrong-block not distinguished')
  if(info.scenario==='sequence'){
   assert.equal(ids.size,4)
   await click(editor)
   for(const k of ['Z','Y','S']){
    await record('before'+k);await key(k,['control'])
    for(let t=0;t<100;t++){await wait(20);if(await read('window.__aidocs.hasUnsavedChanges()')===(k==='Y'))break}
    await read('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')
    await record(k);await shot(k);await wait(150)
   }
  }
  if(info.scenario==='sequence'){
    const s=trace.at(-1)
    assert(s.k==='S'&&!s.dirty&&s.hash!==info.fixtureHash,'save missing')
  }
  return {trace,authorized:[...ids]}
 }catch(e){await shot('blocked');await record('blocked');throw e}
}
