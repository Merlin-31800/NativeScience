 if(!cold){
   const combo=await openDocument(fs.readFileSync('combo.docx')),e=combo.editor
   const i=req(e,1,{...set,bold:true,color:'#FF0000'}),a=i.target.anchor
   const b=()=>parts(e.state.doc,a.from,a.to)
   note('para-only',()=>formatSelection(e,b(),{...i,args:{fields:['paragraph']}}),e)
   note('combo-before',()=>formatSelection(e,b(),i),e)
   note('combo-apply',()=>textPatch(e,i,b(),false),e)
   note('combo-after',()=>formatSelection(e,b(),i),e)
   fs.writeFileSync('combo-out.docx',await saveDocument(combo),{flag:'wx'})
   closeDocument(combo)
   const op={op:'setThreeLineTable',target,headerRows:2}
   for(const k of ['vertical','missing','inherited']){
     let d
     try{
       d=await openDocument(fs.readFileSync(k+'.docx'))
       const t=d.editor,src=(n:number)=>d.parsed.blocks[n]?.table
       note(k+'-grid',()=>tablePage(t,req(t,0),src),t)
       note(k+'-apply',()=>tablePatch(t,req(t,0,op),false,src),t)
       fs.writeFileSync(k+'-out.docx',await saveDocument(d),{flag:'wx'})
     }catch(err){out.push({name:k+'-error',err:{msg:String(err),stack:err.stack}})}
     finally{if(d)closeDocument(d)}
   }
   for(const label of ['adjacent','gap']){
     const d=await openDocument(fs.readFileSync(label+'.docx')),t=d.editor,src=(n:number)=>d.parsed.blocks[n]?.table
     const old=req(t,label==='gap'?2:1,op),original=t.state.doc
     const dispatch=tr=>t.view.dispatch(tr)
     note(label+'-insert',()=>t===d.editor&&d.mods.ops.executeOps(t,[{op:'insertTableRow',row:1,target:{blockIndexes:[0]}}]),t)
     const inserted=t.state.doc
     note(label+'-stale',()=>tablePatch(t,old,true,src),t)
     note(label+'-undo',()=>({ok:history.undo(t.state,dispatch),equal:t.state.doc.eq(original)}),t)
     note(label+'-redo',()=>({ok:history.redo(t.state,dispatch),equal:t.state.doc.eq(inserted)}),t)
     closeDocument(d)
   }
 }
