// DW-001. Read only the pinned upstream blobs; bundle in memory, with network disabled.
const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process'),
  { createHash } = require('node:crypto')
const { chromium } = require('playwright'),
  es = require('esbuild')
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const at = process.argv.indexOf('--baseline')
if (at !== -1) assert(process.argv[at + 1], 'Missing path after --baseline')
const up = path.resolve(at < 0 ? '.tmp/dw001-upstream-0688a850' : process.argv[at + 1])
const root = path.resolve(__dirname, '../../../..')
process.chdir(root)
const src = path.join(up, 'source'),
  cache = path.resolve(up, '../updesk/objects')
const git = (...args) =>
  execFileSync('git', ['-C', path.join(up, 'objects.git'), ...args], {
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'file' },
    maxBuffer: 40 * 1024 * 1024,
  })
assert.equal(
  git('rev-parse', rev + '^{commit}')
    .toString()
    .trim(),
  rev,
)
const tree = new Map(
  git('ls-tree', '-r', rev, 'apps/docs', 'packages')
    .toString()
    .trim()
    .split('\n')
    .map((s) => {
      const [meta, file] = s.split('\t')
      return [file, meta.split(' ')[2]]
    }),
)
const hash = (bytes, algo = 'sha256') => createHash(algo).update(bytes).digest('hex')
const upstreamFiles = new Set()
const slash = (p) => p.replaceAll('\\', '/')
function checked(file) {
  const key = slash(path.relative(src, file))
  const id = tree.get(key)
  assert(id, 'Unpinned upstream file ' + key)
  const cached = path.join(cache, id)
  const data = fs.existsSync(file)
    ? fs.readFileSync(file)
    : fs.existsSync(cached)
      ? fs.readFileSync(cached)
      : git('cat-file', 'blob', id)
  assert.equal(
    hash(Buffer.concat([Buffer.from('blob ' + data.length + '\0'), data]), 'sha1'),
    id,
    key,
  )
  upstreamFiles.add(key)
  return data
}
const localBase = 'src/renderer/src/components/word/ai'
const originBase = 'apps/docs/src/renderer/ai'
const localFile = (file) => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const pkgNames = [
  ...new Set([...tree.keys()].filter((k) => k.startsWith('packages/')).map((k) => k.split('/')[1])),
]
async function loadCatalog(browser, isLocal) {
  const base = isLocal ? path.resolve(localBase) : path.join(src, originBase)
  const alias = Object.fromEntries(
    pkgNames.map((k) => [
      '@genoffice/' + k,
      isLocal ? path.resolve('src/packages', k) : path.join(src, 'packages', k, 'src'),
    ]),
  )
  const result = await es.build({
    stdin: {
      contents:
        "import {AGENT_TOOLS,executeTool} from './tools';import {opCatalog} from './ops';import {Editor} from '@tiptap/core';import {editorExtensions} from '../editor/extensions';import {executeOps} from './ops';import {parseHtmlFragment} from './protocol';window.app={AGENT_TOOLS,executeTool,Editor,editorExtensions,executeOps,parseHtmlFragment};window.data={tools:AGENT_TOOLS,ops:opCatalog()}",
      resolveDir: base,
      loader: 'ts',
    },
    alias: isLocal ? { ...alias, '@shared': path.resolve('src/shared') } : undefined,
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.env.DEV': 'false',
      'import.meta.env.PROD': 'true',
    },
    absWorkingDir: root,
    write: false,
    metafile: true,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    logLevel: 'silent',
    nodePaths: [path.resolve(up, '../dw001-paired/node_modules')],
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl', '.webp': 'dataurl' },
    plugins: isLocal
      ? []
      : [
          {
            name: 'pinned',
            setup(b) {
              b.onResolve({ filter: /.*/ }, (a) => {
                if (a.path === '@genoffice/font-metrics/word-faces.json')
                  return { path: path.join(src, 'packages/font-metrics/word-faces.json') }
                const key = Object.keys(alias).find(
                  (k) => a.path === k || a.path.startsWith(k + '/'),
                )
                if (!key && !a.path.startsWith('.') && !path.isAbsolute(a.path)) return
                const f = key
                  ? alias[key] + a.path.slice(key.length)
                  : path.resolve(a.resolveDir, a.path)
                if (!f.startsWith(src + path.sep)) return
                for (const ext of ['', '.ts', '.tsx', '.js', '.json', '/index.ts', '/index.tsx']) {
                  if (tree.has(slash(path.relative(src, f + ext))))
                    return { path: path.normalize(f + ext) }
                }
                throw Error('Unresolved upstream import ' + f)
              })
              b.onLoad({ filter: /.*/ }, (a) =>
                a.path.startsWith(src + path.sep)
                  ? {
                      contents: checked(a.path),
                      loader: 'default',
                      resolveDir: path.dirname(a.path),
                    }
                  : undefined,
              )
            },
          },
        ],
  })
  const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
  try {
    await page.route('https://doc.test/', (r) =>
      r.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
    )
    await page.goto('https://doc.test/')
    await page.evaluate(async (source) => {
      await import(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })))
    }, result.outputFiles[0].text)
    const data = await page.evaluate(() => window.data)
    if (isLocal) {
      const files = Object.keys(result.metafile.inputs)
        .map(slash)
        .filter((file) => file.startsWith('src/'))
        .sort()
      assert(files.length > 0)
      data.sources = hash(files.map((file) => file + ' ' + hash(fs.readFileSync(file))).join('\n'))
    }
    data.trials = await page.evaluate(exercise)
    const harness = localFile('tests/dw001-qa/paired-tools.cjs')
    const code = harness.slice(
      harness.indexOf('async function exercise()'),
      harness.indexOf('async function main()'),
    )
    assert.equal(
      hash(code),
      '1584ef97197246fb3064db1e70ca2f206c8c9f475baf91ad10c298f00e2baa70',
      'Review modified paired cases and expected refusals',
    )
    data.cases = (await page.evaluate('(' + code + ')()')).rows
    const opsText = isLocal
      ? localFile(localBase + '/ops.ts')
      : checked(path.join(base, 'ops.ts')).toString()
    data.hidden = [...opsText.matchAll(/register\(\{\s*name:\s*'([^']+)'([\s\S]+?)\n\}\)/g)]
      .filter((m) => /hidden:\s*true/.test(m[2]))
      .map((m) => m[1])
    assert(data.hidden.includes('setParagraphAttrs'))
    for (const name of data.hidden)
      assert(!data.ops.some((o) => o.name === name), name + ' exposed')
    for (const list of [data.tools, data.ops])
      assert.equal(new Set(list.map((x) => x.name)).size, list.length)
    return data
  } finally {
    await page.close()
  }
}
async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const origin = await loadCatalog(browser, false)
    const local = await loadCatalog(browser, true)
    console.log('Pinned files', upstreamFiles.size)

    await report(origin, local)
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e.errors?.map((x) => x.text).slice(0, 6) || e)
  process.exitCode = 1
})
function schema(input, prefix = '', m = {}) {
  if (!input) return m
  const { properties, required, description, title, items, ...misc } = input
  if (Object.keys(misc).length) m[prefix || '#'] = JSON.stringify(misc)
  if (required) m[prefix + '!'] = required.slice().sort().join(',')
  for (const [name, s] of Object.entries(properties || {}))
    schema(s, prefix ? prefix + '.' + name : name, m)
  if (items) schema(items, prefix + '[]', m)
  return m
}
function diff(a, b) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])]
  return keys.filter((k) => a[k] !== b[k]).map((k) => [k, a[k], b[k]])
}
function exercise() {
  const { Editor, editorExtensions, executeOps, parseHtmlFragment } = window.app
  const numIds = { ordered: '2', bullet: '1' }
  const ctx = {
    numIds,
    styles: { list: () => [{ styleId: 'BodyText', name: 'BodyText', type: 'paragraph' }] },
  }
  const target = { blockIndexes: [1] },
    table = { blockIndexes: [3] }
  const merge = { op: 'mergeTableCells', target: table, range: { row: 0, col: 0, colEnd: 1 } }
  const seq = { op: 'insertField', target, type: 'SEQ', args: 'Figure' }
  const cases = [
    { op: 'setFont', target, bold: true, fontSize: 12 },
    { op: 'setMatchedFont', target, text: '48', bold: true },
    { op: 'findReplace', target, find: 'sample', replace: 'control' },
    {
      op: 'setParagraphFormat',
      target,
      align: 'justify',
      indentFirstLine: 480,
      lineSpacing: '22pt',
    },
    { op: 'setHeadingLevel', target, level: 2 },
    { op: 'deleteBlocks', target },
    { op: 'moveBlocks', blockIndexes: [1], afterBlockIndex: 2 },
    { op: 'setList', target, kind: 'number' },
    { op: 'clearList', target },
    { op: 'setImageProperties', target: { blockIndexes: [4] }, widthPx: 64, altText: 'New' },
    { op: 'insertToc', afterBlockIndex: -1 },
    seq,
    { op: 'insertBookmark', target, name: 'resultA' },
    { op: 'updateFields', scope: 'SEQ' },
    { op: 'insertTableRow', target: table, row: 0 },
    { op: 'deleteTableRow', target: table, row: 0 },
    { op: 'insertTableColumn', target: table, col: 0 },
    { op: 'deleteTableColumn', target: table, col: 0 },
    merge,
    { op: 'splitTableCell', target: table, cell: { row: 0, col: 0 } },
    { op: 'setTableCellFormat', target: table, fill: '#FF0000' },
    { op: 'setTableStyle', target: table, look: { lastRow: true } },
    { op: 'applyStyle', target, styleId: 'BodyText' },
    { op: 'findReplace', target, find: 'sample', replace: 'control' },
    {
      op: 'setMatchedFont',
      target,
      text: '48',
      matchColor: 'auto',
      matchFontSize: 'default',
      bold: true,
    },
    { op: 'setMatchedFont', target, within: 'TiO2', text: '2', baseline: 'subscript' },
  ]
  return cases.map((op, i) => {
    const content = parseHtmlFragment(
      '<h1>Results</h1><p>' +
        (i === 23 ? 'sam<strong>ple</strong> 48' : i === 25 ? 'A2 TiO2' : 'sample 48') +
        '</p><p>Control</p><table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>',
      numIds,
    )
    content.push({
      type: 'docProtected',
      attrs: { blockType: 'image', imageWidthPx: 80, imageHeightPx: 40 },
    })
    const ed = new Editor({ extensions: editorExtensions, content: { type: 'doc', content } })
    try {
      const setup =
        op.op === 'clearList'
          ? [{ op: 'setList', target, kind: 'number' }]
          : op.op === 'splitTableCell'
            ? [merge]
            : op.op === 'updateFields'
              ? [
                  { ...seq, target: { blockIndexes: [0] } },
                  seq,
                  { op: 'deleteBlocks', target: { blockIndexes: [0] } },
                ]
              : []
      if (setup.length) {
        const r = executeOps(ed, setup, ctx)
        if (!r.ok) throw Error(r.error)
      }
      const before = ed.getJSON()
      const res = executeOps(ed, [op], ctx)
      const after = ed.getJSON()
      return {
        op: op.op,
        ok: res.ok,
        error: res.error,
        before,
        after,
        changed: JSON.stringify(before) !== JSON.stringify(after),
        results: res.results,
      }
    } catch (e) {
      return { op: op.op, error: String(e) }
    } finally {
      ed.destroy()
    }
  })
}
const same = require('node:util').isDeepStrictEqual
const negative = new Set([
  3, 5, 10, 12, 15, 16, 19, 21, 22, 34, 35, 37, 39, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
])
const passive = new Set([1, 2, 4, 13, 20, 23, 30, 44, 59])
// Build one exact alternative record per reviewed fixture. Never mutate or strip the
// captured results. Any further change, including an extra field, fails the comparison.
function reviewedVariant(n, x, originOps, localOps) {
  if (n === 15 && x.name === 'apply_ops') {
    const extended = originOps.slice()
    extended.splice(extended.indexOf('insertTableRow'), 0, 'setTableLayout')
    const list = 'Supported ops: [' + originOps.join(', ') + ']'
    if (!same(localOps, extended) || !x.result.output.includes(list)) return
    const output = x.result.output.replace(list, 'Supported ops: [' + extended.join(', ') + ']')
    return {
      expected: { ...x, result: { ...x.result, output } },
      detail:
        '两端拒绝第 2 个操作 bad，整批未写入，正文、选区和附属状态不变。本地报错列出 24 项，较上游 23 项仅多出已注册的 setTableLayout，其他文字相同。',
    }
  }
  if (n === 28 || n === 29) {
    const [kind, fmt, mark] =
      n === 28 ? ['footnote', 'decimal', '1'] : ['endnote', 'lowerRoman', 'i']
    const ref = '<sup data-note-ref="2"'
    if (
      x.name !== 'insert_' + kind ||
      !x.html.includes(ref + ' data-note-kind="' + kind + '"') ||
      !x.html.includes('>' + mark + '</sup>')
    )
      return
    const html = x.html.replace(ref, ref + ' data-note-fmt="' + fmt + '"')
    return {
      expected: { ...x, html },
      detail:
        '两端在块 1 插入 ' +
        x.input.text +
        '，引用 ID 为 2，显示 ' +
        mark +
        '。本地仅为该上标增加 data-note-fmt="' +
        fmt +
        '"，其余 HTML、注释记录、变化标志和回执相同。',
    }
  }
  if (
    n === 38 &&
    x.name === 'set_header_footer' &&
    same(x.changes, [['hf', 'footer', 'default', 'Page {PAGE}']])
  ) {
    return {
      expected: { ...x, changes: [[...x.changes[0], undefined]] },
      detail:
        '上游页脚回调传入 footer、default、Page {PAGE}。本地仅多传可选的 section 参数，值严格为 undefined。两端都仅改附属状态。测试记录回调，未写入实际页脚文件。',
    }
  }
}
function compareCases(a, b, originOps, localOps) {
  assert.equal(a.length, 64)
  assert.equal(a.length, b.length)
  return a.map((x, i) => {
    const n = i + 1,
      y = b[i],
      no = negative.has(n)
    assert.equal(x.name, y.name)
    assert.deepEqual(x.input, y.input)
    const valid = [x, y].every((r) => {
      if (
        r.error ||
        r.missing ||
        typeof r.result?.output !== 'string' ||
        typeof r.result?.mutated !== 'boolean' ||
        !!r.result.isError !== no ||
        !r.effects
      )
        return false
      const { body, side, selection } = r.effects
      return no || passive.has(n) ? !r.result.mutated && !body && !side && !selection : body || side
    })
    const diff = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(
      (k) => !same(x[k], y[k]),
    )
    const variant = valid && diff.length && reviewedVariant(n, x, originOps, localOps)
    const detail = variant && same(variant.expected, y) ? variant.detail : undefined
    return { name: x.name, n, no, valid, diff, detail }
  })
}
function slim(x) {
  if (Array.isArray(x)) return x.map(slim)
  if (x && typeof x === 'object')
    return Object.fromEntries(
      Object.entries(x)
        .filter(
          ([k, v]) =>
            ![
              'originalStructure',
              'originalFormatting',
              'repeatHeaderEdited',
              'tcPrEdited',
            ].includes(k) &&
            v != null &&
            v !== false &&
            v !== '',
        )
        .map(([k, v]) => [k, slim(v)]),
    )
  return x
}
function registration() {
  const main = localFile('src/main/agent/index.ts'),
    word = localFile('src/main/agent/tools/wordTools.ts')
  assert(
    main.includes('for (const tool of wordTools)') &&
      main.includes('registry.registerTool(tool)') &&
      word.includes('SPECS.map(makeWordTool)'),
  )
  const names = new Map(
    [...word.matchAll(/genoffice:\s*'([^']+)',\s*ours:\s*'([^']+)'/g)].map((m) => [m[1], m[2]]),
  )
  for (const [name, ref, alias, file] of [
    ['create_document', 'docxCreateTool', 'docx_create', 'docxTools'],
    ['web_search', 'webSearchTool', 'WebSearch', 'coreTools'],
    ['image_search', 'docxImageSearchTool', 'docx_image_search', 'wordCloudTools'],
    ['generate_image', 'docxGenerateImageTool', 'docx_generate_image', 'wordCloudTools'],
    ['write_document', 'createDocxWriteDocumentTool', 'docx_write_document', 'wordCloudTools'],
  ]) {
    assert(
      main.replace(/\s+/g, '').includes('registry.registerTool(' + ref) &&
        localFile('src/main/agent/tools/' + file + '.ts').includes("name: '" + alias + "'"),
      name,
    )
    names.set(name, alias)
  }
  return names
}
const code = (s) => '`' + s + '`'
const union = (a, b) => [...new Set([...a, ...b])]
const names = (xs) => xs.map((x) => x.name)
const by = (xs, name) => xs.find((x) => x.name === name)
function params(x, y) {
  if (!x) return '本地扩展'
  if (!y) return '本地缺失'
  const delta = diff(schema(x.inputSchema), schema(y.inputSchema))
  return (
    delta
      .map(
        ([k, a, b]) =>
          (a === undefined ? '＋' : b === undefined ? '缺少' : '修改') +
          code(k) +
          (k === 'float.wrap' ? '（' + JSON.parse(b || '{}').enum?.join('/') + '）' : ''),
      )
      .join('、') || '相同'
  )
}
function opParams(x, y) {
  if (!x) return '本地扩展'
  if (!y) return '本地缺失'
  const changes = union(x.keys, y.keys)
    .filter((k) => x.keys.includes(k) !== y.keys.includes(k))
    .map((k) => (x.keys.includes(k) ? '缺少' : '＋') + code(k))
  if (x.target !== y.target) changes.push('target ' + x.target + ' → ' + y.target)
  if (x.signature !== y.signature) changes.push('签名或说明有异')
  return changes.join('、') || '相同'
}
function trial(x, y) {
  if (!x || !y) return '无样例'
  assert.equal(x.op, y.op)
  if (!x.before || !y.before) return '前置失败'
  if (!same(slim(x.before), slim(y.before))) return '初始投影不同'
  if (x.ok && x.changed && y.ok && y.changed && same(slim(x.after), slim(y.after)))
    return '修改后投影相同'
  const state = (d) =>
    d.ok ? (d.changed ? '已改' : '无变化') : d.changed ? '拒绝后仍修改' : '拒绝'
  return [state(x), state(y)].join(' / ') + (x.ok && y.ok ? '，结果有异' : '')
}
const opSamples = [
  '加粗 12 pt',
  '仅加粗 48',
  'sample → control',
  '两端对齐、首行缩进、22 pt',
  '二级标题',
  '删除正文段',
  '移动至 Control 后',
  '有序列表',
  '去除已有编号',
  '图片宽度和替代文字',
  '插入标题目录',
  '插入 Figure 序号',
  '添加 resultA 书签',
  '删去首个 SEQ 后更新',
  '首行处插行',
  '删除首行',
  '首列处插列',
  '删除首列',
  '合并首行两格',
  '拆开合并格',
  '首表填色',
  '切换末行样式',
  '应用 BodyText',
]
const notes = {
  analyze_media: '主聊天未找到对应注册，SEM 图像解读无正向证据',
  generate_mindmap: '侧栏，未找到主聊天直接注册',
  generate_image: '有入口，未证实可用图片提供方',
  replace_selection: '需真实选区和授权，跨段另验',
  write_document: '需写稿授权和模型',
  insert_image: '受图像来源和编码限制',
  insert_picture: 'PNG、JPEG、GIF 路径，TIFF 另验',
}
function report(a, b) {
  assert.equal(a.tools.length, 37)
  assert.equal(a.ops.length, 23)
  assert.deepEqual(
    names(a.ops).sort(),
    a.trials
      .slice(0, 23)
      .map((t) => t.op)
      .sort(),
  )
  const m = registration()
  const legacy = new Map(
    localFile('docs/product/DW-001/QA-应用级工具对照.md')
      .split('\n')
      .filter((s) => s.startsWith('| `'))
      .map((s) => s.split('|'))
      .map((cols) => [cols[1].trim().replaceAll('`', ''), cols[2].trim()]),
  )
  const comparisons = compareCases(a.cases, b.cases, names(a.ops), names(b.ops))
  const good = (x) => x.valid && !x.diff.length
  const matches = comparisons.filter(good)
  const reviewed = comparisons.filter((x) => x.detail)
  const unexpected = comparisons.filter((x) => !good(x) && !x.detail)
  const trials = a.trials.map((x, i) => trial(x, b.trials[i]))
  const chem = b.trials[25]
  const chemistry =
    chem.ok &&
    same(slim(chem.after?.content[1]?.content), [
      { type: 'text', text: 'A2 TiO' },
      {
        type: 'text',
        marks: [{ type: 'docTextStyle', attrs: { vertAlign: 'subscript' } }],
        text: '2',
      },
    ])
  const lines = [],
    p = (...ss) => lines.push(...ss)
  const row = (...items) =>
    p('| ' + items.map((x) => String(x).replaceAll('|', '&#124;')).join(' | ') + ' |')
  const head = (...items) => {
    row(...items)
    row(...items.map(() => '---'))
  }
  const toolNames = union(names(a.tools), names(b.tools))
  const opNames = union(names(a.ops), names(b.ops))
  p(
    '# DW-001 综合用例的 Word 工具逐项对比',
    '',
    'GenOffice Docs ' +
      code(rev) +
      ' 对比运行脚本所在工作树。改前快照为 ' +
      code('b653d7b') +
      '。构建时检查 ' +
      upstreamFiles.size +
      ' 个上游源码和资源文件的 Git blob ID。外部 npm 依赖使用本机安装版本。本地渲染器参与打包的 src 文件清单及内容摘要的 SHA-256 为 ' +
      code(b.sources) +
      '。',
    '',
    '## 结果与范围',
    '',
    '- 渲染器公开工具上游 ' +
      a.tools.length +
      ' 个，本地 ' +
      b.tools.length +
      ' 个。读入两个实际 AGENT_TOOLS 目录，逐项核对输入结构、必填项和枚举，忽略说明文字。主聊天入口静态核对注册代码，未验证每轮的工具授权和筛选。',
    '- 同输入核心用例 ' +
      matches.length +
      ' / ' +
      comparisons.length +
      ' 项符合预期且两端记录一致，其中正向 ' +
      matches.filter((x) => !x.no).length +
      '、预期拒绝 ' +
      matches.filter((x) => x.no).length +
      '。另有 ' +
      reviewed.length +
      ' 项仅出现下表列出的明确差异，未计入精确一致。其余异常 ' +
      unexpected.length +
      ' 项。只有拒绝样例的工具仍缺正向验证。',
    '- 公开子操作上游 ' +
      a.ops.length +
      ' 个，本地 ' +
      b.ops.length +
      ' 个。上游基础样例 ' +
      trials.slice(0, 23).filter((x) => x === '修改后投影相同').length +
      ' / 23 两端均改动且投影相同。边界样例单列。',
    '- 本轮在无网络的 Chrome 中分别载入真实编辑器。上下文、批注等使用测试对象。没有调用模型、桌面授权、DOCX 保存重开或 PDF 导出，也未比较画面和速度。即使下表所有基础样例一致，整篇交付仍待单独验收。',
    '',
    '## 公开工具',
    '',
    '样例编号按 [paired-tools.cjs](../../../tests/dw001-qa/paired-tools.cjs) 的 exercise 返回顺序，从 1 开始。核对输入、错误与修改标志、正文和附属数据的改动、返回值和样例记录的其余输出。旧桌面列引用 [8be3142 应用级工具对照](QA-应用级工具对照.md)，使用固定模型或受控服务，仅供追溯。',
    '',
  )
  head(
    '上游名称',
    '本地主聊天入口及边界',
    '本地输入变化',
    '本轮正向',
    '本轮预期拒绝',
    '旧桌面验证范围',
  )
  for (const n of toolNames) {
    const cases = (no) =>
      comparisons
        .filter((x) => x.name === n && x.no === no)
        .map(
          (x) =>
            x.n +
            (good(x)
              ? ' 一致'
              : x.detail
                ? ' 有差异（见下表）'
                : ' 异常 ' + (x.diff.join(',') || '预期不符')),
        )
        .join('、') || '无'
    row(
      code(n),
      [m.has(n) ? code(m.get(n)) : '', notes[n] || ''].filter(Boolean).join('，') || '未找到',
      params(by(a.tools, n), by(b.tools, n)),
      cases(false),
      cases(true),
      legacy.get(n) || '无',
    )
  }
  if (reviewed.length || unexpected.length) {
    p(
      '',
      '### 核心样例的原始差异',
      '',
      '以下差异按整个结果对象逐项核对。只在所列样例接受明确的新增字段、参数或文本，任何其他改动仍判异常。',
      '',
    )
    head('编号', '工具', '原始差异字段', '核验结果')
    for (const x of comparisons.filter((x) => !good(x))) {
      row(x.n, code(x.name), x.diff.join(', ') || '无', x.detail || '异常，需复核')
      if (!x.detail)
        console.error('Unexpected case', x.n, {
          upstream: a.cases[x.n - 1],
          local: b.cases[x.n - 1],
        })
    }
  }
  p(
    '',
    '## apply_ops 子操作',
    '',
    '每行新建同一份编辑器文档，独立调用 executeOps。先核对初始内容，再检查两端都成功且实际发生修改，比较修改后的编辑器 JSON。投影略去 null、false、空串和 originalStructure、originalFormatting、repeatHeaderEdited、tcPrEdited。该判据不覆盖原生 OOXML 保真、样式继承、实际绘制和操作回执。',
    '',
  )
  head('公开操作', '本地参数与说明变化', '基础样例', '上游 / 本地')
  for (const n of opNames) {
    const i = a.trials.findIndex((t) => t.op === n)
    row(
      code(n),
      opParams(by(a.ops, n), by(b.ops, n)),
      opSamples[i] || '未测',
      trials[i] || '无样例',
    )
  }
  p('', '### 容易漏掉的输入', '')
  head('输入', '上游 / 本地')
  row('findReplace 跨加粗边界，把 sam<strong>ple</strong> 替换为 control', trials[23])
  row('setMatchedFont 在默认字号、自动颜色中加粗 48', trials[24])
  row(
    'setMatchedFont 请求 within=TiO2，仅给 A2 TiO2 的后一个 2 设下标',
    trials[25] + (chem.ok ? (chemistry ? '，本地仅末尾 2 带下标' : '，本地下标范围异常') : ''),
  )
  p(
    '',
    '### 隐藏及选区入口',
    '',
    '以下操作在 ops.ts 标记 hidden，且不在对应 opCatalog 中。不能把界面或内部指令计为公开的 AI 操作。',
    '',
  )
  head('操作', '上游', '本地')
  const state = (d, n) => (d.hidden.includes(n) ? '隐藏' : by(d.ops, n) ? '公开' : '未见注册')
  for (const n of union(a.hidden, b.hidden)) row(code(n), state(a, n), state(b, n))
  if (
    localFile(localBase + '/tool-approval.ts').includes('setThreeLineTable') &&
    !by(b.ops, 'setThreeLineTable')
  )
    row(
      code('setThreeLineTable'),
      state(a, 'setThreeLineTable'),
      '选中表格的专用审批路径，未列入公开目录',
    )
  p(
    '',
    '## 整篇用例覆盖与待验项',
    '',
    '以下按[综合剧本](QA-综合写稿与图文排版.md)逐项列出所需入口。左侧逐项映射到上面的工具或操作名。右列只列本脚本不能证明的结果。没有独立证据时均保留为未验证。',
    '',
  )
  head('编号', '相关入口', '尚需完整文档验证')
  const scenarios = [
    [
      'get_document_context、read_blocks、list_styles、read_comments',
      '副本与原件、闭稿完整内容、PDF 和 Excel 材料的授权读取',
    ],
    [
      'write_document、insert_content、replace_blocks、analyze_media',
      '模型按数据写稿、中英摘要和关键词、来源与缺测不补造、SEM 读图',
    ],
    ['replace_selection、replace_blocks', '反向选第二处、拒绝再接受、批注与跨段边界'],
    [
      'setFont、setMatchedFont、findReplace',
      '中英文字体、上下标、局部同形数字、不间断空格和编号保护',
    ],
    [
      'define_style、applyStyle、setHeadingLevel、setParagraphFormat、setList、clearList',
      '三级标题、孤行、固定行距、缩进和多级编号',
    ],
    ['insert_content（formula）、insertField', '分式与行内公式重开可编辑、长公式换行、右端编号'],
    [
      'insert_content、setTableCellFormat、setTableStyle、setThreeLineTable、insert_chart、edit_chart' +
        (by(b.ops, 'setTableLayout') ? '、setTableLayout' : ''),
      '三线表磅数、重复表头、跨页、图表改点和内嵌工作簿',
    ],
    [
      'insertField、insertBookmark、updateFields、moveBlocks',
      'SEQ、REF、PAGEREF 章内与附录编号、移动后联动与跳转',
    ],
    ['insert_section_break、set_page_setup', '装订线、局部横版恢复、罗马和阿拉伯数字页码重新起算'],
    ['set_header_footer', '奇偶页、章首页、页码域和分节继承'],
    [
      'insertToc、updateFields',
      '三级标题目录、图表目录、改名移章后刷新跳转。SEQ 测试不能证明目录更新',
    ],
    [
      'setParagraphFormat、setMatchedFont、setList、read_notes、edit_note',
      'GB/T 7714、DOI 去重、悬挂缩进和同号脚注尾注隔离',
    ],
    [
      'read_comments、reply_comment、resolve_comment、read_revisions、accept_changes、reject_changes',
      '跨作者只改目标、拒绝后保留原文、撤销重做',
    ],
    [
      'create_document、应用保存与打印',
      '原件哈希、另存、新进程重开再编辑、PDF 逐页复核。新建工具不覆盖该流程',
    ],
  ]
  const num = (i) => String(i + 1).padStart(2, '0')
  scenarios.forEach((s, i) => row(num(i), ...s))
  const floats = (d) => by(d.tools, 'insert_picture')?.inputSchema.properties.float
  const wraps = ['inline', 'square', 'tight', 'through', 'topAndBottom', 'behind', 'inFront']
  const wrapStatus = (d, w) =>
    w === 'inline'
      ? by(d.tools, 'insert_picture') &&
        !by(d.tools, 'insert_picture').inputSchema.required?.includes('float')
        ? '可省略 float'
        : '未确认'
      : floats(d)?.properties.wrap.enum.includes(w)
        ? '声明'
        : '未声明'
  const checks = [
    '随文移动、独立段落与句中插入分测',
    '外接矩形和两侧文字',
    '真实轮廓与矩形退化',
    '凹口穿越与紧密型的占行差别',
    '只占上下两侧',
    '文字可选、behindDoc=1',
    '正文不移位、behindDoc=0',
  ]
  wraps.forEach((w, i) =>
    row(
      '图 ' + num(i),
      'insert_picture ' +
        code(w) +
        '（上游' +
        wrapStatus(a, w) +
        '，本地' +
        wrapStatus(b, w) +
        '）',
      checks[i],
    ),
  )
  row(
    '图 08',
    'insert_picture 的 float.anchor、x、y 与 setImageProperties',
    '已有图片相对段落、页及页边距移动，插入上文后的偏移',
  )
  row(
    '图 09',
    'setImageProperties、选中原图审批',
    '共享媒体只改第二张、七种切换、右对齐 8 cm、重开保留',
  )
  row(
    '图 10',
    'setImageProperties、moveBlocks',
    '章节无选区定位、两张 SEM 交换与标签、切换文档和拒绝授权',
  )
  row(
    '图 11',
    'insert_picture、insert_image、表格编辑',
    '表格右侧单元格内复制、图注、超宽或破损图无残留、TIFF 解码转码',
  )
  const ids = [
    ...localFile('docs/product/DW-001/QA-综合写稿与图文排版.md').matchAll(
      /^\| ((?:图 )?\d\d) \|/gm,
    ),
  ].map((m) => m[1])
  assert.equal(new Set(ids).size, 25, 'Check updated scenarios')
  for (const id of ids)
    assert(
      lines.some((s) => s.startsWith('| ' + id + ' | ')),
      id,
    )
  p(
    '',
    '## 复跑',
    '',
    '在本地仓库根目录，使用已有 node_modules、Chrome 和基准副本，运行 [脚本](../../../tests/dw001-qa/swarm/aimatrix/run.cjs)。默认更新当前工作树内本报告，追加 ' +
      code('--check') +
      ' 仅比对已存报告。用 ' +
      code('--out <文件>') +
      ' 指定报告路径。追加 ' +
      code('--exact') +
      ' 时任何原始差异都会令脚本返回非零状态。基准路径为包含 objects.git、source 的目录，同级 updesk/objects 可作为按 Git blob ID 存放的缓存。',
    '',
    '```powershell',
    'node tests/dw001-qa/swarm/aimatrix/run.cjs --baseline .tmp/dw001-upstream-0688a850',
    '```',
    '',
  )
  const outAt = process.argv.indexOf('--out')
  if (outAt !== -1) assert(process.argv[outAt + 1], 'Missing path after --out')
  const out =
    outAt === -1 ? 'docs/product/DW-001/QA-综合用例工具逐项对比.md' : process.argv[outAt + 1]
  const body = lines.join('\n')
  if (process.argv.includes('--check'))
    assert(localFile(out) === body, 'Update ' + out + ' after reviewing differences')
  else fs.writeFileSync(out, body)
  console.log(lines.slice(6, 9).join('\n'), trials.slice(23))
  if (
    (chem.ok && !chemistry) ||
    unexpected.length > 0 ||
    (process.argv.includes('--exact') && matches.length !== comparisons.length) ||
    trials.slice(0, 23).some((t) => t !== '修改后投影相同')
  )
    process.exitCode = 1
}