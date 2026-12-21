// Run after paired-tools.cjs and the blackbox spec on the same working tree.
// The report separates renderer comparisons, closed-file receipts and desktop acceptance.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const hash = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex')
const json = path => JSON.parse(fs.readFileSync(path, 'utf8'))
const root = '.tmp/dw001-paired/'
const part = name => json(root + name + '.json')
const trials = part('summary'), time = part('timings')
const local = part('local-schema'), upstream = part('up-schema')
const source = git('rev-parse', 'HEAD:src')
assert.equal(git('status', '--porcelain', '--', 'src', 'tests'), '', 'Uncommitted test or source changes')
assert.equal(time.rev, '0688a85052a5e9143e2f25c38c61b73fb4a9a026')
assert.equal(time.script, hash('tests/dw001-qa/paired-tools.cjs'))
const tools = fs.readFileSync('docs/product/DW-001/交接/上游37.tsv', 'utf8').trim()
  .split(/\r?\n/).slice(1).map(s => s.split('\t')[0])
assert.equal(tools.length, 37)
for (const list of [upstream, local]) {
  assert.deepEqual(list.map(x => x.name).sort(), [...tools].sort())
}
assert.equal(trials.length, 64)
assert.equal(time.sides.length, 2)
assert.deepEqual(time.sides.map(s => s.name), ['up', 'local'])
assert.deepEqual(new Set(trials.map(x => x.name)), new Set(tools))
assert.deepEqual(part('local-cases').rows, part('up-cases').rows)
const median = data => {
  const n = data.length
  data.sort((a,b) => a-b)
  return +((data[(n-1)>>1] + data[n>>1]) / 2).toFixed(4)
}
for (const side of time.sides) {
  const cases = part(side.name + '-cases')
  assert.equal(cases.bundle, side.bundle)
  assert.deepEqual(cases.errors, [])
  assert.deepEqual(cases.requests, [])
  assert.deepEqual(side.unstable, [])
  assert.equal(side.samples.length, time.rounds)
  for (const [file, sha] of Object.entries(part(side.name + '-inputs').inputs))
    assert.equal(hash(file), sha, file)
  trials.forEach((t,i) => {
    assert(t.id === i + 1 && t.name === cases.rows[i].name && t.validEffects && t.stable)
    assert.equal(t.status, t.expected)
    assert.equal(t.status, cases.rows[i].result.isError ? 'reject' : 'match')
    assert.equal(t[side.name+'Ms'], median(side.samples.map(a => a[i])))
  })
}
const file = process.argv[2]
assert(file, 'Pass .tmp/blackbox/run-.../report.json')
const disk = json(file)
assert.equal(git('rev-parse', disk.head + ':src'), source, 'Black-box run used a different build')
assert.equal(disk.harness, hash('tests/dw001-qa/swarm/blackbox/disk.spec.mjs'))
assert.equal(disk.requests, 0)
assert.equal(disk.rows.length, 55)
for (const r of disk.rows) {
  assert(r.passed)
  assert.equal(hash(require('node:path').join(disk.base,r.snapshot)),r.target)
  if (r.mode === 'reject' || r.mode === 'read' || r.mode === 'preview') {
    assert.equal(r.writes, 0)
    assert.equal(r.source, r.target)
  }
}
const paths = { get_document_context: 'get_context', create_document: 'create' }
const lines = [
  '# DW-001 工具实测明细',
  '',
  '本地源码树 `' + source + '`，上游 `' + time.rev + '`。Chrome ' + time.browser + '，Node ' + time.node + '。',
  '',
  '每项列出通用双端用例编号。时间列取该工具首个成功用例（apply_ops 跳过预演，取第 14 例），单位为毫秒，数字是各端预热后 ' + time.rounds + ' 次交替运行的中位数。每次使用全新编辑器，部分侧件由测试宿主提供。无正例时不列时间。此表不计模型、界面、IPC、磁盘与独立专项结果。',
  '',
  '闭稿实测通过真实注册表与存储，读工具只返回状态及数量。各项独立测试可能另有活动稿或服务夹具。未列为桌面验收。定义差异包含说明文字和本地扩展。',
  '',
  '| 工具 | 成功用例 | 预期拒绝 | 上游 ms | 本地 ms | 闭稿注册 | 工具定义 |',
  '|---|---|---|---:|---:|---|---|',
]
const ids = a => a.map(x => x.id).join('、') || '—'
const equal = require('node:util').isDeepStrictEqual
for (const name of tools) {
  const subset = trials.filter(x => x.name === name)
  const ok = subset.filter(x => x.status === 'match'), first = ok.find(t => t.id !== 13)
  const no = subset.filter(x => x.status === 'reject')
  const called = disk.rows.filter(r => r.name === 'docx_' + (paths[name] || name))
  const reg = called.some(r => r.mode === 'read') ? '计数' :
    called.some(r => ['write','create'].includes(r.mode)) ? '落盘' : called.length ? '仅拒绝' : '未走此入口'
  const a = upstream.find(x => x.name === name), b = local.find(x => x.name === name)
  const spec = equal(a,b) ? '一致' : equal(a.inputSchema,b.inputSchema) ? '说明不同' : '参数定义不同'
  lines.push('| `' + name + '` | ' + [ids(ok), ids(no), first?.upMs ?? '—', first?.localMs ?? '—',reg,spec].join(' | ') + ' |')
}
const out = process.argv[3] || '.tmp/matrix.md'
fs.writeFileSync(out, lines.join('\n')+'\n')
console.log(out, 'evidence verified', source)
