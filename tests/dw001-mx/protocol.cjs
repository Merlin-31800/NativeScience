const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),{pathToFileURL}=require('node:url')
const pair=path.resolve('.tmp/dw001-mx-3a85edbe/PAIR10')
const dir=fs.mkdtempSync(path.resolve('.tmp/dw001-mx-protocol-'))
console.log(dir)
const outfile=path.join(dir,'provider.mjs')
const built=require('esbuild').buildSync({absWorkingDir:pair,stdin:{contents:"export {createProvider} from './src/main/agent/providers/ProviderFactory';export {normalizeDesktopConfig} from './src/shared/modelSettings';export {wordTools} from './src/main/agent/tools/wordTools'",resolveDir:pair},bundle:true,platform:'node',format:'esm',target:'node20',packages:'external',tsconfig:'tsconfig.node.json',metafile:true,outfile,logLevel:'silent'})
fs.writeFileSync(path.join(dir,'inputs.json'),JSON.stringify(Object.keys(built.metafile.inputs)))
;(async()=>{
 const {createProvider,normalizeDesktopConfig,wordTools}=await import(pathToFileURL(outfile))
 const evidence=[]
 for (const scenario of ['sequence','reject','wrong-block','read','format','format15','mixed','adjacent','gap','retry','wrong-file']) {
   const h=await require('./loopback.cjs').start(scenario)
   try{
     const config=normalizeDesktopConfig(JSON.parse(fs.readFileSync(path.join(h.userData,'agent-config.json'))))
     assert.equal(config.baseURL,h.baseURL)
     assert.equal(config.activeModelId,h.model)
     const p=createProvider(config)
     const messages=[{role:'user',content:h.prompt}]
     const result=await p.chatStream(messages,wordTools,()=>{},AbortSignal.timeout(6000))
     assert.equal(result.toolCalls.length,1)
     const c=result.toolCalls[0]
     const logs=fs.readFileSync(path.join(h.dir,'events.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s))
     assert.equal(logs.at(-1).toolCallId,c.id)
     assert.equal(c.name,scenario==='reject'?'docx_apply_ops':'docx_read_blocks')
     assert.equal(c.arguments.filePath,scenario==='wrong-file'?path.join(h.workspace,'other.docx'):h.filePath)
     if(scenario!=='reject')assert.equal(c.arguments.startBlockIndex,['wrong-block','format15'].includes(scenario)?1:['mixed','gap'].includes(scenario)?2:0)
     else assert.equal(c.arguments.ops[0].fontSize,16)
     const dup=await p.chatStream(messages,wordTools,()=>{},AbortSignal.timeout(6000))
     assert.equal(dup.toolCalls.length,0)
     evidence.push({scenario,dir:h.dir,provider:p.constructor.name,tool:c.name,toolCallId:c.id,missingReceiptStopped:true})
   } finally {h.close()}
 }
 fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify(evidence,null,2))
 console.log(evidence.length,'model transport probes, no tool executed')
})().then(()=>process.exit(0),e=>{console.error(e.stack);process.exit(1)})
