import {Editor} from '@tiptap/core'
import {editorExtensions} from './src/renderer/src/components/word/editor/extensions'
import * as actions from './src/renderer/src/components/word/file-actions'
import {isDocDirty} from './src/renderer/src/components/word/doc-dirty'
import {waitForFullContent} from './src/renderer/src/components/word/phased-content'
const dirtyRef={current:false}
const e=new Editor({element:document.getElementById('doc')!,extensions:editorExtensions,onUpdate(){dirtyRef.current=true}})
const ctx:any=new Proxy({editor:e,dirtyRef,saveIncompleteRef:{current:false},saveInFlightRef:{current:false},
 writingScope:{sessionId:'qa',workspaceId:'qa'},currentContext:()=>ctx,pendingInput:()=>false,onWriteProtectionLoaded:()=>{},
 setStatus:(v:any)=>ctx.status=v,setDoc:(v:any)=>ctx.doc=typeof v==='function'?v(ctx.doc):v},
 {get(o:any,k:string){if(typeof k==='string'&&k.startsWith('set')&&!(k in o))return (v:any)=>{const n=k[3].toLowerCase()+k.slice(4);o[n]=typeof v==='function'?v(o[n]):v}
 return o[k]}})
const events:any[]=[]
let task:any
function save(as=false,auto=false){task=actions.save(ctx,as,auto);return task}
document.getElementById('save')!.onclick=()=>save()
for(const name of ['keydown','click','beforeinput','input'])document.addEventListener(name,(ev:any)=>{
 events.push([name,ev.key||ev.data,ev.isTrusted,e.state.selection.from,e.state.selection.to])
 if(name==='keydown'&&ev.ctrlKey&&ev.key.toLowerCase()==='s'){ev.preventDefault();save()}
},true)
window.qa={e,events,save,wait:async()=>await task,
 async open(path:string){const r=await actions.openWriting(ctx,{...ctx.writingScope,requestId:crypto.randomUUID(),mode:'path',path})
 if(r.ok)await waitForFullContent()
 return {ok:r.ok,code:r.code,status:ctx.status}},
 state(){const doc=e.state.doc,bold:any[]=[]
 doc.descendants((n,p)=>{if(n.isText&&n.marks.some(m=>m.type.name==='bold'))bold.push([p,n.text])})
 return {file:ctx.doc.filePath.split(/[\\/]/).at(-1),text:e.getText(),dirty:!!isDocDirty(ctx),undo:e.can().undo(),redo:e.can().redo(),
 pm:[e.state.selection.anchor,e.state.selection.head],blocks:doc.childCount,tail:[doc.lastChild.type.name,doc.lastChild.attrs.tableExitPlaceholder,doc.lastChild.textContent],
 chart:e.getJSON().content.filter(n=>n.attrs?.chartDisplay).map(n=>n.attrs.chartDisplay.series[0].values),
 bold,status:ctx.status,ref:actions.getWritingRef(ctx),keyCount:events.length,focus:document.activeElement?.className,view:[innerWidth,innerHeight,devicePixelRatio]}}
}
