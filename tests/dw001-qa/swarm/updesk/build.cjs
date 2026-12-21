// Bundle the pinned open-source GenOffice Docs renderer and its parse worker unchanged.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const assert = require('node:assert/strict'), cp = require('node:child_process')
const esbuild = require('esbuild')
const sha = data => crypto.createHash('sha256').update(data).digest('hex')
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const up = path.resolve('.tmp/dw001-upstream-0688a850'), src = path.join(up, 'source')
const git = (...args) => cp.execFileSync('git',['-C',path.join(up,'objects.git'),...args],{
  env:{...process.env, GIT_NO_LAZY_FETCH:'1', GIT_ALLOW_PROTOCOL:'file'}, maxBuffer:32*2**20,
})
const root = 'apps/docs/src/renderer'
const norm = s => s.replaceAll('\\','/')
async function build() {
  const tree = new Map(git('ls-tree','-r',rev,'apps/docs','packages').toString().trim().split('\n').map(row=>{
    const [meta, file] = row.split('\t')
    return [file, meta.split(' ')[2]]
  }))
  const alias = Object.fromEntries([...new Set([...tree.keys()].filter(s=>s.startsWith('packages/')).map(s=>s.split('/')[1]))].map(name=>['@genoffice/'+name,path.join(src,'packages',name,'src')]))
  const inputs = {}
  function checked(file) {
    const key = norm(path.relative(src,file)), id = tree.get(key)
    assert(id, key)
    const cache = path.resolve('.tmp/updesk/objects', id)
    const data = fs.existsSync(file) ? fs.readFileSync(file) : fs.existsSync(cache) ? fs.readFileSync(cache) : git('cat-file','blob',id)
    if (!fs.existsSync(file) && !fs.existsSync(cache)) {
      fs.mkdirSync(path.dirname(cache), {recursive:true})
      fs.writeFileSync(cache,data)
    }
    assert.equal(crypto.createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex'),id,key)
    inputs[key] = sha(data)
    return data
  }
  const output = await esbuild.build({
    external:['pinyin-pro'],
    entryPoints:{main:path.join(src,root,'main.tsx'),'parse-worker':path.join(src,root,'parse-worker.ts')},
    platform:'browser',format:'esm',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false','import.meta.env.PROD':'true'},
    bundle:true,metafile:true,write:false,outdir:'.tmp/updesk/build',assetNames:'media/[hash]-[name]',
    loader:Object.fromEntries(['png','webp','svg','ttf','woff','woff2','otf','jpg'].map(k=>['.'+k,'file'])),
    nodePaths:[path.resolve('.tmp/dw001-paired/node_modules')], logLevel:'silent',
    plugins:[{name:'local-pinned', setup(b){
      b.onResolve({filter:/.*/}, a=>{
        if(a.path==="@genoffice/font-metrics/word-faces.json")return {path:path.join(src,"packages/font-metrics/word-faces.json")}
        if (a.path.endsWith('?url')) return {path:require.resolve(a.path.slice(0,-4)),namespace:'url'}
        const base=Object.keys(alias).find(k=>a.path===k||a.path.startsWith(k+'/'))
        const file=base ? alias[base]+a.path.slice(base.length) : path.resolve(a.resolveDir,a.path)
        if(!base&&!a.path.startsWith('.')&&!path.isAbsolute(a.path))return
        if(!file.startsWith(src+path.sep))return
        for(const ext of ['','.ts','.tsx','.js','.json','/index.ts','/index.tsx']) if(tree.has(norm(path.relative(src,file+ext))))return {path:path.normalize(file+ext)}
      })
      b.onLoad({filter:/.*/,namespace:'url'}, a=>({contents:fs.readFileSync(a.path),loader:'file'}))
      b.onLoad({filter:/.*/}, a=>{
        if(!a.path.startsWith(src+path.sep))return
        return {contents:checked(a.path),loader:'default',resolveDir:path.dirname(a.path)}
      })
    }}]
  })
  for (const file of Object.keys(output.metafile.inputs)) {
    const abs = path.resolve(file.replace(/^url:/,""))
    if (abs.startsWith(src+path.sep)) continue
    assert(norm(abs).includes('/node_modules/'),file)
    inputs[file] = sha(fs.readFileSync(abs))
  }
  const files = Object.fromEntries(output.outputFiles.map(f=>[norm(path.relative('.tmp/updesk/build',f.path)),f.contents]))
  files['index.html'] = Buffer.from(checked(path.join(src,root,'index.html')).toString().replace('</head>', '<link rel="stylesheet" href="./main.css"></head>'))
  const meta = {rev,inputs,outputs:Object.fromEntries(Object.entries(files).map(([k,v])=>[k,sha(v)])),esbuild:esbuild.version}
  return {meta,files}
}
module.exports = {build,sha}
if(require.main===module)build().then(({meta})=>console.log(Object.keys(meta.inputs).length,meta.outputs['main.js'])).catch(e=>{console.error(e.errors?.map(m=>[m.location?.file,m.text]).slice(0,25)||e);process.exitCode=1})