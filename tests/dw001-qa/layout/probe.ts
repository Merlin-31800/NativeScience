import fs from 'node:fs'
import {openDocument,saveDocument,closeDocument} from '../../../src/main/docx/headless/headlessDocument'
const cold=process.argv[2]==='cold'
async function main(){
 require('node:net').Socket.prototype.connect=function(){throw Error('network prohibited')}
 globalThis.fetch=async()=>{throw Error('network prohibited')}
 const out:any[]=[]
 function note(name,fn,e){
   const before=e.state.doc, h=history.undoDepth(e.state), start=performance.now()
   let x,err
   try{x=fn()}catch(error){err={msg:String(error),stack:error.stack}}
   out.push({name,ms:performance.now()-start,x,err,changed:!before.eq(e.state.doc),undo:[h,history.undoDepth(e.state)]})
   return x
 }
 const file=(k)=>k+(cold?'-out':'')+'.docx'
 const first=await openDocument(fs.readFileSync(file('format')))
 const history=await import('@tiptap/pm/history')
 const {formatSelection}=await import('../../../src/renderer/src/components/word/ai/format-values')
 const {parts}=await import('../../../src/renderer/src/components/word/ai/writing-range')
 const {textPatch}=await import('../../../src/renderer/src/components/word/ai/format-ops')
 const {tablePage,tablePatch}=await import('../../../src/renderer/src/components/word/ai/format-tables')
 function req(e,k,op?,dry=false,fromOverride?){
  let from=0;for(let j=0;j<k;j++)from+=e.state.doc.child(j).nodeSize
  const node=e.state.doc.child(k), table=node.type.name==='docTable'
  const to=from+node.nodeSize-(table?0:1)
  return {requestId:'layer'+k,ref:{docId:'fixture',generation:1,workspaceId:'layer',revision:0},target:{kind:'anchor',anchor:{kind:table?'cell':'range',storyId:'body',from:fromOverride??from+(table?0:1),to}},args:op?{ops:[op],...(dry?{dryRun:true}:{})}:{}}
 }
 const ed=first.editor
 function text(name,k,op?,dry=false){
   const i=req(ed,k,op,dry),a=i.target.anchor
   return note(name,()=>op?textPatch(ed,i,parts(ed.state.doc,a.from,a.to),false):formatSelection(ed,parts(ed.state.doc,a.from,a.to),i),ed)
 }
 const target={scope:'selection'}, set={op:'setFont',target,fontSize:16}
 text('inherit',0);text('direct',1);text('mixed',2)
 if(!cold){
  text('already',0,{...set,fontFamily:'黑体'});text('preview',1,set,true)
  text('commit',1,set);text('readback',1);text('repeat',1,set)
  fs.writeFileSync('format-out.docx',await saveDocument(first),{flag:'wx'})
 }
 closeDocument(first)
 for(const name of ['adjacent','gap']){
   const d=await openDocument(fs.readFileSync(file(name))), e=d.editor
   const src=(n:number)=>d.parsed.blocks[n]?.table
   const op={op:'setThreeLineTable',target,headerRows:2}
   note(name+'-grid',()=>tablePage(e,req(e,0),src),e)
   if(!cold){
    for(const [label,i] of [['bad',req(e,0,op,false,-1)],['cross',req(e,0,{...op,headerRows:1})],['preview',req(e,0,op,true)],['apply',req(e,0,op)],['repeat',req(e,0,op)]])
     note(name+'-'+label,()=>tablePatch(e,i,false,src),e)
    fs.writeFileSync(name+'-out.docx',await saveDocument(d),{flag:'wx'})
   }
   closeDocument(d)
   if(cold)continue
   for(const row of [-1,0,1,3,4]){
    const test=await openDocument(fs.readFileSync(file(name))), te=test.editor
    const fn=(kind,n)=>test.mods.ops.executeOps(te,[{op:kind,row:n,target:{blockIndexes:[0]}}])
    const res=note(name+'-row'+row,()=>fn('insertTableRow',row),te)
    if(res?.ok){
     fs.writeFileSync(name+'-row'+row+'.docx',await saveDocument(test),{flag:'wx'})
     note(name+'-remove'+row,()=>fn('deleteTableRow',row+1),te)
     fs.writeFileSync(name+'-undo'+row+'.docx',await saveDocument(test),{flag:'wx'})
    }
    closeDocument(test)
   }
 }
 fs.writeFileSync(cold?'cold.json':'run.json',JSON.stringify(out,null,2))
 console.log(out.map(x=>x.name+':'+(x.err?.msg??x.x?.status??x.x?.ok??x.x?.fontSizeStatus??'?')).join(' '))
}
main().catch(e=>{console.error(e);process.exitCode=1})
