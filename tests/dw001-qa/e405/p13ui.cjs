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
    await click('dialog.dw-writing-confirm[open] '+(info.scenario==='reject'?'.ai-ask-cancel':'.ai-ask-confirm'))
    await record('after'+item.step)
   }
   if(j>10&&['wrong-file','retry','reject','ordinary','wrong-block'].includes(mode)&&events().some(x=>x.kind==='issued')&&events().at(-1).kind==='auxiliary')break
   await wait(115)
  }
  await wait(400);await shot('end');await record('end')
  const e=events()
  if(mode==='stop'){assert(!ids.size);return {trace,mode}}
  if(['retry','wrong-file','reject','wrong-block','ordinary'].includes(mode)){
   assert(!trace.at(-1).dirty&&trace.at(-1).hash===info.fixtureHash)
   return {trace,authorized:[...ids]}
  }
  assert(e.some(x=>x.kind==='stop'&&x.reason==='sequence-ended'),'receipt not verified')
  assert.equal(ids.size,mode==='mixed'?1:mode==='format'?2:4)
  if(['mixed','format'].includes(mode)){
   assert(!trace.at(-1).dirty&&!trace.at(-1).undo&&trace.at(-1).hash===info.fixtureHash)
   return {trace,authorized:[...ids]}
  }
  {
   await click(editor)
   for(const k of ['Z','Y','S']){
    await record('before'+k)
    if(k==='S'){
     const by=trace.at(-1),z=trace.find(x=>x.k==='Z'),end=trace.find(x=>x.k==='end')
     assert.deepEqual(end.doc,by.doc);assert.deepEqual(z.doc,selected.doc);assert.notDeepEqual(by.doc,z.doc)
     assert(end.dirty&&!z.dirty&&z.redo&&by.undo&&trace.every(s=>s.hash===info.fixtureHash))
     await click('[data-testid^="close-tab-tab_"]');await wait(850);await shot('afterClose');await record('closed')
     const shown=fs.readFileSync(p.join(root,'main.jsonl'),'utf8').includes('"event":"unsaved"')
     const blocked=await read('document.body.innerText.includes("请先保存正在编辑的 Word 文档")&&document.querySelectorAll("[data-testid=word-pane]").length===1')
     if(shown||blocked){
      const cancel=trace.at(-1)
      assert.deepEqual(cancel.doc,by.doc)
      assert(cancel.dirty&&by.dirty&&cancel.undo&&cancel.hash===info.fixtureHash)
      await wait(900);await click(editor)
      if(mode==='redoFail'){
       await key('S',['control']);await wait(1400)
       await shot('failure');const failed=await record('failure')
       assert.deepEqual(failed.doc,by.doc);assert(failed.hash===info.fixtureHash&&failed.dirty&&failed.undo)
      }
      await record('saving');await key('S',['control']);await wait(1300)
      const saved=await record('saved');await shot('saved')
      assert(!saved.dirty&&saved.hash!==info.fixtureHash&&saved.undo)
      await key('Z',['control']);await wait(510);const undone=await record('savedZ');await shot('savedZ')
      await key('Y',['control']);await wait(510);const redone=await record('savedY');await shot('savedY')
      assert.deepEqual(undone.doc,z.doc);assert.deepEqual(redone.doc,by.doc)
      assert(undone.dirty&&undone.redo&&!redone.dirty&&redone.undo&&saved.hash===undone.hash&&saved.hash===redone.hash)
      await record('S')
      return {trace,shown,blocked}
     }
     assert.equal(await read('document.querySelectorAll("[data-testid=word-pane]").length'),0)
     if(!await read('!!document.querySelector("[data-testid=new-tab-card-word]")?.offsetWidth'))await click(id('desktop-right'))
     await wait(400);await click(id('new-tab-card-word'));await wait(810);await click(id('word-open-file'));await wait(1100)
     await shot('reopened');const opened=await record('reopened')
     assert.equal(opened.file,'adjacent.docx')
     assert.fail('dirty tab closed without a save decision; edits lost: '+(JSON.stringify(opened.doc)!==JSON.stringify(by.doc)))
    }
    await key(k,['control'])
    for(let t=0;t<100;t++){await wait(20);if(await read('window.__aidocs.hasUnsavedChanges()')===(k==='Y'))break}
    await read('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')
    await record(k);await shot(k);await wait(150)
   }
  }
  {
    const s=trace.at(-1)
    assert(s.k==='S'&&!s.dirty&&s.hash!==info.fixtureHash,'save missing')
  }
  return {trace,authorized:[...ids]}
 }catch(e){await shot('blocked');await record('blocked');throw e}
}
