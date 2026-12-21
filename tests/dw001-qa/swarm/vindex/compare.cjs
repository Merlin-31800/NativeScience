// Run at the root of the isolated copy. Use the original line numbers only
// as locations in snapshot-verified. They may already have drifted at handoff.
const fs = require('node:fs')
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const base = 'docs/product/DW-001/'
const pinned = '.tmp/dw001-upstream-0688a850/source/'
const items = JSON.parse(fs.readFileSync(base+'reference/review/review.json'))
const git = (...args) => cp.execFileSync('git',args,{encoding:'utf8',maxBuffer:128*1024*1024})
const diffs = new Map()
let path
for(const line of git('-c','core.quotePath=false','diff','--no-renames','-U0','snapshot-verified','HEAD','--','src').split('\n')){
  if (line.startsWith('diff --git a/')) {
    path = line.slice(13).split(' b/')[0]
    diffs.set(path,[])
  }
  const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
  if (h) diffs.get(path).push(h.slice(1).map(n=>Number(n??1)))
}
const cache = new Map()
function lines(f) {
  if(!cache.has(f))cache.set(f,fs.existsSync(f)?fs.readFileSync(f,'utf8').split(/\r?\n/):[])
  return cache.get(f)
}
function map([file,a,b]){
  let shift=0, start, end
  for(const [at,len,to,size] of diffs.get(file)??[]){
    if(len ? at+len<=a : at<a) shift+=size-len
    else if(len ? at<=b : at<b){
      start??=Math.min(a+shift,Math.max(1,to))
      end=Math.max(to+size-1,to)
      shift+=size-len
    }
  }
  const lo=start??(a+shift), hi=Math.max(end??0,b+shift)
  // Both DOC-13 and FID-01 cite lines 30–39 of a 36-line module.
  // Keep the original citation in its own column and identify the actual tail.
  if (file==='src/renderer/src/components/word/zip-save.ts' && a===30 && b===39 &&
      lines(file)[29]?.includes('bridge?.zipSave') && lines(file)[34]?.includes('return saveDocx(') &&
      lines(file)[35]==='}') return {file,lo:30,hi:36,status:'原引用超出文件尾，已复核'}
  const status=lo<1||hi>lines(file).length||!lines(file).length?'定位待查':start?'原区间有改动':shift?'行号平移':'原行未改'
  return {file,lo,hi,status}
}
const table=[['编号','项目','上游定位数','原快照定位数','原快照定位','集成后定位或变更区间','原区间变化','上游非空代码行在本项所引本地文件中出现数','比较行数']]
const norm=s=>s.trim().replace(/\s+/g,' ')
const sets=new Map()
const counts={}
for (const item of items){
  const refs=item.refs.local.map(map)
  const old=item.refs.local.map(([f,a,b])=>f+':'+a+(b!==a?'-'+b:''))
  const now=refs.map(r=>r.file+':'+r.lo+(r.hi!==r.lo?'-'+r.hi:'')+' ('+r.status+')')
  const source=new Set()
  for(const [f,a,b] of item.refs.upstream){
    assert(f.startsWith(pinned)&&a>0&&b<=lines(f).length)
    for(const s of lines(f).slice(a-1,b).map(norm)) if(s.length>=12&&!/^(?:\/\/|\*|\/\*)/.test(s)) source.add(s)
  }
  const targets=refs.map(r=>{
    if(!sets.has(r.file))sets.set(r.file,new Set(lines(r.file).map(norm)))
    return sets.get(r.file)
  })
  const found=[...source].filter(t=>targets.some(s=>s.has(t))).length
  const status=['定位待查','原引用超出文件尾，已复核','原区间有改动','行号平移','原行未改'].find(k=>refs.some(r=>r.status===k))
  counts[status]=(counts[status]??0)+1
  table.push([item.id,item.title,item.refs.upstream.length,refs.length,old.join(' · '),now.join(' · '),status,found,source.size])
}
assert.equal(table.length,1041)
assert(diffs.has('src/renderer/src/components/word/App.tsx'))
const tsv=table.map(r=>r.map(x=>String(x).replace(/[\n\t\r]/g,' ')).join('\t')).join('\n')+'\n'
fs.writeFileSync(base+'qa/显示范围/本地定位对照.tsv',tsv)
console.log(counts,items.reduce((n,x)=>n+x.refs.local.length,0))