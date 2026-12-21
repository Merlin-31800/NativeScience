// Read-only verification for DW-001 integration snapshots. Run at repository root.
const {readFileSync, readdirSync} = require('node:fs')
const {resolve, relative, isAbsolute, sep} = require('node:path')
const {createHash} = require('node:crypto')
const assert = require('node:assert/strict')
const root = resolve('.tmp/dw001-mx-3a85edbe')
function bytes(file, expected) {
  const data = readFileSync(file)
  assert.equal(createHash('sha256').update(data).digest('hex'), expected, relative(root,file))
  return data
}
function readList(file, sha, count) {
  const list = JSON.parse(bytes(resolve(root,file),sha).toString('utf8').replace(/^\uFEFF/, ''))
  assert.equal(Object.keys(list).length, count, file)
  return list
}
function check(folder, file, sha, count, tree = '.') {
  const records = readList(folder+'/'+file, sha, count)
  const base = resolve(root,folder,tree)
  for (const [name, hash] of Object.entries(records)) {
    const local = relative(base,resolve(base,name))
    assert.ok(local && !isAbsolute(local) && !local.split(sep).includes('..'), name)
    bytes(resolve(base,name), hash)
  }
  if (tree !== '.') {
    const files = readdirSync(base,{recursive:true,withFileTypes:true}).filter(f=>f.isFile())
    assert.equal(files.length,count)
  }
  return records
}
function match(subset, inputs, prefix, count) {
  const paths = Object.keys(subset).filter(name=>name.startsWith(prefix))
  assert.equal(paths.length,count)
  for (const name of paths) assert.equal(inputs[name], subset[name], name)
}
const p3 = check('PAIR3','inputs.json','88911f8244cc9f97e90098d313f46b8117705f3843709a824d1167062a709770',909)
check('PAIR3','bundle.json','a628d26ab9bd86f97ffdbb464115a72997c6031930237ce66c42a599119f00aa',73,'bundle')
const p4 = check('PAIR4','inputs.json','b08fbcceca2c9fb25460348acf210309a31c0f41b3105c4407a4f0126b0c6891',910)
check('PAIR4','native-bundle.json','0a7dfe32dc18efbc5420cfe30bc513a724d09dfdb7efc69e654aa78d488849f1',73,'native-bundle')
const backend = check('backend2','inputs.json','2ec70c9b33829afacc86f301193d2f706951d2b8702b5cdfa514653a4faf395c',71)
match(backend,p4,'src/',46)
match(readList('../dw001-menu-NY2jEf/inputs.json','d9a53d4faaa6c8715b1ad2c79a2cb9c1efa0bea049edd837c3e73d25566cecb5',66),p3,'',66)
match(readList('../dw001-menu-ySZquW/inputs.json','5bb53e27803cd5b0e47bd8f5594443430daca5c0b805fdc7d6cf2f15a2dc8fa2',66),p4,'',66)
const delta = Object.keys(backend).filter(k=>k.startsWith('src/') && p3[k]!==p4[k])
assert.equal(delta.length,11)
const p5 = check('PAIR5','inputs.json','0a324fb4f65df593b3217cdbdfe186855f7c0ab74c6afa132bdfa51f65c13ea7',911)
check('PAIR5','bundle.json','8cb18275053dbafe55a2fa79cc487d8b486f17b0e3c9edd291b77c3f89e49467',73,'bundle')
const backend3 = check('backend3','inputs.json','5c20e0abba3107e9ef81350e25a6b496522f216417da9fb6976127ca65050d8f',72)
match(backend3,p5,'src/',46)
match(readList('../dw001-menu-hR0QMR/inputs.json','b41c4e6dc292bf3c325092a2847ee3de9d0d1b30d84d612d1db32d0807d354a3',66),p5,'',66)
const laterDelta = Object.keys(backend3).filter(k=>k.startsWith('src/') && p4[k]!==p5[k])
assert.deepEqual(laterDelta.sort(),['src/main/docx/docxIpc.ts','src/renderer/src/components/word/file-actions.ts'])
console.log(JSON.stringify({pair3:[909,73],pair4:[910,73],pair5:[911,73],
  backend2:71,backend3:72,pairedSources:[46,46],menuInputs:[66,66,66],delta,laterDelta}, null, 2))
