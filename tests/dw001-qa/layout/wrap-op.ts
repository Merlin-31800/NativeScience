// Component controls only. No application grants, no model, no IPC.
import fs from 'node:fs'
import {openDocument,saveDocument,closeDocument} from '../../../src/main/docx/headless/headlessDocument'
async function main(){
 require('node:net').Socket.prototype.connect=globalThis.fetch=()=>{throw Error('offline')}
 const cold=process.argv[2]==='cold'
 const d=await openDocument(fs.readFileSync(cold?'align.docx':'wrap.docx')),e=d.editor
 const {freeze}=await import('../../../src/renderer/src/components/word/ai/writing-range')
 const {pictureNode,resolveFloat}=await import('../../../src/renderer/src/components/word/ai/floating-ops')
 const {undoDepth}=await import('@tiptap/pm/history')
 const {NodeSelection,TextSelection}=await import('@tiptap/pm/state')
 const rec:any[]=[]
 function snap(){
   const images:any[]=[]
   e.state.doc.forEach((n,pos,i)=>{
    if(n.attrs.blockType==='image'){
     const v=n.attrs
     images.push({pos,i,w:v.imageWidthPx,h:v.imageHeightPx,wrap:v.imageWrap,align:v.imageAlign})
    }
   })
   return {images,undo:undoDepth(e.state),text:e.state.doc.textContent}
 }
 function step(name,fn){
   const before=snap(), start=performance.now()
   let result,err
   try{result=fn()}catch(error){err=String(error)}
   rec.push({name,before,ms:performance.now()-start,result,err,after:snap()})
 }
 const first=snap().images[0]
 if(!cold){
   step('control-text',()=>{
     e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc,1,3)))
     return freeze(e).kind
   })
   step('selected-image',()=>{
     e.view.dispatch(e.state.tr.setSelection(NodeSelection.create(e.state.doc,first.pos)))
     return freeze(e).kind
   })
   const params={op:'setImageProperties',target:{blockIndexes:[first.i]},align:'right',widthPx:7*96/2.54}
   for (const key of ['wrap','imageWrap','float']){
     step('unsupported-'+key,()=>d.mods.ops.executeOps(e,[{...params,[key]:key==='float'?{wrap:'square',x:0,y:0}:'square-right'}]))
   }
   step('align-only',()=>d.mods.ops.executeOps(e,[params]))
   fs.writeFileSync('align.docx',await saveDocument(d),{flag:'wx'})
   for(const kind of ['inline','square','topAndBottom','behind','inFront','tight','through']){
     step('new-'+kind,()=>{
       const opts=kind==='inline'?{}:resolveFloat({anchor:'margin',x:'3cm',y:0,wrap:kind})
       if('error' in opts)return opts
       const source=e.state.doc.child(first.i).attrs.imageDataUrl
       if(!source?.startsWith('data:image/png;base64,'))throw Error('fixture source')
       const p=pictureNode({base64:source.split(',')[1],mime:'image/png',naturalWidth:32,naturalHeight:16,width:'7cm',...opts})
       if('error' in p)return p
       const a=p.node.attrs
       return {w:p.widthPx,h:p.heightPx,wrap:a.imageWrap??'inline',x:a.imageOffsetXEmu??null}
     })
   }
 }else step('reopen',()=>true)
 fs.writeFileSync((cold?'cold':'run')+'.json',JSON.stringify(rec,null,2),{flag:'wx'})
 closeDocument(d)
}
main().catch(e=>{console.error(e);process.exitCode=1})
