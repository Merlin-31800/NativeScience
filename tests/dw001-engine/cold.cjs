// Separate process, no editor or previous ParsedDoc retained.
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict')
const [d,label]=process.argv.slice(2)
assert(/^\.tmp[\\/]dw001-engine-[\w-]+$/.test(d)&&/^[\w-]+$/.test(label))
const out=p.resolve(d,label),api=require(p.join(out,'entry.cjs'))
async function main(){
 const {blocksToPmDoc,pmDocOptions,pmDocToSavePlan}=await api.convert()
 const report={}
 for(const name of fs.readdirSync(out).filter(n=>/^(title-|headless-|active-|insert-).*\.docx$/.test(n))){
  const raw=fs.readFileSync(p.join(out,name)),doc=await api.parseDocx(raw)
  const pm=blocksToPmDoc(doc.blocks,doc.sections,pmDocOptions(doc))
  const plan=pmDocToSavePlan(pm,doc.blocks)
  const bytes=await api.saveDocx(doc,plan.saveBlocks)
  report[name]={blocks:pm.content.length,changed:plan.changedCount,chart:plan.chartPatches.length,exact:raw.equals(bytes)}
  fs.writeFileSync(p.join(out,'cold.json'),JSON.stringify(report,null,2))
  assert(raw.equals(bytes),name+' changed on second save')
  if(/-(rate|branches)\.docx$/.test(name))assert.equal(pm.content.find(n=>n.attrs.chartDisplay).attrs.chartDisplay.series[0].values[0],1.9)
 }
 console.log('cold reopen + identical resave',Object.keys(report).length)
}
main().catch(e=>{console.error(e);process.exitCode=1})