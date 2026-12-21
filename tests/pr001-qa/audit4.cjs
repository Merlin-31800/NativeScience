const {sha}=require('./gold.cjs'),p=require('path'),f=require('fs'),assert=require('assert/strict')
const q=p.resolve('.tmp/pr001-qa'),read=n=>JSON.parse(f.readFileSync(p.join(q,n),'utf8'))
const groups={
 H:{back:'AOHsxF',tabs:'Dxq238',edge:'ggfXE5',ipc:'1wFVYZ',visibility:'I3PUx4',n2:'vPTbl0',n3:'hNa74K',shadow:'0OQhUU'},
 P4:{back:'yUrsqA',tabs:'HDabGP',edge:'7FisCV',ipc:'SyWcuw',visibility:'BySZTb',stress:'SUWrQv',geometry:'jGUaPA',n2:'PwkSYi',n3:'ml19xC',n2restart:'0951FN',n3restart:'7J9wnv',shadow:'Wqlvh3',review:'T8cleU',deep:'kylRiq',number:'1JlCuM',layout:'iGGx3J',load:'5qIF8X',mixed:'NrAWyB',frame:'LdTMcf',long:'Yw1SNv'},
 P4b:{visibility:'WabwpQ',shadow:'O0IA5x',same:'wOVFLi'}
}
const report={task:'task_a37cbf3fa959',groups:{},hashes:{},scripts:{}}
function retain(dir){
 const files=f.readdirSync(p.join(q,dir),{withFileTypes:true})
 for(const file of files){
 if(file.isFile()&&/\.(png|json|pdf)$/.test(file.name)){
 const n=dir+'/'+file.name;report.hashes[n]=sha(f.readFileSync(p.join(q,n)))
 }}
}
const count=tests=>({n:tests.length,pass:tests.filter(t=>t.pass).length,fail:tests.filter(t=>!t.pass).map(t=>t.key||t.name)})
for(const [version,ids] of Object.entries(groups)){
 const seal=read(version+'/seal.json')
 const result=report.groups[version]={n:0,pass:0,fail:0,runs:{}}
 for(const [name,id] of Object.entries(ids)){
 const path='ui-'+id+'/user',data=read(path+'/evidence.json'),v=read(path+'/version.json')
 assert.equal(data.error,undefined);assert.equal(data.visible,false);assert.deepEqual(data.net,[])
 for(const [key,file] of Object.entries({ipc:'probe\\ipc.cjs',worker:'main\\paper-worker.js',preload:'preload\\index.mjs'}))assert.equal(v[key],seal[file])
 assert.ok(Object.entries(seal).some(([k,h])=>k.startsWith('renderer\\assets\\index-')&&h===v.renderer))
 const s=count(data.tests)
 const loaded=['loaded.json','resources.json'].find(n=>f.existsSync(p.join(q,path,n)))
 const resources=loaded?read(path+'/'+loaded).loaded:[]
 const readers=resources.filter(x=>x.startsWith('Reader-')&&x.endsWith('.js'))
 for(const file of readers)assert.ok(seal['renderer\\assets\\'+file])
 result.runs[name]={id,...s,readers};result.n+=s.n;result.pass+=s.pass;result.fail+=s.n-s.pass
 retain(path);retain('ui-'+id)
 }
 console.log(version,result.pass,result.n,result.fail,Object.entries(result.runs).map(([k,x])=>k+' '+x.pass+'/'+x.n).join(' '))
}
for(const id of ['u6ETOi','anASSf','g8xisf','nAlCSs','FvGLcm','uxVqgP','SVi76q','Ng8jnY','y7ZsPc','IkCLnM','7AQEMW','RxbewR','vbuhqt','fSQdVK']){
 const path='run-'+id;retain(path)
 if(f.existsSync(p.join(q,path,'library')))retain(path+'/library')
}
for(const n of ['p8gOPkV','pQAlkxE','p20JrIf','pCo6zfn','p7NjafZ','pOeQVKQ','pZh3HV7']){
 retain(n);retain(n+'/u')
 assert.equal(read(n+'/u/run.json').at(-1).outbound,0)
}
for(const n of ['guard-IaoUrx','reg4-kknFWR','reg4-UqoAU4','reg4-n8a68a','ui-1uhxEt/user'])retain(n)
for(const n of f.readdirSync(__dirname).filter(x=>x.endsWith('.cjs')))report.scripts[n]=sha(f.readFileSync(p.join(__dirname,n)))
const dest=p.join(q,'audit4-'+Date.now()+'.json')
f.writeFileSync(dest,JSON.stringify(report,null,2))
console.log(dest,sha(f.readFileSync(dest)),Object.keys(report.hashes).length)
