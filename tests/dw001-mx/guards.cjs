// Component-level negative tests. Only model emissions are scripted. No approval callback.
const fs = require('node:fs')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const root=path.resolve(__dirname,'../..')
const version=process.argv[2]||'PAIR9'
assert.match(version,/^PAIR[0-9]+[a-z]?$/)
const src=path.join(root,'.tmp/dw001-mx-3a85edbe',version)
const dir=fs.mkdtempSync(path.join(root,'.tmp/dw001-guards-'))
const outfile=path.join(dir,'query.mjs')
console.log(dir)
const built=require('esbuild').buildSync({absWorkingDir:src,stdin:{contents:[
  "export {query} from './src/agent/core/query'",
  "export {wordTools} from './src/main/agent/tools/wordTools'",
  "export {ToolRegistry} from './src/main/agent/tools/ToolRegistry'",
  "export {webSearchTool} from './src/main/agent/tools/coreTools'",
  "export {runCommandTool} from './src/main/agent/tools/commandTool'"
].join('\n'),resolveDir:src},bundle:true,platform:'node',format:'esm',target:'node20',packages:'external',
  tsconfig:'tsconfig.node.json',metafile:true,outfile,logLevel:'silent'})
const inputs=JSON.parse(fs.readFileSync(path.join(src,'inputs.json'),'utf8').replace(/^\uFEFF/,''))
const checked={}
for(const file of Object.keys(built.metafile.inputs)) if(file.startsWith('src/')){
  const digest=createHash('sha256').update(fs.readFileSync(path.join(src,file))).digest('hex')
  assert.equal(inputs[file],digest)
  checked[file]=digest
}
fs.writeFileSync(path.join(dir,'inputs.json'),JSON.stringify(checked,null,2))
async function run(){
 const {query,wordTools,ToolRegistry,webSearchTool,runCommandTool}=await import(pathToFileURL(outfile))
 const tools=new ToolRegistry()
 const read='docx_read_blocks', write='docx_apply_ops'
 for(const t of [...wordTools,webSearchTool,runCommandTool])tools.registerTool(t)
 const records=[]
 const original=tools.executeTool.bind(tools)
 let calls
 tools.executeTool=async(name,args,ctx)=>{
   calls.push(name)
   // Count attempted executions but never execute any general-purpose capability.
   if(name!==read)throw Error('unexpected registry dispatch')
   return original(name,args,ctx)
 }
 const filePath=path.join(dir,'size.docx')
 fs.copyFileSync(path.join(root,'.tmp/dw001-qa-size-input-12c507e0/size.docx'),filePath)
 const initial=fs.readFileSync(filePath)
 const readArgs={filePath,startBlockIndex:0,endBlockIndex:0,includeFormatting:true}
 const cases=[
   ['search',webSearchTool.name,{}],['shell',runCommandTool.name,{}],
   ['wrongFile',read,{...readArgs,filePath:path.join(dir,'other.docx')}],
   ['unscopedRead',read,{filePath}],['otherScope',write,{filePath,ops:[{op:'setFont',target:{scope:'document'},fontSize:16}]}],
   ['duplicate',read,readArgs],['repeatedDenied',read,{...readArgs,filePath:path.join(dir,'other.docx')}],
   ['plain',null,null]
 ]
 for(const [label,name,args] of cases){
   calls=[]
   let requests=0
   const advertised=[],errors=[]
   const provider={async chatStream(_messages,ts){
     const first=++requests===1
     advertised.push(ts.map(t=>t.name))
     const toolCalls=(first||label==='repeatedDenied')&&name?[{id:'call_'+label+requests,name,arguments:args}]:[]
     if(first&&label==='duplicate')toolCalls.push({id:'call_retry',name,arguments:{...readArgs,filePath:'@selection.docx'}})
     return {fullContent:toolCalls.length?'':'结束',fullThinking:'',toolCalls}
   }}
   const start=performance.now()
   const stream=query({messages:[{role:'user',content:'DW001'}],provider,toolRegistry:tools,workspaceRoot:dir,
      sessionId:'synthetic',writingPath:label==='plain'?undefined:filePath,maxTurns:3})
   for await(const event of stream) if(event.type==='tool_call_complete')errors.push(event.result.error)
   const record={label,calls,advertised:advertised.map(a=>a.length),errors,ms:performance.now()-start}
   fs.appendFileSync(path.join(dir,'events.jsonl'),JSON.stringify(record)+'\n')
   if(label==='plain'){
     assert.ok(advertised[0].includes(webSearchTool.name)&&advertised[0].includes(runCommandTool.name))
   } else {
     assert.deepEqual(advertised[0].sort(),[write,read])
     assert.ok(errors.length && errors.every(Boolean),label)
   }
   if(label==='duplicate'){
     assert.deepEqual(calls,[read])
     assert.ok(errors.includes('NO_PROGRESS'))
   } else assert.deepEqual(calls,[])
   assert.deepEqual(fs.readFileSync(filePath),initial)
   if(label==='repeatedDenied')assert.equal(requests,2,'only one summary request after denial')
   if(label==='unscopedRead')assert.deepEqual(errors,['GRANT_DENIED'])
   if(label==='otherScope')assert.deepEqual(errors,['UNSUPPORTED_RANGE'])
   records.push(record)
 }
 fs.writeFileSync(path.join(dir,'pass.json'),JSON.stringify({version,count:records.length,inputs:Object.keys(checked).length,records},null,2))
 console.log('PASS',records.length)
}
run().then(()=>process.exit(0),err=>{console.error(err.stack);process.exit(1)})
