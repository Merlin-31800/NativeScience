'use strict'
const fs=require('node:fs'), p=require('node:path'), build=require('esbuild').buildSync
const sha=b=>require('crypto').createHash('sha256').update(b).digest('hex')
const project=p.resolve(__dirname,'../../..'), d=fs.mkdtempSync(p.join(project,'.tmp/dw001-qa-fmt-'))
console.log(d)
const files=JSON.parse(fs.readFileSync(p.join(__dirname,'inputs','files.json')))
for(const [f,x] of Object.entries(files)){
 const b=fs.readFileSync(p.join(__dirname,'inputs',f)); if(sha(b)!==x.sha256)throw Error(f)
 fs.writeFileSync(p.join(d,f),b,{flag:'wx'})
}
const alias={'@shared':p.join(project,'src/shared'),'@renderer':p.join(project,'src/renderer/src')}
for(const id of ['docx-engine','font-metrics','ui','i18n','electron-utils','ai-provider','agent-core'])alias['@genoffice/'+id]=p.join(project,'src/packages',id)
const opts={absWorkingDir:project,bundle:true,format:'cjs',platform:'node',packages:'external',alias,metafile:true,target:'node22',supported:{'dynamic-import':false},write:false,logLevel:'silent',entryPoints:[p.join(__dirname,'probe.ts')],define:{'import.meta.env.DEV':'false','import.meta.env.PROD':'true'},loader:{'.ttf':'empty','.css':'empty'}}
const first=build(opts)
const pins=Object.fromEntries(Object.keys(first.metafile.inputs).map(k=>[k,sha(fs.readFileSync(p.resolve(project,k)))]))
const b=build(opts).outputFiles[0].contents
if(sha(b)!==sha(first.outputFiles[0].contents)||Object.entries(pins).some(([k,v])=>sha(fs.readFileSync(p.resolve(project,k)))!==v))throw Error('drift')
fs.writeFileSync(p.join(d,'probe.cjs'),b)
fs.writeFileSync(p.join(d,'manifest.json'),JSON.stringify({pins,sha:sha(b),inputs:files},null,2))
const env={SystemRoot:process.env.SystemRoot,USERPROFILE:d,HOME:d,TEMP:d,TMP:d,APPDATA:d,LOCALAPPDATA:d,NEXUS_TEST_USERDATA:d,NODE_ENV:'production'}
for(const mode of ['run','cold']){
 const child=require('child_process').spawnSync(process.execPath,['--no-warnings','--no-addons','probe.cjs',mode],{cwd:d,env,windowsHide:true,timeout:30000,encoding:'utf8'})
 const s=child.stdout+child.stderr
 fs.writeFileSync(p.join(d,mode+'.log'),s)
 console.log(mode,child.status,s.slice(-1000));if(child.status!==0)process.exit(2)
}

