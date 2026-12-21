'use strict'
// Prepare an isolated copy for the visible desktop launcher.
const fs = require('node:fs'),
  p = require('node:path'),
  assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const sha = (b) => createHash('sha256').update(b).digest('hex')
const project = p.resolve(__dirname, '../../../..'),
  tmp = p.resolve(project, '../oneshot/.tmp')
const manual = process.argv[2] === '--manual'
const live = process.argv[2] === '--live' || manual
assert(live, 'Use --live to run the real desktop model test')
function copyBundle(dir) {
  const out = fs.existsSync(p.join(project, 'out'))
    ? p.join(project, 'out')
    : p.resolve(project, '../integration/out')
  const inputs = {}
  function copy(folder) {
    fs.mkdirSync(p.join(dir, 'build', folder))
    for (const item of fs.readdirSync(p.join(out, folder), {
      withFileTypes: true,
    })) {
      const key = p.join(folder, item.name)
      assert(!item.isSymbolicLink())
      if (item.isDirectory()) {
        copy(key)
        continue
      }
      assert(item.isFile())
      const target = p.join(dir, 'build', key)
      const source = p.join(out, key)
      inputs[key] = sha(fs.readFileSync(source))
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL)
      assert.equal(sha(fs.readFileSync(target)), inputs[key])
    }
  }
  copy('')
  fs.writeFileSync(p.join(dir, 'inputs.json'), JSON.stringify(inputs))
}
function fresh() {
  const dir = fs.mkdtempSync(p.join(tmp, 'dw001-loopback-'))
  for (const k of ['home', 'profile', 'workspace']) fs.mkdirSync(p.join(dir, k))
  return { dir, filePath: p.join(dir, 'workspace', 'size.docx') }
}
async function main() {
  assert(live)
  fs.mkdirSync(tmp, { recursive: true })
  const { dir, filePath } = fresh(),
    workspace = p.dirname(filePath)
  console.log('RUN', dir)
  const files = [
    'draft.docx',
    'source.md',
    'data.xlsx',
    'rules.pdf',
    'apparatus.png',
    'texture-a.png',
    'texture-b.png',
  ]
  const orig = {}
  for (const n of files) {
    const r = files.indexOf(n) < 2 ? 'onedata' : 'aidata'
    const src = p.join(__dirname, '..', r, n)
    const data = fs.readFileSync(
      fs.existsSync(src)
        ? src
        : p.resolve(project, '../integration/tests/dw001-qa/swarm/', r, n),
    )
    orig[n] = sha(data)
    fs.writeFileSync(p.join(workspace, n), data, { flag: 'wx' })
  }
  const prompt =
    '请按工作区 source.md 中的初稿、导师批注、原始数据和学校模板（另有 draft.docx、data.xlsx、rules.pdf 和三张原图）独立完成整篇模拟毕业论文，保留所有原件与批注，纠正不当的显著性结论，补全第三章方法、第四章结果讨论、约500字中文及对应英文摘要和各5个关键词，按模板排版三级标题、正文、原生上下标和三条可编辑公式（降解率、表观去除量、待检验的对数动力学关系），插入12厘米装置图和并排的两张纹理图、用数据制作可编辑双曲线图和三线表，按章编号并配中英文题注与交叉引用，附录用同一装置图展示Word七种图文布局，处理分节页码、奇偶页眉、章首页、三级目录和图表目录，缺失的参考文献与实验条件注明待核，另存到工作区“终稿.docx”和“终稿.pdf”，检查重开后的实际效果并列出仍未完成的事项。'
  fs.writeFileSync(
    p.join(dir, 'launch.json'),
    JSON.stringify({
      baseURL: 'http://127.0.0.1:65534',
      filePath,
      manual,
      prompt: manual ? '' : prompt,
      orig,
    }),
  )

  copyBundle(dir)
  for (const [a, b] of [
    ['front.txt', 'front.mjs'],
    ['visible-ui.txt', 'ui.cjs'],
  ])
    fs.copyFileSync(p.join(__dirname, a), p.join(dir, b))
  fs.writeFileSync(
    p.join(dir, 'package.json'),
    JSON.stringify({
      name: 'native-science',
      type: 'module',
      main: 'front.mjs',
    }),
  )
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
