const {q}=require('./rc.cjs')
const f=require('fs'),p=require('path'),assert=require('assert/strict'),{sha}=require('./gold.cjs')
assert.equal(process.env.QA_VERSION,'P4b')
const run=f.mkdtempSync(p.join(q,'reg4-')),a=p.join(run,'paired4b'),baseline=p.join(run,'baseline')
console.log(run)
const origins=p.resolve('.tmp/pr001-backend-2b44776a/original')
const results={}
const same=(file,h)=>f.existsSync(file)&&sha(f.readFileSync(file))===h
const suite=['chat_reducer.test.ts','sessionTitle.test.ts','library_service.test.ts',...['wordDisplay','workspaceWord','LibraryView','StreamingText','ChatPaneWorkspaceSend'].map(n=>'dom/'+n+'.domtest.tsx')].map(n=>'tests/'+n)
for (const [to,out] of [[baseline,require(p.join(q,'A/before.json')).out],[a,require(p.resolve('.tmp/pr001-front-9db7d541/paired4b-src.json')).out]]){
 const loaded=results[p.basename(to)]={},missing=[]
 for(const [n,,h] of out){
 if(!/^(src\\|package.json$|tsconfig[^\\]*\.json$|tests?\\)/.test(n))continue
 if(n.startsWith('tests\\')&&!suite.includes(n.replaceAll('\\','/')))continue
 const input=[p.join(q,'A',n),p.join(origins,n),p.join(q,'H-src',n),n].find(x=>same(x,h))
 if(!input){missing.push(n);continue}
 const dst=p.join(to,n)
 f.mkdirSync(p.dirname(dst),{recursive:true});f.copyFileSync(input,dst);assert.ok(same(dst,h))
 loaded[n]=h
 }
 console.log(Object.keys(loaded).length,missing)
 assert.deepEqual(missing,[])
}
for(const n of suite)assert.equal(results.baseline[n.replaceAll('/','\\')],results.paired4b[n.replaceAll('/','\\')])
f.writeFileSync(p.join(run,'versions.json'),JSON.stringify(results,null,2))
process.env.TEMP=process.env.TMP=process.env.APPDATA=process.env.LOCALAPPDATA=process.env.USERPROFILE=run
const files=['chat_reducer.test.ts','sessionTitle.test.ts','library_service.test.ts',...['wordDisplay','workspaceWord','LibraryView','StreamingText','ChatPaneWorkspaceSend'].map(n=>'dom/'+n+'.domtest.tsx')].map(n=>'tests/'+n)
async function regression(root,label){
 const {startVitest}=await import('vitest/node')
 const alias={'bun:test':'vitest'}
 for(const name of ['shared','main','agent','genoffice/docx-engine','genoffice/font-metrics','genoffice/i18n','genoffice/ui','genoffice/electron-utils','genoffice/agent-core','genoffice/ai-provider'])alias['@'+name]=p.join(root,'src',name.replace('genoffice/','packages/'))
 const ctx=await startVitest('test',[],{config:false,root,watch:false,cache:false,globals:true,pool:'threads',minWorkers:1,maxWorkers:1,include:files,reporters:['json'],outputFile:p.join(run,label+'.json')},{configFile:false,cacheDir:p.join(run,label+'cache'),resolve:{alias},esbuild:{jsx:'automatic'}})
 await ctx.close()
}
regression(baseline,'baseline').then(()=>regression(a,'candidate')).catch(e=>{console.error(e);process.exitCode=1})