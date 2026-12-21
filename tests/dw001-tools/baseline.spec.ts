import {it,expect} from 'vitest'
import {wordTools} from '../../src/main/agent/tools/wordTools'
import {ToolRegistry} from '../../src/main/agent/tools/ToolRegistry'
import {setDesktopCapabilities} from '../../src/main/agent/runtime/desktopCapabilities'
it('dryRun must not invoke save', async()=>{
 const calls:string[]=[]
 setDesktopCapabilities({isDocsEditorReady:()=>true,runDocsCommandForPath:async(name:string)=>{calls.push(name); return {mutated:false}}} as any)
 const r=new ToolRegistry()
 wordTools.forEach(t=>r.registerTool(t))
 const out=await r.executeTool('docx_apply_ops',{filePath:'repeat.docx',dryRun:true,ops:[{op:'setFont',bold:true,target:{scope:'selection'}}]}, {sessionId:'s',toolCallId:'c',workspaceRoot:process.env.DW_TOOLS_DIR!})
 expect(out.isError).toBe(false)
 expect(calls).toEqual(['apply_ops'])
})
