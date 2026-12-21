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
 const test=fs.readFileSync(p.join(root,"variant.txt"),"utf8"),mode='format15'
 const info=JSON.parse(fs.readFileSync(p.join(root,'launch.json')))
 const events=()=>fs.readFileSync(p.join(root,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
 const trace=[],record=async k=>{
  const s=await read('(()=>{const a=window.__aidocs,e=a?.editor,d=e?.state.doc;return {doc:d?.toJSON(),offsets:d&&Array.from({length:d.childCount},(_,i)=>d.child(i).nodeSize),node:e?.state.selection.node?.type.name,session:a?.boundSession?.(),text:e?.getText(),dirty:a?.hasUnsavedChanges?.(),file:a?.getFilePath?.()?.split(/[\\\\/]/).pop(),pm:e&&[e.state.selection.anchor,e.state.selection.head],dom:getSelection().toString(),undo:e?.can().undo(),redo:e?.can().redo(),editable:e?.isEditable,dialog:document.querySelector("dialog.dw-writing-confirm[open]")?.innerText,spans:[...document.querySelectorAll("[data-word-host] .ProseMirror p span")].filter(e=>!e.children.length).map(e=>[e.innerText,getComputedStyle(e).fontSize])}})()')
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
  const table=['adjacent','gap','redoClose','redoFail'].includes(mode),fmt=['format','format15','mixed'].includes(mode)
  if(table){
   await click('.ai-panel-header button');await wait(350)
   const hit=await read('(()=>{const el=document.querySelectorAll(".ProseMirror table.doc-table")['+(mode==='gap'?1:0)+'];el.scrollIntoView({block:"center",inline:"center"});const r=el.querySelector("td,th").getBoundingClientRect();return {x:Math.round(r.x+8),y:Math.round(r.y+9)}})()')
   await wait(250);wc.sendInputEvent({type:'mouseMove',...hit});await wait(300);await shot('hover')
   await click('.doc-table-handle')
  }else if(fmt){
   await click(editor);await key('Home',['control'])
   for(let n=0;n<['format','format15','mixed'].indexOf(mode);n++)await key('Down')
   await key('Home');await key('End',['shift']);await wait(250)
  }else if(mode!=='ordinary')await choose()
  const selected=await record('selected')
  await shot('selection')
  assert.equal(selected.file,p.basename(info.filePath))
  if(table){assert.equal(selected.node,'docTable');assert.equal(selected.pm[0],mode==='gap'?selected.offsets[0]+selected.offsets[1]:0)}
  else if(fmt){const pos={format:1,format15:15,mixed:29}[mode];assert.deepEqual(selected.pm,[pos,pos+selected.dom.length]);assert.equal(selected.dom,mode==='mixed'?'甲[1]乙[1]HbA1c':'方法 Method 24')}
  else if(mode!=='ordinary'){assert.deepEqual(selected.pm,[19,31]);assert.equal(selected.dom,'反应时间为 24 ms。')}
  assert(selected.session,'missing session')
  await click('[data-testid^="composer-drop-"] textarea')
  await wc.insertText(info.prompt);await wait(260);await shot('draft');await record('draft')
  await click('button[title="发送"]');await record('sent')
  if(['stop','reselect'].includes(mode)){
   for(let i=0;i<40&&!events().some(e=>e.kind==='held');i++)await wait(40)
   assert(events().some(e=>e.kind==='held')&&!events().some(e=>e.kind==='issued'))
   if(mode==='reselect'){
    await choose(3);const changed=await record('reselect')
    assert.deepEqual(changed.pm,[4,16]);await shot('changed')
   }else{await shot('inflight');await click('button[title*="停止"]');await record('stopped')}
   fs.writeFileSync(p.join(root,'release-test-model'),'1',{flag:'wx'})
  }
  const ids=new Set()
  for(let j=0;j<(mode==='stop'?15:85);j++){
   const item=events().filter(e=>e.kind==='issued').at(-1)
   if(events().some(e=>e.kind==='stop'))break
   if(item&&!ids.has(item.toolCallId)&&await read('!!document.querySelector("dialog.dw-writing-confirm[open][data-tool]")')){
    const d=await record('confirm'+item.step);await shot('confirm'+item.step)
    assert(d.dialog.includes(item.toolCallId)&&d.dialog.includes(selected.session)&&d.dialog.includes('['+selected.pm.join(', ')+')')&&d.dialog.includes(item.name),'target binding')
    ids.add(item.toolCallId)
    await click('dialog.dw-writing-confirm[open] '+(test==='noParagraph'?'.ai-ask-cancel':'.ai-ask-confirm'))
    await record('after'+item.step)
   }
   if(test==='partialStop'&&events().some(x=>x.kind==='held')){
     await click('button[title*="停止"]');await record('stopped')
     fs.writeFileSync(p.join(root,'release-test-model'),'1',{flag:'wx'})
     await wait(900);break
   }
   if(j>10&&['wrong-file','retry','reject','ordinary','wrong-block'].includes(mode)&&events().some(x=>x.kind==='issued')&&events().at(-1).kind==='auxiliary')break
   await wait(115)
  }
  await wait(400);await shot('end');await record('end')
  const end=trace.at(-1),partial=test.startsWith('partial')
  assert.equal(events().filter(x=>x.kind==='issued').length,1)
  assert.equal(ids.size,test==='unsupported'?0:1)
  assert.equal(end.hash,info.fixtureHash)
  if(partial){
   assert(end.dirty&&end.undo)
   await click(editor);await key('Z',['control']);await wait(480)
   const undo=await record('Z');assert.deepEqual(undo.doc,selected.doc);assert(!undo.dirty)
   await key('Y',['control']);await wait(480)
   const redo=await record('Y');assert.deepEqual(redo.doc,end.doc);assert(redo.dirty)
   await record('beforeS');await key('S',['control']);await wait(950)
   const saved=await record('S');assert(!saved.dirty&&saved.hash!==info.fixtureHash)
  }else{
   assert(!end.dirty&&!end.undo);assert.deepEqual(end.doc,selected.doc)
  }
  return {trace,authorized:[...ids]}
 }catch(e){await shot('blocked');await record('blocked');throw e}
}
