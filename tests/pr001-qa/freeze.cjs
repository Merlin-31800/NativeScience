const f=require('fs'),p=require('path'),sha=b=>require('crypto').createHash('sha256').update(b).digest('hex')
const d='.tmp/pr001-backend-2b44776a/',q='.tmp/pr001-qa/',a=q+'A/'
if(f.existsSync('.git')||require('../../package.json').version!=='0.1.0'||f.existsSync(a))throw Error('wrong or already frozen')
const drift=[],hashes={},read=x=>f.readFileSync(x),save=(name,b)=>{f.mkdirSync(p.dirname(a+name),{recursive:true});f.writeFileSync(a+name,b); hashes[name]=sha(read(a+name))}
for(const k of ['after','approved','candidate-build','before'])save(k+'.json',read(d+k+'.json'))
const json=k=>JSON.parse(read(a+k+'.json'))
function check(root,[n,l,h]){
 if(p.isAbsolute(n)||n.includes('..'))throw Error(n)
 const b=f.existsSync(root+n)?read(root+n):null
 if(!b||b.length!==l||sha(b)!==h){drift.push([n,h,b&&sha(b)]);return}
 if(root||/^(src\\|tests?\\|docs\\product\\PR-001\\|[^\\]+$)/i.test(n))save(n.replaceAll('\\','/'),b)
}
for(const row of json('after').out)check('',row)
for(const row of json('candidate-build'))check(d,row)
const bad=Object.entries(json('approved')).filter(([n,h])=>hashes[n]!==h)
const info={time:new Date(),task:'task_195b99b87086',count:json('after').out.length,build:json('candidate-build').length,approved:Object.keys(json('approved')).length,bad,drift,after:hashes['after.json'],worker:hashes['candidate/main/paper-worker.js'],frozen:Object.keys(hashes).length}
console.log(info);f.writeFileSync(q+'freeze.json',JSON.stringify({...info,hashes},null,2))