'use strict'
const fs=require('node:fs'), path=require('node:path'),cp=require('node:child_process'),os=require('node:os')
const root=process.env.PR_ROOT
const role=process.env.NEXUS_HOST_EPOCH?'agent':process.env.ELECTRON_RUN_AS_NODE?'worker':'main'
if(!root||path.resolve(__dirname,'..')!==root||path.join(root,'workspace')!==process.cwd())throw Error('isolation')
const proj=path.resolve(root,'../..'), mods=path.join(proj,'node_modules')
const append=fs.appendFileSync
function log(event,props={}){append(path.join(root,role+'.jsonl'),JSON.stringify({time:new Date().toISOString(),pid:process.pid,event,...props})+'\n')}
module.exports={root,role,log}
os.homedir=()=>path.join(root,'home')
os.tmpdir=()=>path.join(root,'tmp')
const deny=what=>(first)=>{log('blocked',{what,program:what.startsWith('child.')&&typeof first==='string'&&/^(git|where|where.exe|powershell|powershell.exe|cmd|cmd.exe|git.exe)$/i.test(path.basename(first))?path.basename(first):undefined});throw Error('blocked '+what)}
const net=require('net'),connect=net.Socket.prototype.connect,fetch=globalThis.fetch
for(const [lib,methods] of [
 [require('node:net').Socket.prototype,['connect']],
 [require('node:net').Server.prototype,['listen']],
 [require('node:dgram'),['createSocket']],
 [require('node:tls'),['connect']],
 [require('node:http'),['get','request']],
 [require('node:https'),['get','request']],
 [require('node:http2'),['connect']],
 [globalThis,['fetch','WebSocket']]
]) for(const k of methods)lib[k]=deny('network.'+k)
for(const d of [require('node:dns'),require('node:dns/promises')]) for(const k of Object.keys(d))if(/^(resolve|lookup|reverse)/.test(k))d[k]=deny('dns.'+k)
const port=+process.env.QA_PORT
if(!(port>=1024&&port<=65535))throw Error("missing port")
const spawn=cp.spawn
const fork=cp.fork
for(const k of ['exec','execSync','execFile','execFileSync','spawn','spawnSync','fork'])cp[k]=deny('child.'+k)
if(role==='agent'){
 net.Socket.prototype.connect=function(...args){
  const q=Array.isArray(args[0])?args[0][0]:args[0]
  if(q.host!=='127.0.0.1'||Number(q.port)!==port||q.path)return deny('net.connect')()
  log('localTCP',{port})
  return connect.apply(this,args)
 }
 globalThis.fetch=(x,init)=>{
   const u=new URL(x.url||x)
   if(u.origin!=='http://127.0.0.1:'+port||!['/v1/chat/completions','/v1/models'].includes(u.pathname))return deny('net.fetch')()
   log('localFetch',{port,path:u.pathname})
   return fetch(x,{...init,redirect:'error'})
 }
}
const inside=(f,dir)=>f===dir||f.startsWith(dir+path.sep)
function check(file,write,op){
 if(typeof file==='number'||file==null)return
 if(file instanceof URL)file=require('node:url').fileURLToPath(file)
 if(Buffer.isBuffer(file))file=file.toString()
 if(typeof file!=='string')return
 const f=path.resolve(file.replace(/^\\\\\?\\/,''))
 if(inside(f,root)){
  if(write&&(/docx/i.test(f)||op.startsWith('rename')))log('fs-write',{op,file:path.relative(root,f)})
  if(write&&process.env.MODE==='fail'&&op.startsWith('rename')&&f.includes('case.docx'))throw Object.assign(Error('QA disk full'),{code:'ENOSPC'})
  return
 }
 if(!write&&(inside(f,mods)||f===path.join(proj,'package.json')))return
 log('fsDenied',{op,write,ancestor:inside(root,f),ext:path.extname(f).slice(0,8)})
 throw Object.assign(Error('outside isolated root'),{code:'ENOENT'})
}
for(const lib of [fs,fs.promises]){
 for(const k of Object.keys(lib)){
  const name=k.replace(/Sync$/,'')
  if(!/^(open|opendir|readFile|createReadStream|readdir|watch|watchFile|readlink|stat|lstat|access|exists|realpath|writeFile|appendFile|createWriteStream|truncate|rename|copyFile|unlink|rm|rmdir|mkdir|mkdtemp|chmod|link|symlink|utimes)$/.test(name))continue
  const fn=lib[k]; if(typeof fn!=='function')continue
  lib[k]=function(file,...args){
   const write=name==='open'? (typeof args[0]==='number'?(args[0]&3)!==0:/[aw+]/.test(String(args[0]||''))):/^(write|append|createWrite|truncate|rename|unlink|rm|mkdir|mkdtemp|chmod|link|symlink|utimes)/.test(name)
   try{check(file,write,k);if(['rename','copyFile','link','symlink'].includes(name))check(args[0],true,k)}
   catch(e){if(name==='exists')return false;if(lib===fs.promises)return Promise.reject(e);if(typeof args.at(-1)==='function')return queueMicrotask(()=>args.at(-1)(e));throw e}
   const val=fn.call(this,file,...args)
   if(k==='existsSync'&&file===path.join(__dirname,'preload','index.mjs'))log('preloadSelected',{found:val})
   return val
  }
  if(fn.native)lib[k].native=lib[k]
 }
}
if(role==='main'){
const p=path,assert=require('node:assert/strict'),sha=x=>require('crypto').createHash('sha256').update(x).digest('hex')
let swap=null,inject=role==='main'&&process.env.QA_VARIANT==='redoFail'
const writes=[]
function record(op,n,extra={}){
 const x={op,n,time:Date.now(),...extra};writes.push(x);log('writeAudit',x)
}
const fsp=require('node:fs/promises'),nativeOpen=fsp.open
fsp.open=async function(file,flags,...args){
 const h=await nativeOpen.call(this,file,flags,...args)
 if(!/w|a|\+/.test(flags)||typeof file!=='string'||p.dirname(file)!==p.join(root,'workspace'))return h
 const n=p.basename(file)
 record('create',n,{flags})
 for(const op of ['writeFile','sync']){
  const fn=h[op].bind(h)
  h[op]=async(...a)=>{
   const result=await fn(...a)
   record(op,n,op==='writeFile'?{sha:sha(a[0]),bytes:a[0].length}:{})
   if(op==='sync'&&swap){swap();swap=null}
   if(op==='sync'&&inject){inject=false;record('inject',n);throw Object.assign(Error('QA No space'),{code:'ENOSPC'})}
   return result
  }
 }
 return h
}
const unlink=fsp.unlink
fsp.unlink=async function(file){const r=await unlink.call(this,file);record('unlink',p.basename(file));return r}
require('node:child_process').spawn=(exe,args,opts)=>{
 assert.equal(exe,p.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'))
 assert.deepEqual(opts,{windowsHide:true,stdio:'pipe'})
 assert.deepEqual(args.slice(0,4),['-NoLogo','-NoProfile','-NonInteractive','-Command'])
 assert.equal(args.length,5)
 assert.equal(sha(args[4]),'145823d2f1f4ae85396fa01624f571228e1637acd8aa7ca72e0b3fd01b403593')
 const child=spawn(exe,args,opts)
 const write=child.stdin.write.bind(child.stdin)
 let requested=false
 child.stdin.write=(str,...rest)=>{
  assert(!requested)
  requested=true
  const v=JSON.parse(str)
  assert.equal(str,JSON.stringify(v)+'\n')
  assert.equal(p.dirname(v.dir),root)
  assert.equal(p.basename(v.dir),'workspace');assert.equal(p.basename(v.target),process.env.QA_DOC)
  assert.equal(fs.realpathSync(v.dir),v.dir)
  assert(/^[a-z0-9-]+\.docx$/.test(p.basename(v.target))&&p.dirname(v.target)===v.dir)
  assert.equal(p.dirname(v.tmp),v.dir)
  assert(/^\.dw-[0-9a-f-]{36}\.tmp$/.test(p.basename(v.tmp)))
  for(const f of (v.oldId?[v.tmp,v.target]:[v.tmp])){assert.equal(fs.realpathSync(f),f);assert.equal(fs.statSync(f).nlink,1)}
  record('tx-prepare',p.basename(v.target),{tmp:p.basename(v.tmp),sha:v.hash,old:v.oldHash,pid:child.pid})
  return write(str,...rest)
 }
 const end=child.stdin.end.bind(child.stdin)
 child.stdin.end=(s,...rest)=>{assert(requested&&['commit\n','abort\n'].includes(s));record('tx-'+s.trim(),child.pid);return end(s,...rest)}
 child.on('close',code=>record('tx-close',child.pid,{code}))
 return child
}


}
require('node:module').syncBuiltinESMExports()
log('guard',{role,cwd:path.basename(process.cwd()),isolated:os.homedir()===process.env.USERPROFILE&&os.tmpdir()===process.env.TEMP})
