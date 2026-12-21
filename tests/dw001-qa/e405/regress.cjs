'use strict'
// Load only in a fresh reviewed, sealed QA launcher. No app bootstrap here.
// a.wc is the actual offscreen renderer. a.action must drive the named action
// through the paired UI or registered entry. Never mutate PM or mock a receipt here.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const hash=buf=>require('node:crypto').createHash('sha256').update(buf).digest('hex')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const pre='e2d96768377746dc48f1da51f4c47f5258e895d70e3ba7c35c79165c02556e11'
const ext='b53c90a595bb2974caa092536ced6466c01c58d83329154f4c1fb175abb07290'
const gates=['manual','timer','blur'],phases=['beforeSync','afterSync']
function inside(a,f){
 const root=path.resolve(a.root)
 assert.equal(root,fs.realpathSync(root))
 assert.equal(root,process.env.PR_ROOT)
 assert(root.split(path.sep).some((v,i,l)=>l[i-1]==='.tmp'&&/^dw001-qa-[a-z0-9-]+$/.test(v)))
 assert.equal(fs.realpathSync(f),path.resolve(f))
 assert(path.resolve(f).startsWith(root+path.sep)&&fs.statSync(f).nlink===1)
}
function externalWriter(a){
 // One fresh case per scenario. Only the dedicated sandbox copy may be replaced.
 inside(a,a.file)
 assert.equal(path.basename(a.file),'case.docx')
 assert.equal(hash(fs.readFileSync(a.file)),pre)
 assert.equal(hash(a.external),ext)
 const old=fs.statSync(a.file,{bigint:true})
 assert.equal(old.size,3137n)
 assert.equal(old.mtimeNs,1735689600000000000n)
 fs.writeFileSync(a.file,a.external)
 fs.utimesSync(a.file,1735689600,1735689600)
 const now=fs.statSync(a.file,{bigint:true})
 assert.equal(now.mtimeNs,old.mtimeNs);assert.equal(now.size,old.size)
 assert.equal(hash(fs.readFileSync(a.file)),ext)
}
async function run(a,id,variant){
 assert(a.sealed&&a.safetyChecks&&a.monitor)
 const rows=[]
 const js=src=>a.wc.executeJavaScript(src)
 async function note(name){
  a.safetyChecks()
  assert(a.wc.isOffscreen()&&!a.win.isVisible()&&!a.win.isFocusable()&&!a.win.isFocused())
  const s=await js('('+function(){
   const e=__aidocs.editor,bold=[]
   e.state.doc.descendants((n,p)=>{if(n.isText&&n.marks.some(m=>m.type.name==='bold'))bold.push([p,n.text])})
   return {file:__aidocs.getFilePath(),text:e.getText(),bold,pm:[e.state.selection.anchor,e.state.selection.head],
    dirty:__aidocs.hasUnsavedChanges(),undo:e.can().undo(),redo:e.can().redo(),status:__aidocs.getStatus(),blocks:e.state.doc.childCount,editable:e.isEditable}
  }+')()')
  inside(a,a.file)
  const b=fs.readFileSync(a.file),info=fs.statSync(a.file,{bigint:true})
  const row={name,s,hash:hash(b),bytes:b.length,mtime_ns:String(info.mtimeNs),...await a.monitor()}
  for(const k of ['io','writes','targetWrites','keyCount'])assert(Number.isSafeInteger(row[k]))
  row.s.keyCount=row.keyCount
  rows.push(row);await a.record(row)
 }
 async function key(k,mods=['control']){
  await js('__aidocs.editor.view.focus()')
  for(const type of ['keyDown','keyUp'])a.wc.sendInputEvent({type,keyCode:k,modifiers:mods})
  await sleep(190)
 }
 const action=async (cmd,args)=>{a.safetyChecks();await a.action(cmd,args)}
 const checkpoint=async name=>{await action('settled');await note(name)}
 await note('opened')
 if(id==='SAVE-01'){
  const {trigger,phase,decision}=variant
  assert(gates.includes(trigger)&&phases.includes(phase)&&['return','saveAs'].includes(decision))
  await action('edit-A');await note('local')
  let swaps=0
  // Bind to a gated storage checkpoint via the independent test launcher, outside
  // the application writer counters. The checkpoint must wait for the callback.
  await a.at(phase,async()=>{
   assert.equal(++swaps,1);externalWriter(a);await note('external')
  })
  await action(trigger)
  await checkpoint('conflict');assert.equal(swaps,1)
  await action(decision);await checkpoint('decision')
  await action('continue-edit');await note('continued')
  if(decision==='saveAs'){await key('S');await checkpoint('copySaved')}
 }else if(id==='SAVE-02'){
  assert(['button','ctrlS'].includes(variant))
  await key('Home')
  for(const [count,mods] of [[18,[]],[12,['shift']]])for(let i=0;i<count;i++)
   for(const type of ['keyDown','keyUp'])a.wc.sendInputEvent({type,keyCode:'Right',modifiers:mods})
  await sleep(220)
  assert.deepEqual(await js('[__aidocs.editor.state.selection.from,__aidocs.editor.state.selection.to]'),[19,31])
  await a.wc.insertText('耗时 24 ms。');await sleep(620)
  await key('Home')
  for(const [count,mods] of [[18,[]],[2,['shift']]])for(let i=0;i<count;i++)
   for(const type of ['keyDown','keyUp'])a.wc.sendInputEvent({type,keyCode:'Right',modifiers:mods})
  await sleep(160);await key('B');await note('beforeSave')
  if(variant==='button')await action('save-button')
  else await key('S')
  await checkpoint('saved')
  for(const k of ['Z','Y'])for(const i of [1,2]){await key(k);await note('post'+k+i)}
  await checkpoint('final')
  await action('switch-clean');await checkpoint('next')
 }else if(id==='FID-01'){
  for(const [i,title] of ['核一 Report','核二 Report'].entries()){
   await action('edit-title',title);await key('S');await checkpoint('save'+(i+1))
   await a.preserve('save'+(i+1),a.file)
  }
 }else if(id==='FID-02'){
  assert(['active','registered'].includes(variant))
  await action(variant,{cell:'B2',old:'1.8',value:'1.9'})
  if(variant==='active')await key('S')
  await checkpoint('save1');await a.preserve('save1',a.file)
 }else throw Error('Unknown gate')
 return {id,variant,shots:Object.fromEntries(rows.map(r=>[r.name,r])),...await a.trace()}
}
module.exports={run,externalWriter}
