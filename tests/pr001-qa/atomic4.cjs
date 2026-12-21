const {main,svc,run,p,f,save,sha,assert}=require('./base.cjs')
const {atomicLibraryWrite:write,enqueueLibraryWrite:queue}=main('library/LibraryService')
const hash=sha(f.readFileSync(p.join(require('./base.cjs').a,'src/main/library/LibraryService.ts')))
assert.equal(hash,'c10085dce0cc8da8bd98cc6a19bc56ec6a0ac6e114b5cf63d6bcc3c02de4f9b5')
async function go(){
 const rows=[]
 for(let i=0;i<32;i++)for(const queued of [!!(i%2),!(i%2)]){
 const root=f.mkdtempSync(p.join(run,'pair-')),file=p.join(root,'并发.md')
 const result=await Promise.allSettled(['a','b'].map(x=>queued?queue(file,()=>write(file,x)):write(file,x)))
 const raw=f.existsSync(file)?f.readFileSync(file,'utf8'):null,files=f.readdirSync(root)
 const errors=result.map(r=>r.reason?.code||r.status)
 const pass=errors.every(x=>x==='fulfilled')&&files.length===1&&(queued?raw==='b':['a','b'].includes(raw))
 rows.push({i,queued,raw,files,errors,pass})
 }
 save('atomic',{hash,rows})
 for(const queued of [false,true])console.log('queued',queued,rows.filter(r=>r.queued===queued&&r.pass).length,32)
 if(!rows.every(r=>r.pass))process.exitCode=1
}
go().catch(e=>{console.error(e);process.exitCode=2}).finally(()=>svc.revoke())