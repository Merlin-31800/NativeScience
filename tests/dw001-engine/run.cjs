// Run from repository root. All artifacts go under an isolated .tmp/dw001-engine-* directory.
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const sha = b => crypto.createHash('sha256').update(b).digest('hex')
const [dir, label] = process.argv.slice(2)
assert(/^\.tmp[\\/]dw001-engine-[\w-]+$/.test(dir) && /^[\w-]+$/.test(label))
const out = path.resolve(dir,label)
fs.mkdirSync(out)
const upstream = label === 'upstream'
const root = path.resolve(upstream ? '.tmp/dw001-upstream-0688a850/source' : __dirname+'/../..')
const converter = upstream ? 'apps/docs/src/renderer/editor/convert' : 'src/renderer/src/components/word/editor/convert'
const bundle = path.join(out,'engine.cjs')
const paths = upstream ? {'@genoffice/*':['packages/*/src/index.ts']} : {}
if(upstream) for(const n of fs.readdirSync(root+'/packages')) paths['@genoffice/'+n+'/*']=['packages/'+n+'/src/*']
const build = esbuild.buildSync({
  stdin:{contents:"export * from './"+converter+"'; export {parseDocx,saveDocx,patchChartPartXml,parseChartPartXml,findChartWorkbookPath,readDocxPartBase64,patchChartWorkbookXlsxBase64} from '@genoffice/docx-engine'", resolveDir:root},
  ...(upstream ? {tsconfigRaw:{compilerOptions:{baseUrl:root,paths}}} : {tsconfig:root+'/tsconfig.json'}),
  platform:'node',bundle:true,packages:'external',outfile:bundle,metafile:true,logLevel:'warning',
})
fs.writeFileSync(out+'/inputs.json',JSON.stringify(Object.fromEntries(Object.keys(build.metafile.inputs)
  .filter(k=>fs.existsSync(k)).map(k=>[k,sha(fs.readFileSync(k))])),null,2))
const {patchChartPartXml,parseChartPartXml,findChartWorkbookPath,readDocxPartBase64,patchChartWorkbookXlsxBase64,parseDocx, saveDocx, blocksToPmDoc,pmDocOptions,pmDocToSavePlan} = require(bundle)
const report = {node:process.version,esbuild:esbuild.version,bundle:sha(fs.readFileSync(bundle)), at:new Date(), cases:{}}
const results=report.cases
const read = name => fs.readFileSync(path.join(dir,'qa',name+'.docx'))
const open = async raw => {
  const parsed=await parseDocx(raw)
  const pm=blocksToPmDoc(parsed.blocks,parsed.sections,pmDocOptions(parsed))
  return {pm:structuredClone(pm),parsed}
}
const flat = n => n.text ?? (n.content??[]).map(flat).join('')
const test = async (id,name,edit,reject) => {
  const raw=read(name)
  const start=performance.now()
  const r=results[id]={before:sha(raw),stage:'parse'}
  try {
    const {pm,parsed}=await open(raw)
    r.blocks=pm.content.length
    r.stage='edit'
    edit?.(pm.content)
    r.stage='plan'
    const plan=pmDocToSavePlan(pm,parsed.blocks)
    r.plan=[plan.changedCount,plan.deletedCount,plan.chartPatches?.length]
    r.stage='save'
    const options={}
    if(id==='workbook-only')options.partBinary={'word/embeddings/sample.xlsx':'YWJj'}
    if(id==='chart'||id==='partial-chart'||id==='cache-only'){
      assert.equal(plan.chartPatches.length,1)
      const {partPath,patch}=plan.chartPatches[0]
      const xml=patchChartPartXml(parsed.extras.chartParts[partPath],patch)
      options.partXml={[partPath]:xml}
      if(id==='cache-only')parsed.extras.chartParts={}
      if(id==='chart'){
        const model=parseChartPartXml(xml,partPath)
        const target=await findChartWorkbookPath(raw,partPath)
        assert.equal(target,'word/embeddings/sample.xlsx')
        const orig=await readDocxPartBase64(raw,target)
        const updated=await patchChartWorkbookXlsxBase64(orig,model.categories,model.series)
        assert(updated)
        options.partBinary={[target]:updated}
      }
    }
    const bytes=await saveDocx(parsed,plan.saveBlocks,options)
    r.after=sha(bytes)
    fs.writeFileSync(out+'/'+id+'.docx',bytes)
    r.stage='reopen'
    const re=await open(bytes)
    r.reopened=re.pm.content.length
    if(id==='chart'||id==='branches') assert.equal(re.pm.content.find(n=>n.attrs.chartDisplay).attrs.chartDisplay.series[0].values[0],id==='chart'?1.9:1.8)
    assert.equal(re.pm.content.length,pm.content.length)
    assert.deepEqual(re.pm.content.map(flat),pm.content.map(flat))
    if(id.startsWith('same')) assert.equal(r.before,r.after)
    if(id==='cross') for(const [i,word] of ['平稳','差别'].entries())
      assert(re.pm.content[i].content.some(n=>n.text===word && n.marks.some(m=>m.type==='bold')))
    if(reject) throw Error('accepted '+reject)
    r.pass=true
  } catch(e){
    r.error=e.message
    r.pass=!!reject && e.code===reject && ['parse','plan','save'].includes(r.stage)
    if(!r.pass)console.error(id,r.stage,e.stack?.split('\n').slice(0,3).join('\n'))
  }
  assert.equal(sha(raw),r.before)
  r.ms=Math.round(performance.now()-start)
}
async function run(){
  for(const n of ['shared/repeat','shared/cross','shared/rich','boundary/blocks-192','boundary/blocks-193'])
    await test('same-'+n.split('/')[1],n)
  await test('repeat','shared/repeat',([p])=>{
    const n=p.content[0]
    assert.equal(n.text.slice(18,30),'反应时间为 24 ms。')
    n.text=n.text.slice(0,18)+'耗时 24 ms。'+n.text.slice(30)
  })
  await test('cross','shared/cross',([a,b])=>{
    a.content[0].text='观察：Control 组保持'
    a.content[1].text='平稳'
    b.content[0].text='差别'
    b.content[1].text='可复现。保留尾注'
  })
  const rich = ns=>{
    const n=ns[1].content[0]
    assert(n.text.includes('Sample A'))
    n.text=n.text.replace('Sample A','Sample B')
  }
  await test('rich','shared/rich',ns=>{
    rich(ns)
    const cell=ns.find(n=>n.type==='docTable').content[1].content[0].content[0].content[0]
    assert.equal(cell.text,'A')
    cell.text='B'
  })
  for(const n of [192,193])await test('tail-'+n,'boundary/blocks-'+n,ns=>ns[n-1].content[0].text+=' ✓')
  for(const n of ['bad-crc','missing-rel','truncated']) await test(n,'shared/'+n,null,'CORRUPT_PACKAGE')
  await test('anchor','shared/repeat',ns=>ns.push({type:'docProtected',attrs:{docxIndex:null,blockType:'unknown'}}),'UNSAFE_ROUNDTRIP')
  await test('same-branches','extra/branches')
  await test('branches','extra/branches',rich)
  await test('opaque','extra/branches',ns=>ns[1].content[0].marks=[{type:'italic'}],'UNSAFE_ROUNDTRIP')
  const change=ns=>ns.find(n=>n.attrs.chartDisplay).attrs.chartDisplay.series[0].values[0]=1.9
  await test('chart','extra/branches',change)
  await test('partial-chart','extra/branches',change,'UNSAFE_ROUNDTRIP')
  await test('workbook-only','extra/branches',null,'UNSAFE_ROUNDTRIP')
  await test('cache-only','extra/branches',change,'UNSAFE_ROUNDTRIP')
  await test('unsupported-chart','extra/branches',ns=>ns.find(n=>n.attrs.chartDisplay).attrs.chartDisplay.series[0].values.push(1),'UNSAFE_ROUNDTRIP')
  await test('signed','extra/signed',rich,'UNSAFE_ROUNDTRIP')
  await test('stale','shared/rich',ns=>ns[2].attrs.docxIndex=999,'UNSAFE_ROUNDTRIP')
  await test('mismatch','shared/rich',ns=>ns[2].attrs.docxIndex=0,'UNSAFE_ROUNDTRIP')
  for(const n of ['xml','path','type','dangling','duplicate','size']) await test(n,'extra/'+n,null,'CORRUPT_PACKAGE')
  report.memory=process.memoryUsage()
  fs.writeFileSync(out+'/result.json',JSON.stringify(report,null,2))
  console.log('pass',Object.values(results).filter(r=>r.pass).length,'/',Object.keys(results).length)
  if(Object.values(results).some(r=>!r.pass)) process.exitCode=1
}
run()