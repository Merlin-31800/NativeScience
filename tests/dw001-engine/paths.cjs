// Local synthetic DOCX only. Invoke real storage, renderer serializer, main zip handler and headless editor.
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict'),esbuild=require('esbuild')
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex')
const [d,label]=process.argv.slice(2)
assert(/^\.tmp[\\/]dw001-engine-[\w-]+$/.test(d)&&/^[\w-]+$/.test(label))
const root=p.resolve(__dirname,'../..'),out=p.resolve(d,label)
fs.mkdirSync(out)
const entry=p.join(out,'entry.cjs')
const code=`export * from './src/main/docx/storage'
export * from './src/main/docx/docs-zip-save'
export * from './src/main/docx/headless/headlessDocument'
export const renderer = () => import('./src/renderer/src/components/word/file-actions')
export const convert = () => import('./src/renderer/src/components/word/editor/convert')
export * from './src/packages/docx-engine'`
const meta=esbuild.buildSync({stdin:{contents:code,resolveDir:root},tsconfig:root+'/tsconfig.json',platform:'node',
  bundle:true,supported:{'dynamic-import':false},packages:'external',outfile:entry,metafile:true,logLevel:'error'}).metafile
fs.writeFileSync(out+'/sources.json',JSON.stringify(Object.fromEntries(Object.keys(meta.inputs)
 .filter(k=>fs.existsSync(k)).map(k=>[k,sha(fs.readFileSync(k))])),null,2))
const api=require(entry)
const input=n=>fs.readFileSync(p.resolve(d,'qa',n+'.docx'))
const data=n=>Uint8Array.from(input(n)).buffer
const write=(n,b)=>fs.writeFileSync(p.join(out,n+'.docx'),b,{flag:'wx'})
const report={bundle:sha(fs.readFileSync(entry)),node:process.version,at:new Date(),checks:{}}
const run=async(name,body)=>{
 try{report.checks[name]={ok:true,...await body()}}
 catch(e){report.checks[name]={ok:false,error:e.message};console.error(name,e.stack?.split('\n').slice(0,4).join('\n'));process.exitCode=1}
 fs.writeFileSync(out+'/checks.json',JSON.stringify(report,null,2))
}
const corrupt={code:'CORRUPT_PACKAGE'}
const inputs=['bad-crc','missing-rel','truncated']
const withDoc=async (name,fn)=>{
 const doc=await api.openDocument(input(name))
 try{return await fn(doc)}finally{api.closeDocument(doc)}
}
async function storage(){
 let next='',seq=0,saved=0
 const host={scope:()=>({root:out,workspaceId:'test'}),library:out,recovery:out+'/recovery',owns:n=>n===1,
   pick:async()=>next,saved:()=>saved++}
 const store=new api.DocxStorage(host)
 const req=(mode,path)=>({mode,path,sessionId:'synthetic',requestId:String(++seq),workspaceId:'test'})
 write('old',input('shared/repeat'))
 const old=await store.open(1,req('path',out+'/old.docx'))
 assert(old.ok,old.code)
 const ref={...old.ref,revision:1},grantId=old.grantId
 assert((await store.activate(1,{requestId:'activate',ref:old.ref,grantId,action:'activate'})).ok)
 for(const n of inputs)await run('storage-'+n,async()=>{
   const path=out+'/'+n+'.docx',src='shared/'+n
   write(n,input(src))
   next=path
   for(const mode of ['path','pick','reopen']){
     const r=await store.open(1,req(mode,path))
     assert.deepEqual(r,{ok:false,...corrupt})
     assert.equal(store.get(1).ref.docId,old.ref.docId)
   }
   next=out+'/no-copy.docx'
   for(const mode of ['save','auto','saveAs']){
     const r=await store.save(1,{mode,grantId,ref,requestId:String(++seq),data:data(src),defaultName:n+'.docx',
        expectedRevision:1,expectedSideRevision:0,expectedDiskHash:ref.diskHash})
     assert.equal(r.code,corrupt.code);assert(r.dirtyRemaining)
   }
   const rec=await store.recovery(1,{requestId:String(++seq),ref,grantId,action:'write',data:data(src)})
   assert.equal(rec.code,corrupt.code)
   await assert.rejects(store.exportCopy(1,'out.docx',data(src)),corrupt)
   for(const mode of ['read','write'])await assert.rejects(store.tool('storage.begin',path,
      {workspaceRoot:out,sessionId:'synthetic',requestId:String(++seq),mode}),corrupt)
   const tx=await store.tool('storage.begin',next,{workspaceRoot:out,sessionId:'synthetic',requestId:String(++seq),mode:'create'})
   await assert.rejects(store.tool('storage.commit',next,{sessionId:'synthetic',requestId:String(seq),token:tx.token,data:input(src)}),corrupt)
   await assert.rejects(api.createDocxExclusive(next,input(src),out),corrupt)
   assert(!fs.existsSync(next)&&!fs.existsSync(host.recovery))
   const parsed=await api.parseDocx(input('shared/repeat'))
   parsed.internal.originalBytes=input(src)
   const payload={parsed,finalBlocks:[{kind:'original',docxIndex:0}]}
   const z=await api.zipSavePayload(payload)
   assert(!z.ok && z.error.includes(corrupt.code))
   assert.equal(saved,0)
   assert.equal(store.get(1).ref.docId,old.ref.docId)
   assert.equal(sha(fs.readFileSync(out+'/old.docx')),sha(input('shared/repeat')))
   assert.equal(sha(fs.readFileSync(path)),sha(input(src)))
   return {oldUnchanged:true,source:sha(input(src)),allRejected:true}
 })
 store.forget(1)
}
async function titles(){
 const {blocksToPmDoc,pmDocToSavePlan,pmDocOptions}=await api.convert()
 for(const name of ['zero','original','break','nav','active','typed','styled','old-pm','marked-pm','two']){
  await run('title-'+name,async()=>{
    const src=['original','break'].includes(name)?name:'zero'
    const raw=input('fid/'+src),parsed=await api.parseDocx(raw)
    const pm=blocksToPmDoc(parsed.blocks,parsed.sections,pmDocOptions(parsed))
    pm.content[0].content[0].text='DW001测试 A 试验报告 Report'
    if(name.endsWith('-pm')){
      pm.content=JSON.parse(fs.readFileSync(p.resolve(d,'qa/fid/title.json'))).content
      if(name==='marked-pm')pm.content.at(-1).attrs.tableExitPlaceholder=true
    }else if(src!==name){
      const last={type:'docParagraph',attrs:{docxIndex:null,tableExitPlaceholder:name!=='active'}}
      if(name==='styled')last.attrs.pageBreakBefore=true
      if(name==='typed')last.content=[{type:'text',text:'Kept'}]
      if(name==='two')pm.content.push({type:'docParagraph',attrs:{docxIndex:null}})
      pm.content.push(last)
    }
    const plan=pmDocToSavePlan(pm,parsed.blocks)
    const z=await api.zipSavePayload({parsed,finalBlocks:plan.saveBlocks})
    assert(z.ok,z.error)
    write('title-'+name,new Uint8Array(z.data))
    return {source:src,blocks:plan.saveBlocks.length,changed:plan.changedCount,hash:sha(new Uint8Array(z.data))}
  })
 }
}
async function render(doc){
 const actions=await api.renderer()
 let calls=0,ok=false
 window.desktop={zipSave:async payload=>{calls++;const r=await api.zipSavePayload(structuredClone(payload));ok=r.ok;return r}}
 const bytes=await actions.buildDocBytes({editor:doc.editor,doc,inkAnnotations:[],sectionsDirty:[],pgNumDirtySections:[],
   sectionHfEdits:{},styleUpserts:{},hfVariantsDirty:[]})
 assert.equal(calls,1);assert(ok)
 return bytes
}
async function editor(){
 for(const n of inputs)await run('headless-'+n,async()=>{await assert.rejects(api.openDocument(input('shared/'+n)),corrupt)})
 await run('headless-title',()=>withDoc('shared/rich',async doc=>{
    const last=doc.editor.getJSON().content.at(-1)
    doc.editor.view.dispatch(doc.editor.state.tr.insertText('DW001测试 A ',1))
    assert.equal(last.attrs.tableExitPlaceholder,true)
    write('headless-title',await api.saveDocument(doc))
    write('active-title',await render(doc))
    const pos=doc.editor.state.doc.content.size-1
    doc.editor.view.dispatch(doc.editor.state.tr.insertText('X',pos))
    doc.editor.view.dispatch(doc.editor.state.tr.delete(pos,pos+1))
    assert.equal(doc.editor.state.doc.lastChild.attrs.tableExitPlaceholder,false)
    write('active-cleared',await render(doc))
    return {last:last.type,marker:last.attrs.tableExitPlaceholder}
 }))
 for(const name of ['rate','branches','formula-target','divergent'])for(const mode of ['headless','active']){
   const id=mode+'-'+name
   await run(id,()=>withDoc(name==='branches'?'extra/branches':'fid/'+name,async doc=>{
     const chartIndex=doc.editor.getJSON().content.findIndex(n=>n.attrs.chartDisplay)
     assert(chartIndex>=0)
     const model=()=>doc.editor.state.doc.child(chartIndex).attrs.chartDisplay
     assert.equal(model().series[0].values[0],1.8)
     if(mode==='headless'){
       const r=await api.runTool(doc,'edit_chart',{blockIndex:chartIndex,series:[{index:0,values:name==='branches'?[1.9]:[1.9,null]}]})
       assert(r.mutated,r.output)
     }else{
       const cell=doc.editor.view.dom.querySelector('.doc-chart-val[data-val="0"][data-ser="0"]')
       assert(cell,'chart DOM cell missing')
       cell.textContent='1.9'
       window.dispatchEvent(new window.Event('ai-docs-commit-tables'))
     }
     assert.equal(model().series[0].values[0],1.9)
     const save=mode==='headless'?api.saveDocument:render
     if(name==='formula-target'||name==='divergent'){
       await assert.rejects(save(doc),{code:'UNSAFE_ROUNDTRIP'})
       return {blocked:true}
     }
     const bytes=await save(doc)
     write(id,bytes)
     return {hash:sha(bytes),chartIndex}
   }))
 }
 for(const kind of ['bar','line','pie','unsupported'])await run('insert-'+kind,()=>withDoc('shared/cross',async doc=>{
   const r=await api.runTool(doc,'insert_chart',{kind,afterBlockIndex:0,title:'Rate',categories:['Alpha','Beta'],series:[{name:'Speed',values:[1.8,2.4]}]})
   if(kind==='unsupported'){assert(!r.mutated);return {rejected:true}}
   assert(r.mutated,r.output)
   const bytes=await api.saveDocument(doc)
   const re=await api.parseDocx(bytes),chart=re.blocks[1].chartDisplay
   assert.equal(chart.kind,kind);assert.equal(chart.title,'Rate')
   assert.deepEqual(chart.categories,['Alpha','Beta']);assert.deepEqual(chart.series[0].values,[1.8,2.4])
   write('insert-'+kind,bytes)
   return {kind,hash:sha(bytes)}
 }))
}
async function main(){
 await storage()
 await editor()
 await titles()
 report.resources=process.resourceUsage()
 fs.writeFileSync(out+'/checks.json',JSON.stringify(report,null,2))
 console.log('passed',Object.values(report.checks).filter(x=>x.ok).length,'/',Object.keys(report.checks).length)
}
main().catch(err=>{console.error(err);process.exitCode=1})