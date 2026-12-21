'use strict'
const fs=require('fs'),path=require('path'),es=require('esbuild'),assert=require('assert/strict')
const root=process.cwd(),sha=n=>require('crypto').createHash('sha256').update(fs.readFileSync(n)).digest('hex')
assert(/^dw001-qa-dx-[a-z0-9-]+$/.test(path.basename(root)))
assert(['8b651c02d1d8574e159d58564a4b14e7fa794ace8286d4a5f449da0b54ce78da','3ddbd46df99b3c72a71f7396f1cbae6657cbf8686044b4c3bd22b56305b8c783'].includes(sha('seal.json')))
const seal=JSON.parse(fs.readFileSync('seal.json'))
const verify=()=>Object.entries(seal).forEach(([f,h])=>assert.equal(sha(f),h,f))
const out=process.argv[2];assert(/^bin\d+$/.test(out));verify();fs.mkdirSync(out)
const meta={version:es.version,node:process.version,inputs:{},outputs:{}}
for(const [name,platform,contents] of [
 ['core.cjs','node',"export * from './src/main/docx/storage';export * from './src/main/docx/docs-zip-save';export * from './src/main/docx/headless/headlessDocument';export * from './src/packages/docx-engine'"],
 ['entry.js','browser',fs.readFileSync(path.join(__dirname,'pair-ui.ts'),'utf8')]]){
 const opts={bundle:true,stdin:{contents,resolveDir:root,loader:'ts'},platform,metafile:true,outline:false,define:{'process.env.NODE_ENV':'"production"'},outfile:out+'/'+name,
 tsconfigRaw:{compilerOptions:{baseUrl:'.',paths:{'@shared/*':['src/shared/*'],'@genoffice/*':['src/packages/*']}}}}
 delete opts.outline
 if(platform==='node'){opts.packages='external';opts.supported={'dynamic-import':false}}
 const b=es.buildSync(opts)
 meta.inputs[name]={}
 for(const k in b.metafile.inputs){
  if(k==='<stdin>')continue
  const file=path.resolve(k)
  if(file.includes(path.sep+'node_modules'+path.sep))continue
  assert(seal[k],k);meta.inputs[name][k]=sha(k)
 }
 meta.outputs[name]=sha(opts.outfile)
}
verify()
fs.writeFileSync(out+'/meta.json',JSON.stringify(meta,null,1))
console.log(meta.outputs,Object.keys(meta.inputs['entry.js']).length,Object.keys(meta.inputs['core.cjs']).length)
