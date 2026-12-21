// Independent open + explicit save with no table command. Only use the frozen local QA bundle.
const fs=require('fs'), p=require('path'),{spawnSync}=require('child_process')
const h=b=>require('crypto').createHash('sha256').update(b).digest('hex')
const root=p.resolve(__dirname,'../../..')
const src=p.join(root,'.tmp/dw001-qa-fmtsrc-rs8_4pla/.tmp/dw001-qa-fmt-q53fhe')
const dir=fs.mkdtempSync(p.join(root,'.tmp/dw001-qa-fmt-control-'))
const b=fs.readFileSync(p.join(src,'probe.cjs'))
if(h(b)!=='d47964217ec872ad594b91ddb5bc4b6918dedd81f22fc12f69c922452ddc0bec')throw Error('drift')
const fn=b.toString().split('\nmain().catch((e) => {')
if(fn.length!==2)throw Error('entry')
const keys=['missing','inherited','gap','format']
for(const key of keys)fs.copyFileSync(p.join(src,key+'.docx'),p.join(dir,key+'.docx'))
fs.writeFileSync(p.join(dir,'control.cjs'),fn[0]+`
require("node:net").Socket.prototype.connect=globalThis.fetch=()=>{throw Error("offline")}
;(async()=>{
const fs=require('node:fs')
for(const name of ['missing','inherited','gap','format']){
 const d=await openDocument(fs.readFileSync(name+'.docx'))
 fs.writeFileSync(name+'-saved.docx',await saveDocument(d),{flag:'wx'})
 closeDocument(d)
}
})().catch(e=>{console.error(e);process.exitCode=1})`)
const env={SystemRoot:process.env.SystemRoot,USERPROFILE:dir,HOME:dir,TEMP:dir,TMP:dir,APPDATA:dir,LOCALAPPDATA:dir,NEXUS_TEST_USERDATA:dir,NODE_ENV:'production'}
const child=spawnSync(process.execPath,['--no-addons','control.cjs'],{windowsHide:true,cwd:dir,env,timeout:30000})
console.log(dir)
if(child.status!==0)throw Error(child.stderr)
for(const k of keys) console.log(k,h(fs.readFileSync(p.join(dir,k+'-saved.docx'))),h(fs.readFileSync(p.join(src,k+'-out.docx'))))
