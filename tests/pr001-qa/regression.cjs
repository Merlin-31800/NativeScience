const {f,p,assert,sha,run,a}=require('./base.cjs')
const orig=p.resolve(a,'../../pr001-backend-2b44776a/original')
const baseline=p.join(run,'before')
for(const [n,,h] of require(p.join(a,'before.json')).out){
 if(!/^(src\\|tests?\\|[^\\]+$)/.test(n))continue
 const src=f.existsSync(p.join(orig,n))?p.join(orig,n):p.join(a,n)
 const bytes=f.readFileSync(src)
 assert.equal(sha(bytes),h,n)
 f.mkdirSync(p.dirname(p.join(baseline,n)),{recursive:true})
 f.writeFileSync(p.join(baseline,n),bytes)
}
const files=['chat_reducer.test.ts','sessionTitle.test.ts','library_service.test.ts',...['wordDisplay','workspaceWord','LibraryView','StreamingText','ChatPaneWorkspaceSend'].map(n=>'dom/'+n+'.domtest.tsx')].map(n=>'tests/'+n)
async function regression(root,label){
 const {startVitest}=await import('vitest/node')
 const alias={'bun:test':'vitest'}
 for(const name of ['shared','main','agent','genoffice/docx-engine','genoffice/font-metrics','genoffice/i18n','genoffice/ui','genoffice/electron-utils','genoffice/agent-core','genoffice/ai-provider'])alias['@'+name]=p.join(root,'src',name.replace('genoffice/','packages/'))
 const ctx=await startVitest('test',[],{config:false,root,watch:false,cache:false,globals:true,pool:'threads',minWorkers:1,maxWorkers:1,include:files,reporters:['json'],outputFile:p.join(run,label+'.json')},{configFile:false,cacheDir:p.join(run,label+'cache'),resolve:{alias},esbuild:{jsx:'automatic'}})
 await ctx.close()
}
regression(baseline,'baseline').then(()=>regression(a,'candidate')).catch(e=>{console.error(e);process.exitCode=1})