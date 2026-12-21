'use strict'
const fs=require('fs'),p=require('path'),cp=require('child_process'),assert=require('node:assert/strict'),crypto=require('crypto')
const root=p.resolve(__dirname,'../../..'),driver=p.join(root,'tests/dw001-mx/loopback.cjs')
const src=fs.readFileSync(driver),pin='14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1'
assert.equal(crypto.createHash('sha256').update(src).digest('hex'),pin)
assert.equal(fs.realpathSync(p.join(root,'.tmp')),p.join(root,'.tmp'))
const mod=new (require('module').Module)(driver)
mod.filename=driver
const variant=process.argv[2]||'sequence';assert(['sequence','reject','wrong-block','format','format15','mixed','adjacent','gap','retry','wrong-file','ordinary','stop','redoClose'].includes(variant))
const code=src.toString().replace("'dw001-loopback-'","'dw001-qa-p11-'")
 .replace('const messages = body.messages',`audit('catalog',{names,visible:(body.tools??[]).filter(t=>t.function?.name?.startsWith('docx_')).map(t=>t.function.name)})
    const messages = body.messages`)
 .replace('const message={role:',`if(['reselect','stop'].includes(process.env.DW_QA_VARIANT)&&body.tools?.length&&!index){
        audit('held')
        const start=Date.now()
        while(!fs.existsSync(path.join(dir,'release-test-model'))&&Date.now()-start<6500)await new Promise(r=>setTimeout(r,20))
        if(!fs.existsSync(path.join(dir,'release-test-model')))return fail(408)
        audit('released')
      }
      const message={role:`)
process.env.DW_QA_VARIANT=variant
assert(code.includes("'dw001-qa-p11-'"))
mod._compile(code,driver)
;(async()=>{
 const a=await mod.exports.start(variant==='redoClose'?'adjacent':['ordinary','stop'].includes(variant)?'read':variant)
 try{
  console.log(a.dir)
  fs.writeFileSync(p.join(a.dir,'isolated-driver.cjs'),code,{flag:'wx'})
  fs.mkdirSync(p.join(a.dir,'tmp'))
  fs.writeFileSync(p.join(a.dir,'variant.txt'),variant,{flag:'wx'})
  const {SystemRoot,SystemDrive}=process.env,env={SystemRoot,SystemDrive,WINDIR:SystemRoot,HOME:a.home,USERPROFILE:a.home,PATH:SystemRoot+'\\System32',TEMP:p.join(a.dir,'tmp'),TMP:p.join(a.dir,'tmp'),NO_PROXY:'127.0.0.1'}
  const child=cp.spawn(p.join(SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NonInteractive','-NoProfile','-ExecutionPolicy','RemoteSigned','-File',p.join(__dirname,'p11.ps1'),p.basename(a.dir)],{env,windowsHide:true,stdio:'inherit',cwd:a.dir})
  process.exitCode=await new Promise((yes,no)=>{child.on('error',no);child.on('close',c=>yes(c??2))})
 }finally{a.close()}
})().catch(e=>{console.error(e.message);process.exitCode=2})
