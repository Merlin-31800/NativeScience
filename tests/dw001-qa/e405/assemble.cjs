const fs=require('fs'),p=require('path'),es=require('esbuild'),a=require('assert/strict')
const dir=process.cwd(),root=p.resolve(dir,'../..'),wr=p.resolve(root,'.tmp/dw001-wr-4c45c32d'),pa=p.resolve(root,'.tmp/dw001-mx-3a85edbe'),p1=p.join(pa,'PAIR1'),p2=p.join(pa,'PAIR2')
a(/^dw001-qa-assembled-/.test(p.basename(dir)))
const read=f=>fs.readFileSync(f),sha=b=>require('crypto').createHash('sha256').update(b).digest('hex'),json=f=>JSON.parse(read(f).toString().replace(/^\uFEFF/,''))
async function build(id){
 const output=p.join(dir,id),mx=id.startsWith('mx'),second=id==='mx2',record={inputs:{},files:{},missing:[],fallback:[]}
 const run=p.join(wr,'run-'+({wr8:'fag587',multi:'hADnYS',wr7:'RaCAQV',wr6:'b1TCeL',wr5:'WbtDjt',wr1:'QfzLhx',wr2:'SNVpde',wr3:'G1MLaC',wr4:'l5ROjY',story:'rQM5ru'})[id])
 const d=mx?null:json(p.join(run,'loaded.json'))
 const index=mx?json(p.join(second?p2:p1,'inputs.json')):d.inputs
 const files=new Map(),proj=mx?root:wr
 for(let [k,h] of Object.entries(index)){
 const f=p.resolve(root,k),rel=p.relative(root,f)
 a(!rel.startsWith('..')&&!rel.includes('\\ee\\')&&!rel.includes('.env'))
 const options=mx?[p.join(second?p2:p1,rel)]:[p.join(run,p.basename(f)),p.join(wr,id==='story'?'wr4':id,p.basename(f)),p.join(p1,rel),p.join(p2,rel),p.join(pa,'PAIR3',rel),f]
 let src=options.find(x=>fs.existsSync(x)&&sha(read(x))===h)
 if(!src&&id==='wr3'&&h.startsWith('8ee0078c')){src=p.join(p2,rel);h=sha(read(src));a(h.startsWith('6813d938'));record.fallback.push([rel,h])}
 if(!src&&['wr7','multi','wr8'].includes(id)&&h.startsWith('2bacf820')&&p.basename(f)==='Ribbon.tsx'){record.fallback.push(['metadata only',rel,h]);continue}
 if(!src){record.missing.push(rel);continue}
 files.set(f,[src,h])
 }
 if(record.missing.length)throw Error(JSON.stringify(record.missing.slice(0,10)))
 const defs={absWorkingDir:proj,bundle:true,write:false,metafile:true,plugins:[{name:'qa',setup(b){b.onLoad({filter:/./},({path:f})=>{
 let match=files.get(f)||(!mx&&f.includes('components'+p.sep+'word'+p.sep)?files.get(p.join(wr,'stage',p.basename(f))):null)
 if(mx&&!match&&!second){
 const key=p.relative(root,f).split(p.sep).join('/')
 a(['src/shared/agentHostProtocol.ts','src/shared/paths.ts','src/main/host/killTree.ts'].includes(key),key)
 const h=json(p.join(root,'.tmp/dw001-mx-D4p8KB/inputs.json'))[key]
 a(h);match=[p.join(p2,key),h];record.fallback.push([key,h])
 }
 a(match,f)
 const [src,h]=match,contents=read(src);a.equal(sha(contents),h);record.inputs[p.relative(root,f)]=[p.relative(root,src),h]
 return {contents,loader:({'.mjs':'js','.cjs':'js','.ttf':'dataurl','.woff2':'dataurl'})[p.extname(f)]||p.extname(f).slice(1)}
 })}}]}
 const options=mx?{stdin:{contents:"export {AgentHostClient} from './src/main/host/AgentHostClient';export {DocxStorage} from './src/main/docx/storage';export {installDocsBridge,waitForReady} from './src/main/docx/docsBridge'",resolveDir:root,loader:'ts'},format:'esm',banner:{js:"import {createRequire as QARequire} from 'node:module';const require=QARequire(import.meta.url);"},outfile:p.join(output,'bridge.mjs'),platform:'node',packages:'external'}:{entryPoints:['entry.tsx'],platform:'browser',define:{'process.env.NODE_ENV':'"production"'},jsx:'automatic',tsconfig:'../../tsconfig.web.json',outfile:p.join(output,'entry.js'),loader:{'.woff2':'dataurl','.ttf':'dataurl'}}
 const result=await es.build({...defs,...options})
 fs.mkdirSync(output)
 function emit(k,b){fs.writeFileSync(p.join(output,k),b,{flag:'wx'});record.files[k]=sha(b)}
 for(let f of result.outputFiles)emit(p.basename(f.path),f.contents)
 if(!mx){
 emit('index.html',read(p.join(run,'index.html')))
 record.match=[d.bundle===record.files['entry.js'],d.css===record.files['entry.css']]
 }
 fs.writeFileSync(p.join(output,'manifest.json'),JSON.stringify(record,null,2))
 console.log(id,Object.keys(record.inputs).length,record.match,record.files)
}
;(async()=>{for(const id of process.argv.slice(2)){try{await build(id)}catch(e){console.error(id,String(e).slice(0,380))}}})()
