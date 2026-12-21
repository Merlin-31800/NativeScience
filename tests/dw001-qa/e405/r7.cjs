'use strict'
const fs=require('fs'),p=require('path'),cp=require('child_process'),assert=require('node:assert/strict'),crypto=require('crypto')
const root=p.resolve(__dirname,'../../..'),driver=p.join(root,'tests/dw001-mx/loopback.cjs')
const src=fs.readFileSync(p.join(root,'.tmp/dw001-qa-p9-Rdjrid/isolated-driver.cjs')),pin='7b9df3dda4f6eaac20cb00ecd35f6acd99334e72ba86dd8fa0cc816dbc2796a1'
assert.equal(crypto.createHash('sha256').update(src).digest('hex'),pin)
assert.equal(fs.realpathSync(p.join(root,'.tmp')),p.join(root,'.tmp'))
const mod=new (require('module').Module)(driver)
mod.filename=driver
const variant=process.argv[2]||'sequence';assert(['sequence','reject','wrong-block','reverse','multi','multiRev','multiClose','multiSession','reselect','stop'].includes(variant))
const code=src.toString().replace("dw001-qa-p9-","dw001-qa-r7-").replace("['reselect','stop']","['reselect','stop','multiClose','multiSession']").replace('sha(fs.readFileSync(__filename))',JSON.stringify(pin))
process.env.DW_QA_VARIANT=variant
assert(code.includes("'dw001-qa-r7-'"))
mod._compile(code,driver)
;(async()=>{
 const a=await mod.exports.start(['sequence','reject','wrong-block'].includes(variant)?variant:'read')
 try{
  console.log(a.dir)
  fs.writeFileSync(p.join(a.dir,'isolated-driver.cjs'),code,{flag:'wx'})
  fs.mkdirSync(p.join(a.dir,'tmp'))
  fs.writeFileSync(p.join(a.dir,'variant.txt'),variant,{flag:'wx'})
  if(variant.startsWith('multi')){
   const r=fs.readFileSync(p.resolve(__dirname,'../shared/repeat.docx'));assert.equal(crypto.createHash('sha256').update(r).digest('hex'),'4107710d6749f7d92f6aea5e1f8e1c6f5dad9fcec453be03f1d06ae425addcf1')
   fs.writeFileSync(p.join(a.workspace,'other.docx'),r,{flag:'wx'})
  }
  const {SystemRoot,SystemDrive}=process.env,env={SystemRoot,SystemDrive,WINDIR:SystemRoot,HOME:a.home,USERPROFILE:a.home,PATH:SystemRoot+'\\System32',TEMP:p.join(a.dir,'tmp'),TMP:p.join(a.dir,'tmp'),NO_PROXY:'127.0.0.1'}
  const child=cp.spawn(p.join(SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NonInteractive','-NoProfile','-ExecutionPolicy','RemoteSigned','-File',p.join(__dirname,'r7.ps1'),p.basename(a.dir)],{env,windowsHide:true,stdio:'inherit',cwd:a.dir})
  process.exitCode=await new Promise((yes,no)=>{child.on('error',no);child.on('close',c=>yes(c??2))})
 }finally{a.close()}
})().catch(e=>{console.error(e.message);process.exitCode=2})
