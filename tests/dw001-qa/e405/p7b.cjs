'use strict'
const fs=require('fs'),p=require('path'),cp=require('child_process'),assert=require('node:assert/strict'),crypto=require('crypto')
const root=p.resolve(__dirname,'../../..'),driver=p.join(root,'tests/dw001-mx/loopback.cjs')
const src=fs.readFileSync(driver),pin='ca10a7c7230d15dc87dd1b68871eacb0c1d75bfbae73da2ddbed5ff1c8cde3d8'
assert.equal(crypto.createHash('sha256').update(src).digest('hex'),pin)
assert.equal(fs.realpathSync(p.join(root,'.tmp')),p.join(root,'.tmp'))
const mod=new (require('module').Module)(driver)
mod.filename=driver
const code=src.toString().replace("'dw001-loopback-'","'dw001-qa-p7b-'")
assert(code.includes("'dw001-qa-p7b-'"))
mod._compile(code,driver)
;(async()=>{
 const a=await mod.exports.start(process.argv[2]||'sequence')
 try{
  console.log(a.dir)
  fs.writeFileSync(p.join(a.dir,'isolated-driver.cjs'),code,{flag:'wx'})
  fs.mkdirSync(p.join(a.dir,'tmp'))
  const {SystemRoot,SystemDrive}=process.env,env={SystemRoot,SystemDrive,WINDIR:SystemRoot,HOME:a.home,USERPROFILE:a.home,PATH:SystemRoot+'\\System32',TEMP:p.join(a.dir,'tmp'),TMP:p.join(a.dir,'tmp'),NO_PROXY:'127.0.0.1'}
  const child=cp.spawn(p.join(SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NonInteractive','-NoProfile','-ExecutionPolicy','RemoteSigned','-File',p.join(__dirname,'p7b.ps1'),p.basename(a.dir)],{env,windowsHide:true,stdio:'inherit',cwd:a.dir})
  process.exitCode=await new Promise((yes,no)=>{child.on('error',no);child.on('close',c=>yes(c??2))})
 }finally{a.close()}
})().catch(e=>{console.error(e.message);process.exitCode=2})
