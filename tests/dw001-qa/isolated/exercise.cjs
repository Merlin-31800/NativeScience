'use strict'
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict')
const delay=ms=>new Promise(r=>setTimeout(r,ms))
module.exports=async({wc,trace,out,root,check,hash})=>{
 const read=js=>wc.executeJavaScript(js),mode=process.env.MODE,doc=process.env.DOC
 const selector=id=>'[data-testid="'+id+'"]',host='[data-word-host]',editor=host+' .ProseMirror',nav=selector('nav-word')
 const file=p.join(root,'Sidebar7QX','case.docx'),lib=p.join(root,'data','library','WordFile6RX.docx')
 let target=mode==='library'?lib:file
 const sha=path=>fs.existsSync(path)?hash(fs.readFileSync(path)):null
 const input=sha(target), shots=[],records=[]
 if(mode==='conflict')fs.utimesSync(target,1735689600,1735689600)
 const wait=async(name,f)=>{for(let i=0;i<95;i++){check();const v=await f();if(v)return v;await delay(70)}throw Error('timeout '+name)}
 const rect=sel=>read(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;const {x,y,width:w,height:h}=e.getBoundingClientRect();return w&&h?{x,y,w,h}:null})()`)
 async function click(sel,n=1,dx,dy){
  const b=await wait(sel,()=>rect(sel)),xy={x:Math.round(b.x+(dx??Math.min(75,b.w/2))),y:Math.round(b.y+(dy??b.h/2))}
  const hit=await read(`(()=>{const el=document.querySelector(${JSON.stringify(sel)}),h=document.elementFromPoint(${xy.x},${xy.y});return [el.contains(h),h?.className?.toString(),el.title,el.innerText?.slice(0,30)]})()`)
  out('click',{sel,b,xy,hit,n});assert(hit[0],sel)
  wc.sendInputEvent({type:'mouseMove',...xy})
  for(let i=1;i<=n;i++)for(let type of ['mouseDown','mouseUp']){wc.sendInputEvent({type,button:'left',clickCount:i,...xy});await delay(28)}
 }
 async function key(keyCode,modifiers=[]){
  out('key',{keyCode,modifiers})
  for(const type of ['keyDown','keyUp']){wc.sendInputEvent({type,keyCode,modifiers});await delay(25)}
 }
 const state=()=>read(`(()=>{const a=window.__aidocs,e=a?.editor,f=document.activeElement
 return {text:e?.getText(),dirty:a?.hasUnsavedChanges(),file:a?.getFilePath()?.split(/[\\\\/]/).pop(),focus:f?.className?.toString(),status:a?.getStatus(),blocks:e?.state.doc.childCount,sel:e&&[e.state.selection.from,e.state.selection.to],undo:e?.can().undo(),redo:e?.can().redo(),autosave:document.querySelector('.autosave-toggle input')?.checked,ready:a?.isReady?.(),hosts:document.querySelectorAll('[data-word-host]').length}})()`)
 async function shot(name){
  if(name==='before'||name==='after')name='ui-'+name
  check();await delay(220)
  const s=await state(),disk=sha(target)
  if(disk){const info=fs.statSync(target,{bigint:true});s.ns=String(info.mtimeNs);s.bytes=Number(info.size)}
  const ui=await read(`(()=>{const box=e=>{const r=e.getBoundingClientRect(),c=getComputedStyle(e),hit=(x,y)=>e.contains(document.elementFromPoint(x,y)),x=r.x+r.width/2,y=r.y+r.height/2;return {cls:e.className?.toString(),label:(e.getAttribute('aria-label')||e.dataset.tip||e.textContent||'').trim().slice(0,35),disabled:e.disabled,rect:[r.x,r.y,r.width,r.height],font:c.fontFamily,size:c.fontSize,hits:[[x,y],[r.left+1,y],[r.left-1,y],[r.right-1,y],[r.right+1,y],[x,r.top+1],[x,r.top-1],[x,r.bottom-1],[x,r.bottom+1]].map(([a,b])=>hit(a,b))}}
  const boxes=s=>[...document.querySelectorAll(s)].filter(e=>e.offsetWidth&&e.offsetHeight).slice(0,120).map(box)
  return {viewport:[innerWidth,innerHeight,outerWidth,outerHeight,devicePixelRatio],lang:navigator.language,dark:matchMedia('(prefers-color-scheme: dark)').matches,tools:boxes('[data-word-host] button,.ribbon-tab,.qa-btn'),pages:boxes('[data-word-host],.doc-page,.ProseMirror,.page-wrap,.ribbon,.doc-scroller'),text:document.body.innerText.slice(-800)}})()`)
  const image=await wc.capturePage(),png=image.toPNG()
  fs.writeFileSync(p.join(root,name+'.png'),png)
  fs.writeFileSync(p.join(root,name+'.json'),JSON.stringify({s,disk,ui,pm:await read('window.__aidocs?.editor?.getJSON()')},null,1))
  shots.push({name,hash:hash(png),size:image.getSize()});records.push({name,...s,disk});out('shot',{name,disk,...s,text:s.text?.slice(0,60),viewport:ui.viewport})
  return s
 }
 const save=()=>click('.qa-btn')
 async function label(name){
  const path=await read(`(()=>{let e=[...document.querySelectorAll('[data-word-host] button')].find(x=>x.offsetWidth&&x.innerText.trim()===${JSON.stringify(name)});let a=[];for(;e?.parentElement;e=e.parentElement)a.unshift(e.tagName+':nth-child('+([...e.parentElement.children].indexOf(e)+1)+')');return a.join('>')})()`)
  if(path)await click(path)
  else out('absent',{name})
 }
 async function start(){
  const b=await rect(editor)
  await click(editor,1,Math.min(200,b.w/2),Math.max(190,420-b.y));await key('Home',['control'])
 }
 const open=()=>click(selector('word-workbench-open-file'))
 try{
  const ipc=require('electron').ipcMain
  out('listeners',{ready:ipc.listenerCount('docs:mcp-ready'),resultsExcludingAudit:ipc.listenerCount('docs:mcp-result')-1})
  ipc.on('docs:mcp-ready',(_,m)=>out('signal',{path:!!m?.path}))
  await wait('workspace',()=>rect(selector('split-renderer')))
  await wait('session',()=>trace.some(t=>t.channel==='session:create'&&t.ok))
  await delay(400)
  if(!await rect(nav))await click(selector('desktop-tools'))
  await delay(350)
  if(mode==='pane'){
   await click(selector('desktop-right'));await shot('split')
   if(!await rect(selector('new-tab-card-word'))&&await rect(selector('side-new-tab')))await click(selector('side-new-tab'))
   await click(selector('new-tab-card-word'));await click(selector('word-open-file'))
  }else if(mode==='library'){
   await click(selector('nav-library'));await click(selector('library-entry-WordFile6RX.docx'),2)
  }else{
   await click(nav);await wait('ready',async()=>(await state()).ready)
   await delay(330)
   if(mode==='new'){await click(selector('word-workbench-new-file'));target=p.join(root,'new.docx')}
   else await open()
  }
  if(['bad-crc','missing-rel','truncated'].includes(doc)){
    await delay(1400);await shot('negative')
  }else{
   if(mode!=='new')await wait('open',async()=>(await state()).file===p.basename(target))
   await delay(480);await shot('opened')
   if(mode==='early'){
    await delay(2500);await shot('settled')
    await start();await key('End',['control']);await shot('end')
   }
   if(['accept','reject','acceptOne','rejectOne'].includes(mode)){
    if((await state()).autosave)await click('.autosave-toggle')
    await label('审阅');await start();await key('Right')
    const action=mode.startsWith('accept')?'接受':'拒绝'
    await label(action);await shot('dropdown');await label(action+(mode.endsWith('One')?'此':'所有')+'修订')
    await shot('decision');await start();await key('z',['control']);await shot('undo');await key('y',['control']);await shot('redo')
    if((await state()).dirty)await save()
    await delay(500);await shot('reviewed')
   }
   if(['keys','ai','review','format','pane'].includes(mode)){
    if((await state()).autosave)await click('.autosave-toggle')
    const z=await rect('.zoom-slider')
    if(z)await click('.zoom-slider',1,z.w/3)
    await shot('zoom')
    if(mode==='keys'){
     await label('文件');await shot('filemenu');await key('Escape');await shot('escape')
     for(const [i,name] of ['开始','插入','绘图','设计','布局','引用','邮件','审阅','视图','开始'].entries()){await label(name);await shot('tab'+i)}
     await start();await key('f',['control']);await shot('find');await key('Escape');await shot('dismiss')
    }else if(mode==='ai'||mode==='format'){
     await start()
     for(let i=0;i<18;i++)await key('Right')
     for(let i=0;i<12;i++)await key('Right',['shift'])
     const picked=await shot('selection')
     out('selected',{text:await read('getSelection().toString()')})
     if(picked.sel[0]===19&&picked.sel[1]===31){
      if(mode==='ai'){await label('AI 润色');await delay(700);await shot('aiResult')}
      else{
       await wc.insertText('耗时 24 ms。');await shot('replace')
       await key('z',['control']);await shot('undo')
       await key('y',['control']);await shot('redo')
       await key('s',['control']);await delay(600);await shot('ctrlsave')
       if((await state()).dirty){await save();await delay(500);await shot('manualsave')}
      }
     }
    }else if(mode==='review'){
     await label('审阅');await shot('review')
     await label('修订');await start();await wc.insertText('Review ');await shot('tracked')
     await save();await delay(600);await shot('trackedSave')
    }else{await start();await wc.insertText('Pane ');await shot('edited');await save();await delay(600);await shot('paneSave')}
   }
   if(['save','conflict','dry','new','fail','library','clean'].includes(mode)){
    if((await state()).autosave)await click('.autosave-toggle')
    if(mode!=='clean'){
     await start()
     await wc.insertText('DW001测试 A ')
     await wait('typed',async()=>(await state()).dirty)
    }
    await shot('before')
    if(mode==='conflict'){
     const b=fs.readFileSync(p.join(root,'external.docx'))
     assert.equal(hash(b),'b53c90a595bb2974caa092536ced6466c01c58d83329154f4c1fb175abb07290')
     const t=1735689600
     fs.writeFileSync(target,b);fs.utimesSync(target,t,t)
     await shot('external')
    }
    if(mode==='new'){await save();await delay(420);await shot('cancel')}
    if(['dry','clean'].includes(mode)){
      await delay(2450)
      try{out('liveRead',{value:await globalThis.__nexusHostTestClient.call('test.document',{command:'read_document',docPath:file,payload:{}})})}catch(e){out('liveError',{error:String(e)})}
      try{const response=await globalThis.__nexusHostTestClient.call('test.document',{command:'qa-dry'})
       out('tool',{response})}catch(e){out('toolError',{error:String(e)})}
    }else await save()
    await delay(930);await shot('after')
   }
  }
  const output=sha(target)
  if(output)fs.copyFileSync(target,p.join(root,'result.docx'))
  return {mode,doc,input,output,shots,records,prior:process.env.QA_PRIOR}
 }catch(e){await shot('error');throw e}
}
